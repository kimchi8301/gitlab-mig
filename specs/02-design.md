# 02. 설계

## 1. 구성
```
브라우저 (React 클라이언트 컴포넌트, shadcn/ui)
   │ fetch /api/*
Next.js 서버 (route handler)
   ├─ lib/config.ts      설정 저장·마스킹 (data/config.json, 환경변수 우선)
   ├─ lib/gitlab.ts      REST 클라이언트 (페이지네이션, sudo, 오류 변환)
   ├─ lib/context.ts     방향 → origin/dest 결정, 그룹 매핑·경로 변환
   ├─ lib/diff-core.ts   순수 비교 함수 (단위 테스트 대상)
   ├─ lib/kinds/*.ts     종류별 수집(collect)·비교(diff)·동기화(sync)
   ├─ lib/git.ts         git fetch/push (토큰은 환경변수 헤더로 전달)
   ├─ lib/history.ts     data/history.jsonl 추가·조회
   └─ lib/tools/*.ts     Jenkins job·Nexus 파일 비교·동기화 (12장)
        │ REST API v4 / Git over HTTP              │ Jenkins REST·Nexus REST (Basic 인증)
   source GitLab (CE 17.1.2)  target GitLab (EE 19.5.4)   온프레미스 Jenkins·Nexus ↔ AWS Jenkins·Nexus
```

## 2. 용어
- origin(원본) / dest(대상): 방향에 따라 정해지는 읽는 쪽 / 쓰는 쪽.
  - 정방향 forward: origin=source, dest=target
  - 역방향 reverse: origin=target, dest=source
- 그룹 매핑: `{source: "dx-demo", target: "dx-demo"}`. 하위 경로는 상대 경로로 대응시킨다.

## 3. 설정 스키마 (`data/config.json`)
```json
{
  "source": {"url": "http://localhost:8081", "token": "..."},
  "target": {"url": "http://localhost:8082", "token": "..."},
  "groupMappings": [{"source": "dx-demo", "target": "dx-demo"}],
  "options": {"syncEnabled": false, "direction": "forward", "intervalMinutes": 0, "allowForcePush": false, "preserveAuthor": true, "autoKinds": ["repos", "..."], "autoScope": "mappings", "autoTools": []},
  "jenkins": [{"name": "dev", "source": {"url": "...", "user": "...", "token": "..."}, "target": {...}, "repositories": []}],
  "nexus": [{"name": "nexus", "source": {...}, "target": {...}, "repositories": ["maven-releases"]}]
}
```
- 환경변수 `DX_SOURCE_URL`, `DX_SOURCE_TOKEN`, `DX_TARGET_URL`, `DX_TARGET_TOKEN`이 있으면 파일 값보다 우선한다. 토큰을 환경변수로 쓰는 쪽은 화면에서 URL을 바꿀 수 없다(토큰을 입력해도 거부). URL도 `DX_*_URL`로 준다.
- 저장은 임시 파일에 쓴 뒤 rename으로 원자적으로 한다.
- `GET /api/settings`는 토큰 대신 `tokenSet`(설정 여부)과 끝 4자리만 돌려준다. `PUT`에서 토큰이 빈 값이면 기존 값을 유지한다.

## 4. 비교 모델
```ts
type Status = "same" | "missing" | "different" | "extra";
type DiffItem = {
  key: string;        // 종류 안에서 유일
  scope: string;      // 그룹 기준 상대 경로 (인스턴스 범위면 "")
  title: string;
  status: Status;     // missing=대상에 없음, extra=대상에만 있음
  changes: {field: string; from: string; to: string}[]; // from=원본, to=대상
  syncable: boolean;
  note?: string;      // 동기화 불가 사유 등
};
```
동기화 대상은 `missing`·`different` 중 `syncable=true`인 항목. `extra`는 건드리지 않는다(N4). 예외: repos에서 `allowForcePush`가 켜져 있으면 대상 전용 ref·"대상이 앞섬" 브랜치를 충돌로 표시하고, 선택 동기화(`full` 없음)에서 `keys`로 직접 고른 것만 삭제·되감기한다(repos 상태 판정).

## 5. 종류별 규칙
| 종류 | 범위 | 짝 맞춤 키 | 비교 필드 | 동기화 |
|------|------|-----------|-----------|--------|
| repos | 그룹 내 프로젝트의 브랜치·태그 (`git ls-remote`로 조회), MR에만 있는 커밋 | 프로젝트 상대경로 + ref, MR 커밋은 `mr::<iid>` | 커밋 SHA (주석 태그는 태그 객체 SHA) | git fetch(origin) → push(dest). 프로젝트·하위그룹 없으면 생성. MR 커밋은 `archiveMrRefs`일 때 대상 보관 태그로 |
| groups | 루트 그룹과 하위그룹 | 상대 경로 | name, description, visibility | 생성/갱신 |
| users | 인스턴스(봇·내부·root 제외) | 이메일(없으면 username) | name, state, 외부 사용자(external), 인증 연동(identities: provider + extern_uid), SSH 키 | 생성(임의 비밀번호)·차단 상태·외부 사용자 표시·연동 추가/교체·키 추가. LDAP/AD 연동은 provider(`ldapmain` 등 서버 ID)와 DN 을 그대로 옮긴다. 그룹 SAML·SCIM 연동은 제외, 대상에만 있는 연동은 지우지 않는다. `ldap_blocked` 는 `blocked` 로 맞춘다 |
| members | 그룹·프로젝트 직접 멤버 | 범위 + username | access_level, expires_at | 추가/갱신 |
| labels | 그룹·프로젝트 라벨 | 범위 + name | color, description | 생성/갱신 |
| milestones | 그룹·프로젝트 | 범위 + title | description, start/due date, state | 생성/갱신 |
| issues | 프로젝트 | iid | title, description, state, labels, assignees, milestone, confidential, due_date, 댓글 | iid 지정 생성/갱신, 댓글 추가 |
| mrs | 프로젝트 | iid(브랜치 일치 시) → (source_branch, target_branch, title) → 브랜치 쌍이 같고 기준선의 대상 제목이 지금 대상 제목과 같은 MR이 하나뿐이면 그 MR(원본 제목만 바뀐 MR은 새로 만들지 않고 제목 갱신) | title, description, state, labels, assignees, reviewers, milestone, 댓글 | 생성/갱신, 댓글 추가 |
| variables | 그룹·프로젝트 CI/CD 변수 | 범위 + key + environment_scope | value(다름 여부만), type, protected, masked, raw, description | 있으면 PUT, 없으면 POST |
| deploy_keys | 프로젝트 배포 키(만료 키 제외) | 범위 + 공개키 SHA256 지문 | title, can_push | 없으면 POST(기존 키 연결 포함, 400이면 지문 조회 후 enable), 다르면 PUT |

### repos 상태 판정
| 조건 | 상태 | 표시 |
|------|------|------|
| 대상에 프로젝트 없음 | missing | 프로젝트 없음 |
| 대상에 ref 없음 | missing | ref 없음 |
| SHA 같음 | same | |
| 원본이 대상 SHA를 포함 | different | 빨리감기 가능 |
| 대상이 원본 SHA를 포함 | extra | 대상이 앞섬. `allowForcePush`면 충돌(골라서 원본 커밋으로 되감기) |
| 서로 포함하지 않음 | different | 분기됨 — `allowForcePush` 필요 |
| 원본에 ref 없음 | extra | 대상에만 있음. `allowForcePush`면 충돌(골라서 대상에서 삭제). 대상 기본 브랜치는 삭제 불가 |
| MR 커밋이 대상에 없음 | missing | MR 번호·빠진 커밋 수. `archiveMrRefs`일 때만 syncable(아니면 "merged-mr 스크립트 전에 켜고 동기화 필요") |
| MR 커밋 자리의 보관 태그가 다른 커밋 | different | 충돌. `archiveMrRefs` + `allowForcePush`면 골라서 lease로 덮어씀 |
| 보관 태그로 모두 있음 / 원본에 그 MR 없음 | same / extra | 대상 전용 보관 태그는 건드리지 않음 |

- 삭제는 `:refs/...` refspec + `--force-with-lease=<ref>:<비교 때 SHA>`, 되감기는 강제 push와 같은 lease. 충돌이라 전체·자동·`auto` 실행에서 빠진다. 삭제만 고른 프로젝트는 원본을 fetch하지 않는다.
- 원본 캐시가 대소문자 무시 파일시스템(Windows 등)이고 대소문자만 다른 브랜치·태그(`Feature`/`feature`, `Foo/x`·`foo/y`)가 있으면 그 캐시를 reftable 형식(git 2.45+)으로 다시 만들어 모두 fetch·push함. git 2.45 미만이면 그 ref만 "건너뜀", 나머지는 정상 처리.
- GitLab 프로젝트 단건 조회(LFS 원격·기본 브랜치)는 숫자 id로 함. `%2F` 경로를 프록시가 풀어 302를 돌려주는 서버 대응
- 대상 기본 브랜치가 원본과 다르고 대상에 그 브랜치가 있으면 매 실행 맞춘다. 실패해도 push 결과는 성공, 문구만 붙는다. ref별 재push가 실패해도 이미 성공한 ref 결과는 유지. 새 프로젝트에 받은 ref가 없으면 push하지 않는다.

### 댓글 규칙
시스템 노트는 뺀다. 대상의 댓글 본문 목록이 원본 목록의 앞부분과 일치하면 나머지를 뒤에 추가한다. 일치하지 않으면 "수동 확인"으로 표시하고 건드리지 않는다. 내부 노트(internal)는 대상에도 내부 노트로 만든다.

### 이슈·MR 부분 쓰기
- 대상에 없는 담당자·리뷰어·마일스톤 때문에만 생긴 차이는 "다름"으로 표시하되 `syncable=false`(note에 사유)로 두어 쓰지 않는다.
- 생성 뒤 닫기·댓글 추가가 실패하면 생성은 성공으로 기록하고 기준선을 남긴다("이후 단계 실패" 문구). 남은 차이는 다음 실행에서 갱신한다.
- 새로 만든 이슈·MR은 생성 응답으로 기준선을 바로 남긴다. 쓰기 뒤 검증이 실패해도 다음 비교에서 거짓 충돌이 나지 않음

### 작성자 유지
`preserveAuthor=true`이고 원본 작성자와 같은 username이 대상에 있으면 `Sudo` 헤더로 그 사용자 명의로 만든다. 실패하면 토큰 사용자 명의로 다시 시도한다. 작성 시각은 `created_at`으로 넘기지만, 작성자가 관리자·프로젝트 소유자가 아니면 GitLab이 무시한다.

### 배포 키 (`lib/kinds/deploy-keys.ts`)
- 공식 API: `GET·POST /projects/:id/deploy_keys`, `PUT /projects/:id/deploy_keys/:key_id`, `POST /projects/:id/deploy_keys/:key_id/enable`, `GET /keys?fingerprint=`(관리자). 17.x·19.x 공통(docs.gitlab.com/api/deploy_keys, api/keys)
- 프로젝트는 숫자 id로만 조회함(`%2F` 경로 조회 안 함). 그룹 범위는 읽지 않음(`scopedKind`의 `projectOnly`)
- 짝 맞춤 키: 공개키 본문(`타입 base64`)으로 계산한 `SHA256:<base64>` 지문. 주석·공백 차이는 무시됨. GitLab의 `fingerprint_sha256`과 같은 값
- 만료(`expires_at` 지남)된 원본 키는 비교·쓰기 제외, 대상에만 있는 만료 키는 목록에서 뺌. 원본은 유효한데 대상의 같은 키가 만료됐으면 동기화 불가(비고: 대상에서 지우고 다시 동기화). 만료일은 PUT으로 바꿀 수 없음
- 생성: `POST`(title, key, can_push, expires_at). 토큰 사용자가 접근할 수 있는 같은 키가 인스턴스에 있으면 GitLab이 그 키를 연결함. 접근할 수 없는 다른 프로젝트에 같은 키가 있어 400이면 `GET /keys?fingerprint=`로 키 id를 찾아 `enable`로 연결함. 같은 공개키가 사용자 SSH 키면 실패로 남김
- 기존 키에 연결된 뒤 제목·can_push가 원본과 다르면 바로 `PUT`으로 맞춤. 제목은 키 단위(인스턴스 공유) 속성이라 같은 키를 쓰는 다른 프로젝트에도 보임
- 대상에만 있는 키는 지우거나 비활성화하지 않음

## 6. API
| 메서드·경로 | 설명 |
|-------------|------|
| GET/PUT/PATCH `/api/settings` | 설정 조회(마스킹), 연결·매핑 저장(PUT), 옵션 일부 변경(PATCH) |
| POST `/api/settings/test` | 양쪽 연결 테스트 |
| GET `/api/status` | 실행 상태: 지금 도는 동기화(종류·방향·그룹·수동/자동·시작 시각·단계 compare/write/verify·쓰는 건수), 대기 건수, 종류별 완료 횟수(`done`, 화면이 이 값의 변화를 보고 다시 비교), 다음 자동 실행 시각, 최근 자동 실행 결과. 서버 메모리 값이라 재시작하면 비워진다. 쓰기 범위별 마지막 동기화 시각 `lastWrite`(7장)는 이력에서 복원한다 |
| GET `/api/diff?kind=&mapping=&direction=` | 종류 하나 비교. `mapping`은 매핑 번호 또는 `all`(11장). `kind=jenkins·nexus`면 `mapping`은 연결 쌍 번호(12장). 응답에 `comparedAt`·`scope`·`basis`(7장), 도구는 `maxPerRun`(실행당 쓰기 상한)을 담는다 |
| POST `/api/sync` `{kind, mapping, direction, keys?, auto?, full?}` | 동기화 실행. keys 없으면 동기화 가능한 전체. `mapping: "all"`이면 keys는 `<최상위 그룹>\|<항목 키>` 형식. `full: true`는 화면의 전체 동기화로, keys가 있어도 충돌 항목을 빼고 이력은 `manual`(도구는 keys를 무시하고 다시 비교해 고른다). `auto: true`는 자동 동기화 규칙(8장)으로 실행하며 그룹 매핑 번호를 지정한 GitLab 동기화에서만 받는다 |
| GET `/api/history` | 최근 이력 200건 |
| PUT `/api/tools` `{tool, pairs}` | Jenkins·Nexus 연결 쌍 목록 저장(12장) |
| POST `/api/tools/test` `{tool}` | 도구의 모든 연결 쌍 양쪽 접속·인증 확인 |

## 7. 화면
| 경로 | 내용 |
|------|------|
| `/` | 연결 상태 카드, 종류별 차이 요약, 전체 비교 |
| `/repos` | 소스 싱크(브랜치·태그) |
| `/metadata` | 탭: 하위그룹·사용자·멤버·라벨·마일스톤·이슈·MR·변수·배포 키 |
| `/jenkins` | Jenkins job·폴더 config.xml 비교·동기화(연결 쌍 선택) |
| `/nexus` | Nexus hosted 저장소 파일 비교·동기화(연결 쌍 선택) |
| `/history` | 동기화 이력 |
| `/settings` | 연결·그룹 매핑·옵션, 연결 테스트 |
상단 바에 그룹 매핑 선택과 방향 전환(비교 기준)을 둔다. 역방향은 주황색으로 강조하고, 스위치가 켜져 있으면 헤더 아래에 상태 줄(대기 중·실행 중·다음 자동 실행·최근 자동 실행 결과)을 3초마다 갱신해 보여준다. 그 옆에 동기화 켬/끔 스위치와 실행 주기 입력(분, 0은 수동)을 둔다. 방향·켬/끔·주기는 바꾸는 즉시 서버 설정에 저장한다.
- 비교 표의 체크박스는 비활성으로 두지 않음. 고른 키는 모두 서버로 보내고, 서버가 쓸 수 있는 항목(`isSelectable`·도구 `writable`)만 씀. 확인창에 쓸 수 없는 항목 건수를 보임. 머리줄 체크는 보이는 항목 중 충돌·동일 아닌 것
- 비교 표 위에 "동기화 불가 N건: 사유 n건 · …"을 표시함. 대상에 없음·다름인데 고를 수 없는 항목을 비고의 사유(":" 앞)별로 셈. 상태 배지 건수와 동기화 건수의 차이를 설명함
- 마지막 동기화 시각(`/api/status` `lastWrite`): 쓰기 범위(`종류|원본 루트|대상 루트`, 도구는 `종류|연결 이름|연결 이름`, 방향 무관)별 마지막 이력 시각. 성공 0건 실행은 올리지 않음. 서버 시작 때 이력에서 같은 키로 복원함
- 비교 응답은 `scope`와 `basis`(비교 시작 때 그 범위의 마지막 동기화 시각, 없으면 빈 문자열)를 담음. 화면은 지금 `lastWrite` 값이 `basis`와 다르면 저장한 결과를 낡은 것으로 보고 다시 비교함(시각 크기를 재지 않아 시계와 무관). 전체 그룹 모드와 사용자 종류는 모든 매핑의 쓰기를 봄. `basis`가 없는 옛 저장 결과만 `comparedAt`(없으면 받은 시각)이 마지막 동기화보다 이른지로 판단함. 소스·메타데이터·도구 표와 개요 화면 모두 적용. 구역이 쉬는 동안만 다시 비교함
- 오래된 결과(`lib/client.ts` `DIFF_MAX_AGE_MS` 30분): `comparedAt`(없으면 받은 시각)에서 30분이 지나면 낡은 결과로 봄(원본 새 커밋 등 대시보드 밖 변경은 `lastWrite`로 알 수 없음). 표 위에 "N분 전 비교 결과 — 그 뒤 원본 변경은 반영되지 않음, 다시 비교 필요" 경고, 개요 종류 이름 옆에 "낡음 · N분 전 비교", 메타데이터 탭 건수에 "낡음"을 표시함
- 성공 0건 실행(`lastWrite`를 올리지 않음): `/api/status` `recent`의 구역별 마지막 실행이 같은 종류이고, 성공 0건이며 결과가 ok가 아니고(실패·중단·실행 오류), `comparedAt`보다 뒤에 끝났고, 실행 group(GitLab 그룹, 전체 그룹 모드는 `전체 i/n · 그룹`에서 그룹, 도구는 연결 이름)이 `viewLastWrite`와 같은 규칙으로 화면 범위에 걸리면 낡은 결과로 보고 경고함. `recent`는 서버 메모리라 재시작하면 잊음
- 위 두 경우는 화면(비교 표·개요 행)을 열고 결과와 상태를 처음 함께 볼 때 한 번만 자동으로 다시 비교함(`useRecheckOnOpen`). 그 구역이 실행 중이거나 비교 중이면 끝날 때까지 기다림. 화면에 있는 동안 끝난 실행은 `done` 변화로 다시 비교하고, 머무는 동안 30분이 지나도 자동으로 다시 비교하지 않음(원격 부하 방지)
- 도구 전체 동기화 확인창의 건수는 버튼 건수와 같음. 이 건수가 `maxPerRun`을 넘으면 "이번 실행은 최대 N건, 나머지는 다음 실행"을 안내함

## 8. 안전장치
- `syncEnabled`가 켜져 있을 때만 서버가 동기화를 실행한다(화면 우회 방지). 기본값은 꺼짐이며 이때는 비교만 한다. 수동 실행의 방향은 요청이 지정한다.
- 자동 동기화: 서버 기동 때(`instrumentation.ts`) 스케줄러(`lib/scheduler.ts`)를 시작한다. 30초마다 설정을 읽어, 켜져 있고 주기가 지난 자동 실행 단위를 기다리지 않고 시작한다. 단위는 GitLab 구역 하나(모든 그룹 매핑을 권장 순서로), Jenkins·Nexus 연결 쌍 하나씩이며 단위마다 주기를 따로 센다(회차가 끝난 시각부터).
  - 방향은 source → target 고정이다. 화면의 방향 버튼을 눌렀다는 이유로 source 에 쓰지 않는다.
  - 강제 push와 충돌 항목은 실행하지 않는다.
  - `POST /api/sync`의 `auto: true`도 같은 규칙이다(keys가 있어도 충돌 건너뜀, 강제 push 끔, 이력 `trigger: "auto"`). push-relay는 항상 `auto: true`로 보낸다. 충돌 항목 덮어쓰기는 화면 표에서 `keys`로 직접 고른 선택 동기화(`full` 없음)뿐이다.
  - 대기·실행 중에 스위치를 끄면 자동·전체 그룹 동기화는 실패로 세지 않고 멈춘다.
  - 켜거나 주기를 바꾼 시점부터 한 주기를 센다(켜자마자 전체 동기화가 돌지 않는다).
  - 범위(`autoScope`): `mappings`(기본)는 설정한 그룹 매핑, `all`은 source 최상위 그룹 전체를 같은 경로로 돈다(사용자는 첫 그룹에서 한 번만). 최상위 그룹 조회가 실패하면 그 회차를 실패 1건으로 이력에 남긴다.
  - 한 종류가 통째로 실패하면 그 매핑의 나머지 종류는 건너뛴다. 바뀐 항목이 있거나 실패한 실행만 이력에 `trigger: "auto"`로 남긴다.
- 실행 구역(`lib/lanes.ts`, 13장): GitLab 구역은 한 번에 하나(같은 항목을 두 번 쓰거나 git 캐시를 동시에 건드리지 않음). Jenkins·Nexus는 대상 서버 URL마다 차례로, 구역 한도까지 함께 돈다. 구역끼리는 서로 기다리지 않는다.
- 선택 동기화 범위: `keys`로 고른 항목의 범위(소스는 `프로젝트::ref`의 앞부분, 메타데이터는 그룹·프로젝트 범위)만 `Ctx.focus`로 비교한다.
- 쓰기 뒤 검증: 성공한 항목의 범위만 다시 비교해 기준선을 남긴다(그룹·사용자는 전체). 재비교가 실패해도 쓴 결과·이력은 남기고 "검증 실패" 1건(실패 집계)을 붙인다. 기준선은 다음 비교에서 맞춰진다.
- 중지: `PUT /api/settings`로 스위치를 꺼도 `PATCH`처럼 실행 중 작업을 멈추고 git 프로세스를 끝낸다.
- 크기·순서: 원본을 받아야 하는 쓸 항목(누락·빨리감기·분기 덮어쓰기·되감기)이 있는 원본 프로젝트만 `GET /projects/:id?statistics=true`로 `repository_size + lfs_objects_size`를 읽어 항목의 `size`(바이트)에 싣고 화면의 "크기" 열에 보여 준다(그룹 프로젝트 목록 API는 statistics를 주지 않는다). 그 밖의 프로젝트(모두 같음, 대상 ref 삭제만 있음)는 크기를 비운다("크기 모름"). 대상 ref 삭제만 있는 프로젝트는 원본을 받지 않아 디스크 여유 확인도 생략한다. 쓰기 때 LFS 판정은 비교 때 읽은 통계를 다시 쓴다. 쓰기는 크기가 작은 프로젝트부터 하고, 크기를 모르면 맨 뒤에 한다. GitLab 통계는 비동기로 갱신되어 push 직후에는 실제보다 작게 나올 수 있다.
- LFS: push할 ref(프로젝트 전체면 모든 브랜치·태그) 끝 커밋의 `.gitattributes`(하위 폴더 포함)에 `filter=lfs`가 있거나, 없더라도 원본 `statistics.lfs_objects_size`가 0보다 크면 git push 전에 `git lfs fetch --all`(원본)과 `git lfs push`(대상, push할 ref 이력. 프로젝트 전체면 `--all`)를 실행한다. 대상 GitLab은 LFS 객체가 없는 커밋 push를 거부한다. 대상은 ref 하나라도 LFS 객체가 빠지면 그 push의 모든 ref를 거부하고, git-lfs도 올릴 객체 하나가 로컬에 없으면 아무것도 올리지 않는다. 그래서 LFS 받기·올리기 실패는 프로젝트를 멈추지 않고 문구로만 남긴 채 git push를 한다. push가 `LFS objects are missing`으로 거부되면 (LFS 판정이 없음이었으면 LFS 전체를 올리고 다시 push한 뒤) 거부된 ref를 하나씩 그 ref의 LFS 객체를 먼저 올리고 다시 push해, 원본에 포인터만 있는 ref만 실패로 남기고 나머지는 반영한다. 이때 삭제 ref는 삭제 refspec(`:<ref>`)과 비교 때 본 커밋의 lease로 다시 보내고 LFS 객체는 올리지 않는다. 비교 뒤 push할 ref가 모두 없어져 삭제만 남으면 LFS 판정·전송을 하지 않는다. 원본 서버에 없는 객체(404)는 oid 앞 12자를 실패 사유에 붙인다. LFS 주소는 `-c lfs.url`(올릴 때는 `lfs.pushurl`도)로 연결 설정의 저장소 주소 + `/info/lfs`에 못 박는다. 저장소의 `.lfsconfig`에 `lfs.url`이 있으면 git-lfs가 원격 주소보다 그 값을 먼저 써서(캐시 저장소 HEAD 브랜치에서 읽음) 대상에 올린다면서 원본으로 올리고 성공으로 끝나, 대상이 push를 거부했기 때문이다. 받기는 연결 주소로 안 되면 `.lfsconfig` 주소(별도 LFS 서버)로 한 번 더 받는다. 통계는 비동기로 갱신되어 LFS를 쓰는데도 0일 수 있으므로 저장소 내용을 먼저 본다(판단할 수 없으면 LFS 전송을 한다). 캐시 저장소(`data/repos/<방향>-<id>.git`)는 프로젝트 하나씩 받고 → push하고 → (실패해도) LFS 객체까지 지운 뒤 다음 프로젝트로 넘어가, 디스크는 가장 큰 프로젝트 하나만큼만 쓴다. 다음 동기화는 처음부터 다시 받는다. 실행을 시작할 때 중단으로 남은 캐시를 모두 지우고, 받기 전 디스크 여유가 원본 크기(git + LFS 통계)×1.2 + 5GB보다 적으면 그 프로젝트는 받지 않고 실패로 남긴다(자동 동기화가 디스크를 채우지 않게). 캐시 저장소에 `dxorigin`·`dxdest` 원격을 두고 인증은 헤더 환경변수로 넘긴다. git fetch·push와 LFS 전송은 시간 제한이 없다(그 밖의 git 명령은 10분). 이 명령들은 `--progress`(LFS는 `GIT_LFS_FORCE_PROGRESS=1`)로 실행해 마지막 진행 줄을 실행 상태의 `transfer`에 싣고, 진행 줄이 없는 HTTP fetch는 5초마다 잰 객체 폴더 크기 증가분을 싣는다. 출력과 크기 변화가 1분 넘게 없으면 `N분째 진행 없음`을 붙인다. 반쯤 끊긴 연결에서 끝없이 기다리지 않게 fetch·push는 `-c http.lowSpeedLimit=1000 -c http.lowSpeedTime=<DX_GIT_LOW_SPEED_SECS, 기본 600>`으로 실행하고, 모든 git 명령은 출력·크기 변화가 `DX_GIT_STALL_MINUTES`분(기본 15, 0이면 끔) 없으면 프로세스 트리를 끊고 "무응답으로 끊음"으로 실패 처리한다(서버가 말없이 처리하는 구간을 감안해 길게 둠. 진행 출력이 있으면 계속). 오류 문구에서는 진행 줄을 걷어 낸다.
- LFS href: GitLab은 batch 응답의 업로드·다운로드 주소를 `external_url`로 만든다. 프로젝트 `http_url_to_repo`의 기준 주소가 연결 설정 주소와 다르면 `lfs.transfer.enablehrefrewrite=true`와 `url.<설정 주소>.pushInsteadOf`(원본은 `insteadOf`)=`<external_url>`을 붙여 연결 설정 주소로 보낸다. 이관 중 대상 `external_url`을 컷오버 도메인으로 두면 업로드가 원본으로 가는 문제를 막는다.
- LFS 받기·올리기 경고는 push가 성공해도 결과 `message`에 붙인다(거부 사유에 이미 붙었으면 생략).
- MR 커밋(`archiveMrRefs`, 기본 꺼짐)
  - 대상 커밋 집합: 모든 MR의 head(원본 `git ls-remote <url> refs/heads/* refs/tags/* refs/merge-requests/*/head` 한 번으로 브랜치·태그와 함께 읽음), 병합 MR의 `merge_commit_sha`·`squash_commit_sha`와 diff `base/start/head_sha`(`GET /projects/:id/merge_requests?state=merged`, MR마다 `GET …/merge_requests/:iid`의 `diff_refs`. 병합 MR은 바뀌지 않아 프로세스 메모리에 캐시). merged-mr 스크립트(`import_merged_mrs.rb`)가 대상에 있는지 보는 커밋과 같음
  - 빼는 커밋: 원본 브랜치·태그 끝(그 ref 항목이 옮김), 대상 브랜치·태그 끝, 대상 기본 브랜치의 조상(merge-base, 불변 캐시), 대상 `GET /projects/:id/repository/commits/:sha`가 200인 커밋. 404만 없음으로 읽고 다른 오류는 비교 실패로 올림
  - 쓰기: 원본에서 `git fetch <url> +<sha>:refs/dx-mr/<iid>/<role>`로 한 번에 받고, 실패하면 하나씩 SHA → (head면) `refs/merge-requests/<iid>/head` → `refs/keep-around/<sha>` 순으로 다시 받음. 끝내 못 받은 커밋은 사유와 함께 그 MR 항목 실패. 받은 커밋은 대상 `refs/tags/mr-archive/<iid>/<role>`로 `--push-option=ci.skip`을 붙여 브랜치·태그와 따로 push(태그 파이프라인의 배포 작업 방지. 웹훅·Jenkins 연동은 막지 않음)
  - 보관 ref 이름: GitLab은 `refs/merge-requests/`·`refs/keep-around/` 등을 읽기 전용(hidden ref)으로 두어 push를 `deny updating a hidden ref`로 거부함. heads·tags 밖 이름은 화면·기본 clone·보호 규칙에서 안 보여 태그로 둠
  - 대상 `mr-archive/*` 태그는 일반 태그 비교에서 빼서 대상 전용 태그 삭제 후보가 되지 않게 함. 원본에 그 MR이 없으면 extra(건드리지 않음). 같은 이름이 다른 커밋이면 충돌(lease로만 덮어씀). 자동 동기화는 `allowForcePush`를 끄므로 누락만 올림
- 강제 push·대상 ref 삭제는 `allowForcePush`가 켜져 있어야 하고, 비교할 때 본 커밋이 대상에 그대로 있을 때만 통과한다(`--force-with-lease=<ref>:<sha>`).
- 삭제 예약된 그룹·프로젝트(`marked_for_deletion_on`, 옛 `marked_for_deletion_at`)와 예약된 그룹 아래 프로젝트는 목록에서 뺌. 대상에만 있는 프로젝트는 syncable=false로 표시만 함(프로젝트 삭제 안 함).
- 비교 후 원본에서 지워진 ref는 받은 캐시에 없으므로 "건너뜀"으로 기록하고 push에서 뺀다(git push는 없는 src refspec 하나로 전체를 거부함).
- 브랜치 관계 판정에서 "커밋 없음"으로 읽는 응답은 404와 400 `Could not find ref` 뿐이다. 401·403·429 등은 오류로 올려, 분기로 오판해 강제 push 대상이 되지 않게 한다.
- 대상에 없는 담당자·마일스톤은 지우지 않고 그 필드를 보내지 않는다.
- 동기화 실행 전 확인 대화상자에 방향·쓰기 대상·건수를 보여준다.
- git 인증은 URL이 아닌 `GIT_CONFIG_PARAMETERS` 환경변수 헤더로 넘겨(git 2.30 이하도 읽음) 프로세스 목록·로그에 토큰이 남지 않게 한다. askpass는 연결 설정과 같은 호스트에만 토큰으로 답한다.
- GitLab REST는 리다이렉트를 따라가지 않는다. 3xx면 `Location`을 담은 오류로 올려, 연결 URL을 최종 주소(https 등)로 고치게 한다.

### 재점검 3차에서 바뀐 동작 (2026-12-19)
- 저장소
  - 스위치를 끄면 fetch·LFS·push 중이던 프로젝트도 다음 git 단계를 시작하지 않고 "중단"으로 보고함
  - Windows·macOS(대소문자 무시)에서 git 2.45 이상이면 원본 캐시는 항상 reftable. 2.45 미만이면 대소문자 겹침 ref와 `"` `<` `>` `|`가 든 ref를 "건너뜀"
  - 기본 브랜치·태그 커밋·하위 그룹 조회는 경로(`%2F`) 대신 검색 쿼리·SHA·id로 함
- 메타데이터
  - 이슈 생성 번호(iid)가 원본과 다르면(sudo 사용자 권한 부족) 지우고 관리자 명의로 다시 만듦. 그래도 다르면 지우고 그 프로젝트의 이슈 생성을 서버 재시작 때까지 멈춤
  - 대상에 없는 사용자는 원본이 active·blocked·deactivated일 때만 만들고, blocked·deactivated는 만든 직후 상태를 적용함. 대상 blocked → 원본 deactivated는 unblock 후 deactivate
  - 만료된 SSH 키는 비교·쓰기 제외. 대상 숨김(hidden) 변수는 값 비교 제외(원본 값만 바뀐 경우는 감지 못 함)
  - 댓글 비교는 순서를 보지 않음. MR은 iid가 같아도 제목이 다르고 다른 후보가 있으면 iid로 짝짓지 않음
  - 삭제 예약 그룹은 루트·최상위(전체 그룹 모드)·하위 그룹 전체를 제외함. 그룹·프로젝트 경로 짝 맞춤은 대소문자 무시
- API·화면
  - `/api/sync`는 매핑의 `source`·`target` 경로를 함께 받아 번호가 가리키는 매핑과 다르면 거부함(화면·push-relay는 항상 보냄). `auto: true`는 forward만 받음
  - 차례를 기다리는 동안 강제 push 허용을 끄면 그 실행에도 반영함
  - 확인창은 고른 항목 중 대상 ref 삭제·되감기 건수를 경고함
  - 상단에 구역별 최근 끝난 실행을 보여 주고, 서버가 재시작되어 실행이 사라지면 안내 띠를 띄움(`/api/status`의 `recent`·`serverStartedAt`)
  - 비교 결과가 낡았는지 판정할 때 상위·하위로 겹치는 매핑의 쓰기도 봄
  - 기준선 잡기는 원격 쓰기가 아니라 동기화 스위치가 꺼져도 허용하는 예외. Origin `null`은 403
- Jenkins·Nexus
  - Nexus 선택 동기화에서 maven-metadata.xml을 고르면 같은 디렉터리의 대상에 없는 내용 파일을 보고 보류함. 내용 파일이 쓰기 직전 확인을 포함해 실패하면 그 디렉터리 메타데이터를 막음
  - "다름" 파일을 검색으로 확인할 수 없으면 대상을 받아 체크섬 비교(64MB 초과는 실패)
  - 실행 전체를 막는 인증 오류는 401뿐. 403은 Nexus 저장소·Jenkins 최상위 폴더 범위만 막음
  - Jenkins는 비교 때 없던 상위 폴더만 만들고, 403 crumb 오류면 crumb을 받아 한 번 다시 보냄
  - 도구 연결 URL에 계정·비밀번호가 있으면 저장 거부. Nexus 저장소 하나의 목록 조회 실패는 그 저장소만 안내 항목으로 남김
  - 동기화 직후 비교 재사용은 성공 1건 이상일 때만, 비교 시각은 실제 목록을 읽은 시각

### 끊긴 실행·건너뜀 표시 (2026-12-19)
- 진행 중 표식(`lib/history.ts` `markInflight`·`clearInflight`·`recoverInterrupted`, `lib/lanes.ts` `runInLane`)
  - 실행을 시작하면 `data/runs-inflight.json`(실행 id·구역·종류·group·mapping·방향·trigger·시작 시각 목록)을 임시 파일→이름 바꾸기로 쓰고, 끝나면(성공·실패·예외) 그 항목을 지움. 표식을 쓰지 못해도 실행은 계속함
  - 서버 기동 때(`startScheduler` → `recoverInterruptedRuns`) 남은 표식 중 이 프로세스가 돌리지 않는 것을 이력에 실패 1건(`total 1, ok 0, failed 1`, 결과 action `중단(서버 재시작)`, 메시지에 시작 시각)으로 남기고 지움. 자동 실행이었으면 `trigger: "auto"`. 같은 실행을 구역별 최근 실행에 `result: "interrupted"`로 넣음
  - mapping: GitLab은 실행 Ctx의 매핑(전체 그룹 모드는 최상위 그룹별 매핑), 도구는 `{source: 연결 이름, target: 연결 이름}`
- 충돌 건너뜀 건수(`lib/kinds/index.ts`): 쓸 수 있는 후보 중 충돌이라 뺀 항목 수를 결과 `conflicts`로 돌려줌(자동·`full`·keys 없는 실행). 이력 항목에도 남기며(`RunEntry`), 스케줄러·전체 그룹 모드는 쓴 항목이 없어도 `conflicts`가 있으면 이력에 남김. 스케줄러 `lastAuto.conflicts`, 최근 실행 `conflicts`로 상단에 "충돌로 건너뜀 M"을 표시함. 결과(`result`)는 실패가 없으면 그대로 ok
- 최근 실행(`/api/status` `recent`): 구역별 목록(최근 것이 앞, 최대 20건). 같은 종류·group·방향은 마지막 1건만 둠(`pushRecent`). 상단 대표 결과(`laneHeadline`)는 실패·중단(서버 재시작)이 있으면 그중 가장 최근 것, 없으면 가장 최근 실행. 나머지 실패·중단 건수를 함께 표시함
- 자동 회차 묶임(`lib/scheduler.ts`): 도는 회차의 시작 시각을 두고 구역 상태 `autoSince`(가장 먼저 시작한 회차)로 내보냄. 60분(`AUTO_OVERDUE_MINUTES`)을 넘으면 상단에 "자동 회차가 N분째 끝나지 않음"을 표시함. 끊지는 않음
- push-relay(`scripts/push-relay.mjs`): `/api/sync`가 연결 실패·시간 초과·5xx·429면 같은 매핑 작업에 키를 합쳐 대기열에 되돌리고 `RELAY_RETRY_BASE_MS`(5초)×2^(n-1), 상한 `RELAY_RETRY_MAX_MS`(5분) 뒤 다시 보냄. `RELAY_RETRY_MAX`(10회)를 넘으면 버리고 키를 로그에 남김. 그 밖의 4xx는 다시 보내지 않음. 매핑 조회 실패도 같은 간격으로 다시 시도함

## 9. 충돌 감지 (`lib/conflict.ts`, `lib/baseline.ts`)
원본 값으로 덮어쓰면 대상 쪽 수정이 사라지는 항목을 찾는다.

- 기준선: 항목을 맞춘 직후(쓴 뒤 양쪽을 다시 읽는다) 또는 처음 "동일"로 확인됐을 때, 비교 필드별 해시를 source·target 각각 `data/baseline.json`에 남긴다. 값 원문은 저장하지 않는다.
- 판정: 지금 다른 필드 중 대상 값이 대상 쪽 기준선과 달라진 것이 있으면 충돌이다. 원본 쪽도 기준선과 다르면 "양쪽에서 수정됨", 아니면 "대상에서 수정됨".
- 기준선이 없는 이슈·MR: 작성 시각이 2초 넘게 다르고 제목도 다르면 "서로 다른 항목"(양쪽에서 따로 만들어 같은 번호를 받은 경우), 대상의 수정 시각이 더 최근이면 "대상이 더 최근에 수정됨".
- 충돌 항목은 `DiffItem.conflict`에 사유가 담기고, 전체(`full: true`, keys가 있어도)·자동(`auto: true` 포함) 동기화에서 빠진다. 선택 동기화(`full` 없음)의 `keys`로 직접 고르면 덮어쓴다.
- MR 기준선 키: 방향과 무관하게 source 쪽 iid(`경로::!<source iid>`)를 써서 양방향이 공유한다. 역방향에서 source에 짝이 없는 MR은 `경로::target!<target iid>`. 역방향에서 제목이 바뀐 MR을 기준선으로 짝 맞출 때 같은 브랜치에 짝 없는 원본 MR이 둘 이상이면 맞추지 않는다.
- 사용자(인스턴스 단위) 기준선 키: 매핑과 무관한 `users|*|*|…` 하나(11장). 예전 매핑별 키는 처음 읽을 때 가장 최근 관측으로 옮긴다.
- 한계: 기준선도 수정 시각도 없는 종류(라벨·변수·멤버·그룹·사용자)는 첫 비교 전에는 판정할 수 없다.

## 10. 접근 제한과 요청 속도
- `lib/api.ts`의 공통 처리에서 요청을 거른다: `Host`가 `127.0.0.1`·`localhost`·`[::1]`(또는 `DX_ALLOWED_HOSTS`)가 아니면 403, `Origin`이 다르거나 `Sec-Fetch-Site`가 같은 출처가 아니면 403, 본문이 JSON이 아니면 403.
- 설정 저장(`PUT /api/settings`)은 연결·매핑만 다룬다. URL이 바뀌었는데 토큰이 비어 있거나 그쪽 토큰이 환경변수면 거부한다. 환경변수로 준 값은 파일에 옮겨 적지 않는다.
- 옵션은 `PATCH /api/settings`로 일부만 보내고 서버가 저장된 값에 합친다. 화면이 가진 낡은 값으로 다른 옵션을 되돌리지 않는다.
- `lib/rate-limit.ts`가 GitLab 공식 문서의 엔드포인트별 기본 제한(분당)에 맞춰 보내는 속도를 조절한다. 같은 토큰을 쓰는 다른 도구 몫으로 25%를 남긴다. 그래도 429가 오면 `Retry-After`(없으면 60초)만큼 기다려 두 번까지 다시 보낸다.

| 엔드포인트 | 공식 기본값(분당) | 출처 |
|---|---|---|
| `GET /users/:id/keys`, `gpg_keys` | 120 | docs.gitlab.com/rate_limits/api/users/ |
| `GET /groups/:id` | 400 | docs.gitlab.com/rate_limits/api/groups/ |
| `GET /groups/:id/projects` | 600 | 같은 문서 |
| `GET /projects/:id` | 400 | docs.gitlab.com/rate_limits/api/projects/ |
| 댓글 생성 | 300 | docs.gitlab.com/rate_limits/content_creation/ |

## 11. 전체 그룹 모드 (`mapping=all`, `lib/all-groups.ts`, `lib/kinds/all.ts`)
일괄 전환(백업·복원)으로 source·target 그룹 경로가 같다는 전제에서, 설정한 매핑 대신 원본 최상위 그룹 전체를 비교·동기화한다.

- 매핑 만들기: 원본(방향 기준 origin)에서 `GET /groups?top_level_only=true&all_available=true`로 최상위 그룹을 모아 `{source: p, target: p}` 매핑 목록을 만든다(`pairTopGroups`). groups 종류만 대상 최상위 그룹도 읽어, 대상에만 있는 경로를 `extra`(쓸 수 없음, "원본에 없는 최상위 그룹")로 붙인다.
- 비교: 매핑마다 기존 `Ctx`로 `plan`을 돌린다(동시 2개, `lib/rate-limit.ts` 그대로). 충돌 판정·기준선 키는 매핑별 `Ctx` 기준이라 그룹별 모드와 공유된다. 한 그룹이 실패하면 메시지 앞에 `[그룹]`을 붙여 전체 비교를 실패로 돌려준다.
- 인스턴스 종류(`INSTANCE_KINDS` = users)는 매핑과 무관해 `ALL_MAPPING`(`*`/`*`)으로 한 번만 돈다. 기준선 키는 그룹별 모드에서도 같은 `users|*|*|…`(9장).
- 항목 변환(`scopeItem`): `key` → `<루트>|<key>`(그룹 경로에 `|`가 없어 첫 `|`로 나눈다), `scope`·`scopeRel` → 루트 포함 경로(범위 없는 그룹 종류는 루트). 응답의 `origin.root`·`dest.root`는 빈 문자열이고 `all: true`, `groups`(비교한 최상위 그룹)를 더한다. 화면의 `scopeUrl`은 빈 root를 건너뛰고 경로를 잇는다.
- 동기화: keys가 있으면 접두사로 매핑별로 나누고(`splitKeys`, 접두사 없는 키는 400), 없으면 원본 최상위 그룹 전체를 돈다. 매핑마다 기존 `execute`를 불러 GitLab 구역 차례·`syncEnabled`·충돌 제외(`full`이면 keys가 있어도)·기준선 기록을 그대로 따른다. 시작 전에 스위치를 확인해 꺼져 있으면 400, 도중에 꺼지면 남은 그룹을 멈춘다. 그룹 하나가 실패하면 결과에 "실행 실패" 1건을 넣고 다음 그룹으로 간다. 합계에는 중단(`stopped`)도 더한다.
- 이력은 매핑별로 남긴다(쓸 항목이 없던 그룹은 남기지 않는다). 응답은 합친 `HistoryEntry` 모양(`mapping: ALL_MAPPING`, 결과 키·제목에 그룹 경로)이며 이력 파일에는 따로 쓰지 않는다.
- 상태: 실행(`runs[]`)의 `group`에 `전체 i/n · <그룹>`(사용자는 `전체 그룹`)을 넣는다.
- 화면: 선택 상자 맨 위에 "전체 그룹(최상위 자동)"(값 `all`, 브라우저 저장값 `dx.mapping`). 매핑이 0개면 기본값이 된다.
- 범위 밖: 사용자 개인 네임스페이스 프로젝트. 대상에만 있는 최상위 그룹은 groups 종류 외에는 표시하지 않는다.

## 12. Jenkins·Nexus 증분 동기화 (`lib/tools/*`)
백업·복원으로 1차 일괄 전환한 뒤 cutover 전까지 온프레미스(source)의 변경분을 AWS(target)에 계속 맞춘다. cutover 때 온프레미스를 막고 DNS만 바꾼다는 전제다.

- 단위: 그룹 매핑 대신 도구별 연결 쌍(`ToolPair`: 이름, source·target의 URL·계정·토큰). Jenkins는 환경별(dev·stg·prod)로 여러 쌍, Nexus는 보통 1쌍. 저장은 `PUT /api/tools`, 토큰 규칙은 GitLab 연결과 같다(빈 값 유지, URL·계정을 바꾸면 다시 입력). Nexus는 `newUserPassword`(신규 사용자 초기 비밀번호)도 같은 방식으로 저장한다(빈 값 유지, target URL이 바뀌면 지움, 설정 조회는 `newUserPasswordSet`만).
- 실행기(`lib/tools/index.ts`): 도구 구역(13장)에서 대상 서버 URL 차례로 돌고 `syncEnabled`를 검사한다. 기준선 키는 `도구|쌍 이름|항목 키`, 파일은 도구별 `data/baseline-<도구>.json`(GitLab은 `baseline.json`). 기준선 캐시는 `globalThis`에 두어 스케줄러와 route handler가 같은 값을 본다.
- 기준선·충돌 규칙(도구)
  - "동일"이면 기준선을 지금 값으로 갱신한다(GitLab 종류도 같음). 옛 기준선이 남아 한쪽만 바뀐 것을 "양쪽에서 수정됨"으로 보는 일을 막는다.
  - 기준선 쌍 규칙: 양쪽 값이 마지막 기준선과 그대로면 글자가 달라도 "동일"(비고 "형식 차이만")로 본다. 2.580은 받은 config.xml을 다시 직렬화해 원본과 글자가 같아질 수 없으므로, 쓴 직후 항목별로 다시 읽은 쌍(`Entry.after`)을 그대로 기준선으로 남긴다(목록 전체를 다시 읽지 않음).
  - 기준선이 없는 "다름"은 어느 쪽이 바뀐 것인지 알 수 없어 충돌(`기준선 없음: …`)로 두고 전체·자동 동기화에서 뺀다. 화면의 "기준선 없음 N건 선택"으로 확인 후 골라 쓰거나, 이관 직후 형식 차이뿐이면 "현재 상태를 기준선으로"(`POST /api/tools/baseline`, 원격에 쓰지 않음)로 잡는다.
  - 기준선에 대상 값이 있는데 대상에 없으면 "대상에서 삭제됨" 충돌로 두어 다시 만들지 않는다. 대상에서 지운 Jenkins 폴더 아래 원본에서 새로 생긴 job도 "상위 'F'이(가) 대상에서 삭제됨" 충돌로 둔다(선택 동기화에서도 그 폴더를 함께 골라야 씀).
- 역방향(target → source)은 온프레미스 읽기 전용 원칙에 따라 `keys`로 고른 항목만 쓴다(전체 역방향은 400). 동기화·기준선 요청은 연결 이름(`pair`)도 받아 번호가 가리키는 연결과 다르면 400으로 거부한다.
- 동기화하지 않는 것: 사용자·API 토큰·자격증명 저장소(Jenkins 폴더·멀티브랜치·조직 폴더의 `FolderCredentialsProperty`), 비밀번호·토큰·외부(LDAP) 사용자·blob store·콘텐츠 셀렉터·태스크(Nexus). job 설정 안의 암호화 값·원격 트리거 토큰 같은 job 설정 일부는 옮긴다. 대상에만 있는 job·파일은 건드리지 않는다.
- Jenkins(`jenkins.ts`, `jenkins-xml.ts`)
  - 목록: `/api/json?tree=jobs[name]`(대괄호는 인코딩, Tomcat이 400을 냄)를 폴더(`com.cloudbees.hudson.plugins.folder.Folder`)만 따라 내려간다. 멀티브랜치·조직 폴더는 설정만 맞춘다(하위 job은 스캔으로 생김).
  - 비교: `config.xml`을 정규화해 비교한다. XML 선언, 태그 안의 `plugin="이름@버전"` 속성, 태그 줄의 들여쓰기·한 줄 저장, 빈 요소(`<a></a>`↔`<a/>`), 속성 따옴표, 2.580 재직렬화 문자 참조(`&apos;` `&quot;` `&#13;`↔`&#xd;`) 차이를 없앤다. 글(스크립트 본문)의 들여쓰기·빈 줄은 남긴다. 자격증명 저장소는 비교에서 빼고, 원본 자격증명 ID 중 대상에 없는 것을 비고에 보여준다. 차이는 처음 다른 줄을 보여주며, 비밀값 줄(`{AQAAAB…}`, `<authToken>` 등)은 가린다.
  - 2.580 실측 복원 직후 형식 차이: `blockBuildWhen*Building`·`configuredLocalRules`·`<actions/>` 등 기본 필드 추가. 정규화로 없애지 않고 기준선("현재 상태를 기준선으로")으로 처리한다.
  - 쓰기: 없으면 `POST {상위}/createItem?name=`(상위 폴더가 없으면 원본 폴더 설정으로 먼저 만듦), 있으면 `POST {job}/config.xml`. 유형과 상관없이 실행 직전 대상 설정을 다시 읽어 대상의 자격증명 저장소를 원본 설정에 옮겨 심고 원본 것은 보내지 않는다(심을 곳을 못 찾으면 그 항목 실패). job 유형(`_class`)이 다르거나 대상의 상위 항목 유형이 다르면 쓸 수 없음. 한 항목의 config.xml을 못 읽으면 그 항목만 쓸 수 없음으로 표시한다. `.`·`..` 이름은 거부한다.
  - 쓰기 순서: 깊이가 얕은 것부터, 같은 깊이 안은 최대 3건 동시. 공통 상위 폴더는 한 번만 만들고, 결과는 입력 순서, 진행 강조는 마지막에 시작한 항목 하나.
  - 같은 실행에서 쓰지 못한 폴더 아래 항목은 쓰지 않고 그 사유로 실패 처리한다(하위 job이 폴더를 대신 만들어 폴더의 쓰기 직전 확인을 우회하지 않게).
  - job 설정 안의 암호화 값(`{AQAAAB…}`)은 원본 키로 암호화돼 있다. 홈 복원으로 `secrets/`가 같을 때만 대상에서 풀린다.
  - 인증: 계정 + API 토큰(Basic). API 토큰 요청은 CSRF crumb 없이 쓸 수 있다.
- Jenkins 플러그인·노드·뷰·컷오버 점검(`jenkins-extra.ts`). 운영자가 `server/03-plugins.sh`·`06-cutover.sh`의 일부를 대시보드에서 하도록 한 것
  - 키 접두어 `plugin:`·`node:`·`view:`·`info:`(job은 `job:`). `type`은 "플러그인"·"노드"·"뷰"·"점검"이라 화면의 항목 종류 필터에 그대로 나온다.
  - 순서: 비교 결과와 쓰기 모두 플러그인 → 노드 → 폴더·job(얕은 깊이부터) → 뷰. job 설정이 플러그인 클래스를 쓰고 뷰가 job 이름을 담기 때문이다. 실행 상한(`maxPerRun`)이 비교 결과 앞에서부터 자르므로 이 순서가 상한에도 적용된다. 플러그인·노드·뷰는 한 건씩 차례로 쓴다.
  - 선택 동기화(`keys`)는 고른 키의 종류만 읽는다(플러그인만 고르면 job 목록을 읽지 않음). 전체 비교에서 플러그인·노드·뷰 목록을 못 읽으면 job 비교를 막지 않고 `info:<종류>` 안내 항목으로 보인다(선택 동기화는 오류로 끝냄).
  - 플러그인 비교: `GET /pluginManager/api/json?tree=plugins[shortName,version,active]`. 버전은 점·대시·밑줄 조각을 숫자·글자로 나눠 비교한다(근사, Jenkins `VersionNumber`와 다를 수 있음). 대상에 없음·낮음 → 동기화 가능. 대상이 같거나 높음 → "동일"(높으면 비고). 대상에만 있음 → extra. 원본 비활성 → 쓸 수 없음.
  - 플러그인 기준선: "동일"일 때만 snap(`version`)을 남긴다. "다름"(대상 낮음)은 snap이 없어 기준선 없음 충돌이 되지 않는다(올리기만 하므로 방향이 분명). 설치 성공 뒤 `after`로 기준선을 남겨, 이후 대상에서 지우면 "대상에서 삭제됨" 충돌로 다시 설치하지 않는다.
  - 플러그인 쓰기: 쓰기 직전 양쪽 목록과 `GET /updateCenter/api/json?tree=restartRequiredForCompletion,jobs[id,errorMessage,plugin[name,version],status[type,success]]`를 다시 읽는다. 원본 버전이 바뀌었으면 실패, 대상이 이미 같거나 높으면(앞 항목의 의존성) 쓰지 않고 성공, 대상 버전이 비교 때와 다르면 실패, 같은 플러그인의 설치 작업이 진행 중·재시작 대기면 다시 요청하지 않는다. 그 밖에는 `POST /pluginManager/installNecessaryPlugins`(본문 `<jenkins><install plugin="이름@버전"/></jenkins>`, 응답 302는 따라가지 않고 접수로 봄)로 요청하고, 새 설치 작업 상태를 2초 간격 최대 60초 확인한다. `Failure`면 `errorMessage`로 실패, 작업이 생기지 않으면(대상 업데이트 센터 목록에 없음) 실패, 시간 안에 끝나지 않으면 "진행 중"으로 성공 처리(기준선 없음). `SuccessButRequiresRestart` 또는 `restartRequiredForCompletion`이면 결과에 "대상 재시작 필요"를 붙이고 재시작은 하지 않는다. Jenkins는 업데이트 센터가 주는 판을 설치하므로 원본 버전과 다를 수 있다(낮으면 결과에 표시).
  - 비교 때 대상에 같은 플러그인의 설치 작업이 진행 중이거나 재시작 대기면 쓸 수 없음(비고 "재시작 필요")으로 두어 자동 동기화가 매 회차 다시 요청하지 않게 한다.
  - 노드 비교: `GET /computer/api/json?tree=busyExecutors,computer[displayName,oneOffExecutors[currentExecutable[url]]]`에서 기본 노드(`hudson.model.Hudson$MasterComputer`)를 빼고, `GET /computer/<이름>/config.xml`을 job과 같은 정규화로 비교한다. `_class`나 config.xml 루트 요소가 다르면 쓸 수 없음. 대상에 없는 노드는 루트가 `<slave>`(고정 에이전트 DumbSlave)일 때만 만든다(클라우드 노드는 대상 클라우드 설정으로).
  - 노드 자격증명: 원본 config.xml의 `<credentialsId>`가 대상 `GET /credentials/store/system/domain/_/api/json?tree=credentials[id]`(ID만 읽음)에 없으면 비고에 적는다. 읽지 못하면 "확인 못 함"으로 적는다. 자격증명 값은 REST로 읽을 수 없어 옮기지 않는다.
  - 노드 쓰기: 쓰기 직전 양쪽 config.xml 재확인(job과 같음). 없으면 `POST /computer/createItem?name=`(XML 본문, 2025-11 Jenkins 코어 PR #11229로 추가)을 먼저 보내고, 노드가 생기지 않았으면(옛 Jenkins) `POST /computer/doCreateItem`(폼 `name`·`type=hudson.slaves.DumbSlave`·`json`, 기본 JNLP 에이전트, 302는 접수로 봄)으로 만든 뒤 `POST /computer/<이름>/config.xml`로 덮어쓴다. 덮어쓰기가 실패하면 방금 만든 노드를 `doDelete`로 지운다. 있으면 `POST /computer/<이름>/config.xml`(대상은 유형이 같아야 받음).
  - 뷰: `GET /api/json?tree=views[name]`의 최상위 뷰 중 `hudson.model.AllView`를 뺀다. 폴더 안 뷰는 범위 밖. `GET /view/<이름>/config.xml` 정규화 비교, 없으면 `POST /createView?name=`(application/xml), 다르면 `POST /view/<이름>/config.xml`(대상은 유형이 같아야 받음, 이름은 유지됨). 쓰기 직전 재확인·기준선은 job과 같다.
  - 403 범위: job은 최상위 폴더, 플러그인·노드·뷰는 종류별. 401은 job을 포함한 실행 전체를 막는다.
  - 컷오버 점검 `info:cutover`(전체 비교에만): 양쪽 `busyExecutors`와 Pipeline one-off 실행기 수(`06-cutover.sh`와 같은 기준), 대상 `restartRequiredForCompletion`. 실행 중 빌드가 있거나 재시작이 필요하면 "다름", 아니면 "동일". 항상 쓸 수 없음이고 snap이 없어 기준선에 남지 않는다.
- Nexus(`nexus.ts`)
  - 대상: 이름이 같은 hosted 저장소(설정의 `repositories`로 좁힘, 비우면 전체). 대상에 저장소가 없거나 형식·유형이 다르면 파일은 쓸 수 없음으로 표시한다(저장소는 설정 항목 `config:repo/<이름>`으로 만든 뒤 다음 비교에서 씀). 설정에 적은 저장소가 원본에 없거나 hosted가 아니면 비교 전체를 멈추지 않고 `repo:<이름>` 안내 항목으로 보여준다(역방향 비교가 막히지 않게).
  - 목록: `GET /service/rest/v1/assets?repository=`를 `continuationToken`으로 끝까지 읽는다(저장소 3개 동시). 페이지 크기 실측 3.18=10건, 3.98=100건. 3.98은 경로 앞에 `/`가 붙어 지운다. maven2의 체크섬 파일(.md5·.sha1·.sha256·.sha512)은 Nexus가 만들어 주므로 뺀다(raw는 올린 파일이라 비교).
  - 비교: 경로가 같은 파일의 SHA-1(양쪽에 없으면 MD5). 같은 종류의 체크섬이 양쪽에 없으면 "비교 불가"로 쓸 수 없음.
  - npm·pypi(components API 형식, `COMPONENT_UPLOAD`): 목록에서 패키지 파일만 비교한다. npm은 `.tgz`(패키지 메타데이터 경로는 Nexus가 업로드로 만듦), pypi는 `packages/` 아래 `.whl`·`.tar.gz`·`.tgz`·`.tar.bz2`·`.zip`·`.egg`(`simple/` 인덱스 등 생성물 제외). 경로 앞 `/`는 목록 공통 규칙대로 지운다. 쓰기는 원본 GET을 임시 파일로 받으며 SHA-1·MD5 계산(10분 무전송이면 끊음) → 파일 기반 Blob으로 대상 `POST /v1/components?repository=`(multipart `npm.asset` 파일 이름 `package.tgz`, `pypi.asset` 파일 이름은 원본 그대로, Content-Length 붙은 스트림, 시간 제한 10분 + 초당 100KB 기준) → 임시 폴더 삭제 → 대상 같은 경로를 받아 SHA-1이 원본과 같은지 확인(없으면 "같은 경로에 파일이 없음" 실패, 패키지 메타데이터의 이름·버전이 경로와 다를 때). 다름일 때 400이면 쓰기 정책 안내를 붙인다. 검색 질의는 없어 선택 비교·다름 재확인은 목록·내려받기로 한다. 필드 이름은 Nexus Upload API 공식 문서(components-api) 기준. nuget·rubygems·helm·r도 필드(`<형식>.asset`)는 문서에 있으나 업로드 후 생성 경로를 공식 문서로 확인하지 못해 넣지 않았다.
  - maven SNAPSHOT 메타데이터 재빌드(`nexus-rebuild.ts`): 실행 끝에, 이번에 쓴 `*-SNAPSHOT/` 내용 파일의 버전 디렉터리 중 그 메타데이터를 이번에 쓰지 못했고 대상 `maven-metadata.xml` SHA-1이 원본과 다른(없는) 것만 `repository.maven.rebuild-metadata` 태스크(`repositoryName`·`groupId`·`artifactId`·`baseVersion`, `cascadeRebuild=false`)로 만든다. 같은 이름 남은 태스크 삭제 → `POST /v1/tasks` → `POST /v1/tasks/{id}/run` → `GET /v1/tasks/{id}`를 3초마다(`currentState`≠RUNNING이고 `lastRun`이 바뀜, 30분 상한, 스위치 끄면 멈춤) → 삭제. `lastRunResult`가 OK가 아니거나 생성이 404·405면 실패 결과(`task:rebuild-metadata:<저장소>/<디렉터리>`)를 덧붙인다. 덧붙인 결과는 `remaining` 계산에서 뺀다.
  - 설정 항목(`nexus-config.ts`, 키 `config:repo|privilege|role|user/<id>`, `config:realms`, `config:anonymous`, 범위 `(설정)`, 항목 종류 `설정·*`): 파일 비교와 함께 읽는다(선택 비교는 고른 종류만). 종류 하나를 못 읽으면 `config-error:<종류>` 안내 항목만 낸다.
    - 읽기: REST(`/v1/repositorySettings`, `/v1|beta/security/privileges|roles|users|realms/active|anonymous`) → 404면 ExtDirect `coreui_Repository|Privilege|Role|RealmSettings|AnonymousSettings`의 read(헤더 `X-Nexus-UI: true`, 메서드는 read로 고정). 사용자는 3.18.1 `/beta/security/users`
    - 비교 필드(snap): 저장소 = online·blob store·strict 검사·쓰기 정책(대문자)·maven 정책·proxy(remoteUrl·max age)·negative cache·httpClient blocked·autoBlock·group 멤버(순서 유지)·docker(v1·forceBasicAuth·포트·index), privilege = 유형·설명·actions(대문자 정렬, `*`=ALL)·domain·pattern·format·repository·contentSelector·scriptName, 역할 = 이름·설명·privileges·roles(정렬), 사용자 = 이름·메일·상태·roles, realm = 원본 활성 목록과 그중 대상에도 활성인 것, 익명 = enabled·userId·realmName. 빈 값은 00-preflight.sh 와 같은 기본값으로 채운다
    - 쓰기: 쓰기 직전 대상 값을 다시 읽어 `plannedDest`와 다르면 실패. 저장소 생성은 비교 필드 + 형식 기본값(maven `contentDisposition: INLINE`, raw `ATTACHMENT`, nuget proxy 버전), 갱신은 대상 GET 본문에 비교 필드만 덮어 PUT. 사용자 생성만 `ToolPair.newUserPassword`를 본문에 넣고, 갱신 PUT에는 비밀번호가 없다. realm은 대상 활성 목록 + (원본에만 활성이고 대상 available에 있는 것). 쓴 뒤 다시 읽은 값을 `after`로 남긴다
    - 쓸 수 없음: 역방향, 원본 형식 maven2·npm·raw·docker·nuget·pypi 밖 저장소 생성, 대상 blob store 없음, 같은 이름 다른 형식·유형, 기존 저장소 blob store 다름, 대상 기본 제공(readOnly) privilege·역할과 이름 같음, 지원하지 않는 privilege 유형, 초기 비밀번호 없는 신규 사용자
    - 쓰기 순서(`apply`): realm → 익명 → 저장소(hosted → proxy → group) → privilege → 역할 → 사용자 → 내용 파일·docker → 메타데이터. 403은 같은 설정 종류만 막는다
  - 쓰기: 원본 `/repository/<저장소>/<경로>`를 받아 대상 같은 경로에 스트림으로 PUT(maven2·raw). Content-Type은 항상 `application/octet-stream`(form 형식이면 서버가 본문을 폼으로 읽어 빈 파일이 됨). `maven-metadata.xml`은 마지막에 올리고, 대상에 없던 내용 파일을 올리지 못한 디렉터리(와 상위, 저장소별 판정)의 메타데이터는 올리지 않는다. 건수 상한으로 이번에 올리지 않는 새 내용 파일이 있는 디렉터리(같은 저장소의 그 디렉터리와 상위, 저장소 루트 포함)의 메타데이터는 다음 실행으로 미룬다(전체·자동은 `remaining`, 선택 동기화는 건너뜀에 포함). 충돌(대상에서 삭제됨 등)·쓸 수 없는 파일은 미루는 이유로 보지 않는다(세면 그 디렉터리 메타데이터가 영영 미뤄짐). 이때 올린 메타데이터에는 대상에서 지운 버전이 남을 수 있다. 릴리스 저장소가 재배포를 막으면 대상이 409(3.98)·400을 내고 결과에 쓰기 정책 안내를 붙인다.
  - 선택 비교: 고른 경로만 검색 API로 조회한다. 같은 질의(maven2는 groupId·artifactId·baseVersion)는 한 번만, 최대 6개 동시. 찾을 수 없는 경로가 하나라도 있으면 저장소 전체 목록으로 비교한다.
  - 응답 크기: 동일 항목이 3000건을 넘으면 `items`에서 빼고 `sameOmitted: true`(건수는 `summary.same`).
  - docker(`nexus-docker.ts`): 저장소별 레지스트리 주소(`ToolPair.dockerRegistries: {repo, source, target}[]`, docker 커넥터)로 레지스트리 v2 API를 부른다. 인증은 연결 쌍의 Nexus 계정. 주소는 도구 URL과 같은 규칙(http(s), 계정·비밀번호 거부)이고, 주소를 추가·바꾸면 그쪽 토큰을 다시 받는다. 없으면 `repo:<이름>` 안내 항목("docker 레지스트리 주소 미설정")
    - 키 `docker:<저장소>/<이미지>:<태그>`, 항목 종류 `docker`, snap `{digest}`(기준선·충돌 규칙 그대로). 대상에만 있는 태그는 extra
    - 비교: `/v2/_catalog` → `/v2/<이미지>/tags/list`(Link `rel="next"`의 `last`만 받아 같은 경로로 다시 물음) → 원본 매니페스트 GET·대상 HEAD(Accept: docker v2·manifest list·OCI manifest·index)의 `Docker-Content-Digest`(없으면 본문 sha256). 선택 동기화는 고른 태그만 조회. 크기는 config + 레이어 합
    - 형식은 본문 `mediaType`(없으면 `manifests`·`config.mediaType`)으로 판정한다. 3.18.1은 OCI 매니페스트에 docker v2 Content-Type을 붙인다. OCI·스키마 1 등은 쓸 수 없음(05-copy.sh와 같은 판단)
    - 쓰기: 원본 매니페스트를 다시 받아 형식·digest를 확인하고, 대상 태그 digest가 비교 때(`plannedDest`)와 다르면 쓰지 않는다. manifest list면 하위 매니페스트(대상에 없는 것)를 digest 참조로 먼저 올린다. blob은 대상 `HEAD /v2/<이미지>/blobs/<digest>`로 없을 때만 `POST …/blobs/uploads/` → Location(상대·절대, 설정한 주소 밖이면 거부) → `PUT ?digest=`에 원본 GET 스트림을 Content-Length와 함께 보낸다. 400·405·415·416·501이면 새 업로드로 PATCH 후 빈 PUT을 한 번 더 시도한다. 매니페스트는 원본 바이트를 원본 mediaType으로 PUT하고 응답·재조회 digest가 원본과 같은지 본다
    - 인증: Basic으로 보내고 401 + `WWW-Authenticate: Bearer realm=…`이면 realm(설정한 레지스트리 주소 안만)에서 Basic으로 토큰을 받아 다시 보낸다(범위별 캐시, 스트림 본문 전에는 새로 받음). 토큰은 Authorization 헤더로만 보내고 오류 문구에서 가린다
    - 리다이렉트: 기본은 따라가지 않는다. blob GET만 같은 호스트(설정한 주소 안)로의 3xx를 3번까지 따라가고, 다른 호스트면 실패로 둔다(인증값 보호)
    - 진행 표시는 `blob i/n x / y MB 전송`, 10분 무전송이면 끊음. 401은 실행 전체, 403은 그 저장소만 막고(기존 `stopOnAuthError`), 스위치를 끄면 전송 중 요청도 끊는다. 호스트 동시 요청 제한은 레지스트리 호스트(포트 포함) 단위
  - 3.77+ CE 대상은 EULA 동의 전에는 `/repository` 읽기·쓰기가 403이다(복원 스크립트 `accept_eula`가 처리). 연결 테스트가 미동의를 경고한다.
- HTTP(`lib/tools/http.ts`): 경로는 항상 설정한 기본 URL에 붙인다(원격에서 받은 주소로 인증값을 보내지 않음). 리다이렉트는 따라가지 않는다. 오류 본문의 `Basic`·`Bearer` 값은 가린다. http 주소면 연결 테스트가 평문 전송을 경고한다. 설정 조회는 도구 토큰의 끝자리도 돌려주지 않는다.
- 자동 동기화: `options.autoTools`(기본 `[]`)에 고른 도구만, GitLab 회차가 끝난 뒤 연결 쌍마다 source → target 으로 돈다. 충돌 항목은 건너뛰고, 쓴 항목이 있거나 실패한 실행만 이력에 남긴다. `autoTools`가 있으면 `autoKinds`는 비워도 된다(도구만 자동). 개요 화면은 GitLab 종류가 끝났을 때만 다시 비교한다.
- 화면: `/jenkins`·`/nexus`는 기존 비교 표(`DiffView kind=도구 pair=번호`)를 그대로 쓰고, 상단의 그룹 선택은 숨긴다. 범위 링크는 Jenkins 폴더 URL(`job/a/job/b`), Nexus 저장소 탐색(`#browse/browse:<저장소>`).
- 한계
  - Nexus 전체 비교는 해당 저장소 asset 목록을 양쪽 모두 끝까지 읽는다(3100건 약 10초, 3.18 기준). 쓴 뒤에는 목록을 다시 읽지 않는다(13장 정확성). 대형 저장소는 `repositories`로 좁힌다.
  - nuget·rubygems·helm·r 등 업로드 미지원 형식과 docker OCI 형식 이미지는 비교만 하고 수동 이관한다. proxy·group 저장소의 파일은 비교·동기화하지 않는다(저장소 정의만 설정 항목, 저장소 목록에 적으면 `repo:<이름>` "hosted 저장소가 아님" 안내). 예외: `ToolPair.proxyCopies`(`{from: 원본 proxy, to: 대상 hosted}`)에 적은 proxy는 정방향에서만 캐시 파일을 대상 hosted로 올린다. 키는 `asset:<from>/<원본 경로>`, payload는 `repo`=대상 hosted·`from`=원본 proxy·`destPath`(대상 경로가 다를 때), pypi는 파일 이름으로 짝짓고 maven 메타데이터는 뺀다. 대상 hosted 전용 파일은 내지 않는다. 업로드 후 대상 같은 경로에 없으면(pypi 경로 규칙 차이) 실패 대신 기준선 없이 성공으로 두고 다음 비교가 파일 이름으로 확인한다. Nexus blob store·콘텐츠 셀렉터·cleanup 정책·LDAP·태스크는 옮기지 않는다. Jenkins 전역 설정·자격증명·기본 노드·클라우드 노드·All 뷰·폴더 안 뷰는 대상이 아니다.
  - 연결 이름을 바꾸면 기준선 키가 달라져 기준선을 다시 잡아야 한다.

## 13. 실행 구역과 부하 제한 (`lib/lanes.ts`, `lib/host-limit.ts`)
하나의 대시보드에서 GitLab·Jenkins(환경별 여러 쌍)·Nexus를 함께 돌리되, 한쪽의 긴 작업이 다른 쪽을 기다리게 하지 않고 원격 운영 서버와 대시보드 VM에 부하를 몰지 않는다.

- 구역(`Lane` = gitlab·jenkins·nexus): `runInLane(lane, key, …)`가 같은 key는 차례로, 구역마다 동시 실행 한도(GitLab 1, Jenkins `DX_JENKINS_PARALLEL` 기본 2, Nexus `DX_NEXUS_PARALLEL` 기본 1)까지 돌린다. key는 GitLab `gitlab`, 도구 `도구|대상 URL`(역방향이면 source URL). 자리는 기다리는 쪽에 그대로 넘겨 한도를 넘지 않는다.
- 상태(`/api/status`): `{ runs: RunInfo[], lanes: { gitlab|jenkins|nexus: { queued, nextAutoAt, lastAuto, autoRunning } }, done }`. `RunInfo`에 `lane·kind·group·direction·trigger·phase·items·progress`. 화면 잠금·다시 비교는 같은 구역(도구는 같은 연결)의 실행만 본다.
- 중단·예산: 실행 문맥(AsyncLocalStorage)에 시작 시점의 중단 세대와 시간 예산을 둔다. 스위치를 끄면(`PATCH syncEnabled=false` → `requestStop`) `eachEntry`·repos 반복이 남은 항목을 `중단`(실패로 세지 않음, `stopped`)으로 남긴다. 예산(`DX_JENKINS_MAX_MINUTES` 20, `DX_NEXUS_MAX_MINUTES` 30)·건수 상한(`DX_JENKINS_MAX_ITEMS` 300, `DX_NEXUS_MAX_ITEMS` 20000)에 닿으면 남은 항목은 `remaining`으로 다음 실행에 넘긴다(고른 항목 실행은 건수 상한 없음).
- 호스트 문(`hostGate`): 원격 호스트마다 동시 요청 `DX_HOST_CONCURRENCY`(6), 시작 간격 `DX_HOST_MIN_GAP_MS`(20ms). Jenkins·Nexus 요청이 지난다. GitLab REST는 따로 `DX_GITLAB_HOST_CONCURRENCY`(6)·`DX_GITLAB_HOST_MIN_GAP_MS`(20ms), git `ls-remote`는 `DX_GIT_CONCURRENCY`(2). 문 종류마다 자리가 따로다. 자리는 응답 헤더까지 잡는다. 도구 GET은 연결 실패·5xx·429에 1초·2초 뒤 두 번 다시 보낸다.
- 비교: `GET /api/diff`는 (종류·범위·양쪽 URL·방향·그 종류의 완료 횟수) 키로 같은 비교를 한 번만 돌려 나눠 쓴다(서버는 결과를 보관하지 않음. 클라이언트는 `/api/diff`·`/api/tokens` 응답을 localStorage(`dx:result:<url>`)에 저장해 새로고침 뒤에도 보여주고, 다시 비교 버튼·동기화 완료 때만 다시 요청한다. 설정 PUT이 성공하면 저장분을 지운다). 진행률: `lib/progress.ts`가 AsyncLocalStorage로 비교 안의 `mapLimit` 항목 완료를 세고(중첩 단계는 바깥 항목 몫을 나눔), `/api/status`의 `compares["종류|매핑|방향"]`(0~99%)로 내보낸다. 도구 응답은 차이 2000건까지(`truncated`), 동일 3000건 초과 시 생략(`sameOmitted`). 클라이언트 비교 자리는 구역별(GitLab 2, Jenkins 1, Nexus 1). 도구 전체 동기화는 키 없이 `full: true`로 보내 서버가 다시 비교해 고른다.
- 정확성
  - Jenkins: 쓰기 직전 원본·대상 config를 다시 읽어 비교 때(`planned`)와 다르면 쓰지 않는다(상태도 확인: missing인데 생김, different인데 사라짐). 쓴 직후 대상을 다시 읽어 `after`로 기준선.
  - Nexus: 쓰기 직전 대상을 다시 확인한다. 비교 때 없던 파일이 생겼거나 있던 파일이 사라졌으면(HEAD), "다름" 파일의 대상 체크섬이 비교 때와 다르면(검색 API) 쓰지 않는다. 색인에 없어 확인할 수 없으면 비교 결과대로 쓴다. 내려받는 스트림에서 SHA-1·MD5를 계산해 `after`(양쪽=쓴 내용)로 기준선, 목록 재조회 없음. `maven-metadata.xml`은 내려받아 쓰기 직전 대상이 비교 때와 같은지, 쓴 직후 대상 값을 다시 읽는다. 기준선 값은 체크섬 원문(다시 해시하지 않음).
  - 기준선 `at`(관측 시작 시각): 더 늦게 시작한 관측이 남긴 기준선은 옛 관측이 덮지 않는다. 동일이면 매번 지금 값으로 갱신한다. 값 비교는 키 순서와 무관.
  - 기준선 파일: 1초 모아 비동기로 임시 파일→rename. 실패하면 다시 예약, 종료 신호(`beforeExit`·`SIGINT`·`SIGTERM`) 때 남은 것을 동기로 쓴다. 깨진 파일은 `.broken-<시각>`으로 옮기고 빈 기준선으로 시작한다(기준선 없는 다름은 충돌로 남아 안전).
- 재사용: 그룹·프로젝트 목록은 한 매핑의 자동 회차 동안과 비교→검증 사이에 공유하고, groups·repos를 쓴 뒤에는 다시 읽는다. 사용자 SSH 키 조회 결과는 10분 재사용하고, 이 도구가 키를 넣으면 그 사용자 캐시만 지운다.
  - 목록 조회: `/groups/<경로>`·`/groups/<경로>/descendant_groups`·`/groups/<경로>/projects`를 함께 읽는다(셋 다 404면 그룹 없음).
  - 불변 결과 캐시(프로세스 메모리, 각 5000건, 키에 서버 URL·토큰 지문). 재시작 전후 비교 결과가 같아야 하므로 외부 변경으로 값이 바뀔 수 있는 것은 넣지 않는다. 시간 만료(TTL) 캐시는 두지 않는다.
    - 댓글 본문(`lib/kinds/shared.ts`): 키 (서버, 이슈·MR 경로, `updated_at`, `user_notes_count`). GitLab 17.1·19.5 `app/models/note.rb`의 `after_save :touch_noteable`이 작성·수정 때 이슈·MR `updated_at`을 바꾸고, 삭제는 댓글 수를 바꾼다. 이슈·MR은 `ThrottledTouch`라 직전 갱신 1분 안의 touch를 건너뛰므로, 목록 읽기 시작 시각보다 `updated_at`이 10분(서버 시계 차이 여유 포함) 넘게 지난 항목만 넣는다. `appendNotes`가 쓰면 그 이슈·MR 캐시를 지운다.
    - merge-base(`lib/kinds/repos.ts`): 결과가 상대 커밋(그 저장소 현재 ref의 조상)일 때만 넣는다. 제3 공통 조상·없음(404, 400 `Could not find ref`)·오류는 넣지 않는다(상대 커밋이 gc되면 바뀔 수 있음). 원본 쪽 결과가 대상 커밋이면 빨리감기로 정해져 대상 쪽은 부르지 않는다.
    - 커밋 정보(충돌 팝업): 그 저장소 현재 브랜치가 가리키는 SHA로 읽은 것만 넣는다. 태그 이름·존재 확인용 조회는 넣지 않는다.
- 화면 갱신: 상태 조회 응답이 직전과 같으면 다시 그리지 않고, 비교 표는 바뀐 행만 다시 그린다.
- 대시보드 부하: Nexus 비교 결과 처리 루프는 2000건마다 이벤트 루프에 양보한다. 이력은 한 줄에 성공 200·실패 1000건까지(`omittedResults`), 읽기는 파일 끝 4MB.
- 한계: 세 구역은 한 Node 프로세스(이벤트 루프·힙)를 함께 쓴다. Nexus 수십만 건은 메모리 1GB 안팎과 큰 JSON 직렬화 시간이 남는다. Nexus는 실행마다 목록 전체를 다시 읽는다(3.18 페이지당 10건). 예외: Nexus 전체(키 없음)·자동 동기화가 끝나면 실행 시작 때 비교한 항목에 성공 항목을 동일로 바꾼 결과를 메모리에 2분 둔다(`lib/tools/index.ts` `keepAfterSync`). 그 사이 같은 도구의 다른 실행이 없고(완료 횟수 `done` 그대로) 도구·쌍 이름·방향과 연결 설정(주소·계정·토큰·저장소 목록)의 sha256 지문이 같을 때만 첫 `GET /api/diff` 한 번을 이것으로 답하고 버린다. 쓰기 직전 재확인·기준선은 바뀌지 않는다. 진짜 격리가 필요하면 Nexus를 별도 프로세스로 떼는 것이 다음 단계다.

