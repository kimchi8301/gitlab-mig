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
   └─ lib/history.ts     data/history.jsonl 추가·조회
        │ REST API v4 / Git over HTTP
   source GitLab (CE 17.1.2)      target GitLab (EE 19.5.4)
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
  "options": {"syncEnabled": false, "direction": "forward", "intervalMinutes": 0, "allowForcePush": false, "preserveAuthor": true, "autoKinds": ["repos", "..."], "autoScope": "mappings"}
}
```
- 환경변수 `DX_SOURCE_URL`, `DX_SOURCE_TOKEN`, `DX_TARGET_URL`, `DX_TARGET_TOKEN`이 있으면 파일 값보다 우선한다.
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
동기화 대상은 `missing`·`different` 중 `syncable=true`인 항목. `extra`는 건드리지 않는다(N4).

## 5. 종류별 규칙
| 종류 | 범위 | 짝 맞춤 키 | 비교 필드 | 동기화 |
|------|------|-----------|-----------|--------|
| repos | 그룹 내 프로젝트의 브랜치·태그 (`git ls-remote`로 조회) | 프로젝트 상대경로 + ref | 커밋 SHA (주석 태그는 태그 객체 SHA) | git fetch(origin) → push(dest). 프로젝트·하위그룹 없으면 생성 |
| groups | 루트 그룹과 하위그룹 | 상대 경로 | name, description, visibility | 생성/갱신 |
| users | 인스턴스(봇·내부·root 제외) | 이메일(없으면 username) | name, state, 외부 사용자(external), 인증 연동(identities: provider + extern_uid), SSH 키 | 생성(임의 비밀번호)·차단 상태·외부 사용자 표시·연동 추가/교체·키 추가. LDAP/AD 연동은 provider(`ldapmain` 등 서버 ID)와 DN 을 그대로 옮긴다. 그룹 SAML·SCIM 연동은 제외, 대상에만 있는 연동은 지우지 않는다. `ldap_blocked` 는 `blocked` 로 맞춘다 |
| members | 그룹·프로젝트 직접 멤버 | 범위 + username | access_level, expires_at | 추가/갱신 |
| labels | 그룹·프로젝트 라벨 | 범위 + name | color, description | 생성/갱신 |
| milestones | 그룹·프로젝트 | 범위 + title | description, start/due date, state | 생성/갱신 |
| issues | 프로젝트 | iid | title, description, state, labels, assignees, milestone, confidential, due_date, 댓글 | iid 지정 생성/갱신, 댓글 추가 |
| mrs | 프로젝트 | iid(브랜치 일치 시) → (source_branch, target_branch, title) | title, description, state, labels, assignees, reviewers, milestone, 댓글 | 생성/갱신, 댓글 추가 |
| variables | 그룹·프로젝트 CI/CD 변수 | 범위 + key + environment_scope | value(다름 여부만), type, protected, masked, raw, description | 있으면 PUT, 없으면 POST |

### repos 상태 판정
| 조건 | 상태 | 표시 |
|------|------|------|
| 대상에 프로젝트 없음 | missing | 프로젝트 없음 |
| 대상에 ref 없음 | missing | ref 없음 |
| SHA 같음 | same | |
| 원본이 대상 SHA를 포함 | different | 빨리감기 가능 |
| 대상이 원본 SHA를 포함 | extra | 대상이 앞섬 |
| 서로 포함하지 않음 | different | 분기됨 — `allowForcePush` 필요 |
| 원본에 ref 없음 | extra | 대상에만 있음 |

### 댓글 규칙
시스템 노트는 뺀다. 대상의 댓글 본문 목록이 원본 목록의 앞부분과 일치하면 나머지를 뒤에 추가한다. 일치하지 않으면 "수동 확인"으로 표시하고 건드리지 않는다.

### 작성자 유지
`preserveAuthor=true`이고 원본 작성자와 같은 username이 대상에 있으면 `Sudo` 헤더로 그 사용자 명의로 만든다. 실패하면 토큰 사용자 명의로 다시 시도한다. 작성 시각은 `created_at`으로 넘기지만, 작성자가 관리자·프로젝트 소유자가 아니면 GitLab이 무시한다.

## 6. API
| 메서드·경로 | 설명 |
|-------------|------|
| GET/PUT/PATCH `/api/settings` | 설정 조회(마스킹), 연결·매핑 저장(PUT), 옵션 일부 변경(PATCH) |
| POST `/api/settings/test` | 양쪽 연결 테스트 |
| GET `/api/status` | 실행 상태: 지금 도는 동기화(종류·방향·그룹·수동/자동·시작 시각·단계 compare/write/verify·쓰는 건수), 대기 건수, 종류별 완료 횟수(`done`, 화면이 이 값의 변화를 보고 다시 비교), 다음 자동 실행 시각, 최근 자동 실행 결과. 서버 메모리 값이라 재시작하면 비워진다 |
| GET `/api/diff?kind=&mapping=&direction=` | 종류 하나 비교. `mapping`은 매핑 번호 또는 `all`(11장) |
| POST `/api/sync` `{kind, mapping, direction, keys?}` | 동기화 실행. keys 없으면 동기화 가능한 전체. `mapping: "all"`이면 keys는 `<최상위 그룹>\|<항목 키>` 형식 |
| GET `/api/history` | 최근 이력 200건 |

## 7. 화면
| 경로 | 내용 |
|------|------|
| `/` | 연결 상태 카드, 종류별 차이 요약, 전체 비교 |
| `/repos` | 소스 싱크(브랜치·태그) |
| `/metadata` | 탭: 하위그룹·사용자·멤버·라벨·마일스톤·이슈·MR·변수 |
| `/history` | 동기화 이력 |
| `/settings` | 연결·그룹 매핑·옵션, 연결 테스트 |
상단 바에 그룹 매핑 선택과 방향 전환(비교 기준)을 둔다. 역방향은 주황색으로 강조하고, 스위치가 켜져 있으면 헤더 아래에 상태 줄(대기 중·실행 중·다음 자동 실행·최근 자동 실행 결과)을 3초마다 갱신해 보여준다. 그 옆에 동기화 켬/끔 스위치와 실행 주기 입력(분, 0은 수동)을 둔다. 방향·켬/끔·주기는 바꾸는 즉시 서버 설정에 저장한다.

## 8. 안전장치
- `syncEnabled`가 켜져 있을 때만 서버가 동기화를 실행한다(화면 우회 방지). 기본값은 꺼짐이며 이때는 비교만 한다. 수동 실행의 방향은 요청이 지정한다.
- 자동 동기화: 서버 기동 때(`instrumentation.ts`) 스케줄러(`lib/scheduler.ts`)를 시작한다. 30초마다 설정을 읽어, 켜져 있고 주기가 지났으면 모든 그룹 매핑을 권장 순서로 동기화한다.
  - 방향은 source → target 고정이다. 화면의 방향 버튼을 눌렀다는 이유로 source 에 쓰지 않는다.
  - 강제 push와 충돌 항목은 실행하지 않는다.
  - 켜거나 주기를 바꾼 시점부터 한 주기를 센다(켜자마자 전체 동기화가 돌지 않는다).
  - 범위(`autoScope`): `mappings`(기본)는 설정한 그룹 매핑, `all`은 source 최상위 그룹 전체를 같은 경로로 돈다(사용자는 첫 그룹에서 한 번만). 최상위 그룹 조회가 실패하면 그 회차를 실패 1건으로 이력에 남긴다.
  - 한 종류가 통째로 실패하면 그 매핑의 나머지 종류는 건너뛴다. 바뀐 항목이 있거나 실패한 실행만 이력에 `trigger: "auto"`로 남긴다.
- 수동·자동 실행은 프로세스 안에서 한 번에 하나만 돈다(`lib/kinds/index.ts`의 직렬화). 같은 항목을 두 번 쓰거나 git 캐시를 동시에 건드리지 않는다.
- 강제 push는 `allowForcePush`가 켜져 있어야 하고, 비교할 때 본 커밋이 대상에 그대로 있을 때만 통과한다(`--force-with-lease=<ref>:<sha>`).
- 브랜치 관계 판정에서 "커밋 없음"으로 읽는 응답은 404와 400 `Could not find ref` 뿐이다. 401·403·429 등은 오류로 올려, 분기로 오판해 강제 push 대상이 되지 않게 한다.
- 대상에 없는 담당자·마일스톤은 지우지 않고 그 필드를 보내지 않는다.
- 동기화 실행 전 확인 대화상자에 방향·쓰기 대상·건수를 보여준다.
- git 인증은 URL이 아닌 `GIT_CONFIG_*` 환경변수 헤더로 넘겨 프로세스 목록·로그에 토큰이 남지 않게 한다.

## 9. 충돌 감지 (`lib/conflict.ts`, `lib/baseline.ts`)
원본 값으로 덮어쓰면 대상 쪽 수정이 사라지는 항목을 찾는다.

- 기준선: 항목을 맞춘 직후(쓴 뒤 양쪽을 다시 읽는다) 또는 처음 "동일"로 확인됐을 때, 비교 필드별 해시를 source·target 각각 `data/baseline.json`에 남긴다. 값 원문은 저장하지 않는다.
- 판정: 지금 다른 필드 중 대상 값이 대상 쪽 기준선과 달라진 것이 있으면 충돌이다. 원본 쪽도 기준선과 다르면 "양쪽에서 수정됨", 아니면 "대상에서 수정됨".
- 기준선이 없는 이슈·MR: 작성 시각이 2초 넘게 다르고 제목도 다르면 "서로 다른 항목"(양쪽에서 따로 만들어 같은 번호를 받은 경우), 대상의 수정 시각이 더 최근이면 "대상이 더 최근에 수정됨".
- 충돌 항목은 `DiffItem.conflict`에 사유가 담기고, 전체·자동 동기화에서 빠진다. 요청의 `keys`로 직접 고르면 덮어쓴다.
- 한계: 기준선도 수정 시각도 없는 종류(라벨·변수·멤버·그룹·사용자)는 첫 비교 전에는 판정할 수 없다. MR 번호가 양쪽에서 다르면 방향마다 키가 달라 기준선을 공유하지 못한다.

## 10. 접근 제한과 요청 속도
- `lib/api.ts`의 공통 처리에서 요청을 거른다: `Host`가 `127.0.0.1`·`localhost`·`[::1]`(또는 `DX_ALLOWED_HOSTS`)가 아니면 403, `Origin`이 다르거나 `Sec-Fetch-Site`가 같은 출처가 아니면 403, 본문이 JSON이 아니면 403.
- 설정 저장(`PUT /api/settings`)은 연결·매핑만 다룬다. URL이 바뀌었는데 토큰이 비어 있으면 거부한다. 환경변수로 준 값은 파일에 옮겨 적지 않는다.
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
- 인스턴스 종류(`INSTANCE_KINDS` = users)는 매핑과 무관해 `ALL_MAPPING`(`*`/`*`)으로 한 번만 돈다. 기준선 키도 `users|*|*|…`로 그룹별 모드와 따로다.
- 항목 변환(`scopeItem`): `key` → `<루트>|<key>`(그룹 경로에 `|`가 없어 첫 `|`로 나눈다), `scope`·`scopeRel` → 루트 포함 경로(범위 없는 그룹 종류는 루트). 응답의 `origin.root`·`dest.root`는 빈 문자열이고 `all: true`, `groups`(비교한 최상위 그룹)를 더한다. 화면의 `scopeUrl`은 빈 root를 건너뛰고 경로를 잇는다.
- 동기화: keys가 있으면 접두사로 매핑별로 나누고(`splitKeys`, 접두사 없는 키는 400), 없으면 원본 최상위 그룹 전체를 돈다. 매핑마다 기존 `execute`를 불러 직렬화·`syncEnabled`·충돌 제외·기준선 기록을 그대로 따른다. 시작 전에 스위치를 확인해 꺼져 있으면 400, 도중에 꺼지면 남은 그룹을 멈춘다. 그룹 하나가 실패하면 결과에 "실행 실패" 1건을 넣고 다음 그룹으로 간다.
- 이력은 매핑별로 남긴다(쓸 항목이 없던 그룹은 남기지 않는다). 응답은 합친 `HistoryEntry` 모양(`mapping: ALL_MAPPING`, 결과 키·제목에 그룹 경로)이며 이력 파일에는 따로 쓰지 않는다.
- 상태: `running.group`에 `전체 i/n · <그룹>`(사용자는 `전체 그룹`)을 넣는다.
- 화면: 선택 상자 맨 위에 "전체 그룹(최상위 자동)"(값 `all`, 브라우저 저장값 `dx.mapping`). 매핑이 0개면 기본값이 된다.
- 범위 밖: 사용자 개인 네임스페이스 프로젝트. 대상에만 있는 최상위 그룹은 groups 종류 외에는 표시하지 않는다.
