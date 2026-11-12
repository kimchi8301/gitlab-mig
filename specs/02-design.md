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
  "options": {"syncEnabled": false, "direction": "forward", "intervalMinutes": 0, "allowForcePush": false, "preserveAuthor": true}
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
| users | 인스턴스(봇·내부·root 제외) | 이메일(없으면 username) | name, state, SSH 키 | 생성(임의 비밀번호)·차단 상태·키 추가 |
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
| GET/PUT `/api/settings` | 설정 조회(마스킹)·저장 |
| POST `/api/settings/test` | 양쪽 연결 테스트 |
| GET `/api/diff?kind=&mapping=&direction=` | 종류 하나 비교 |
| POST `/api/sync` `{kind, mapping, direction, keys?}` | 동기화 실행. keys 없으면 동기화 가능한 전체 |
| GET `/api/history` | 최근 이력 200건 |

## 7. 화면
| 경로 | 내용 |
|------|------|
| `/` | 연결 상태 카드, 종류별 차이 요약, 전체 비교 |
| `/repos` | 소스 싱크(브랜치·태그) |
| `/metadata` | 탭: 하위그룹·사용자·멤버·라벨·마일스톤·이슈·MR·변수 |
| `/history` | 동기화 이력 |
| `/settings` | 연결·그룹 매핑·옵션, 연결 테스트 |
상단 바에 그룹 매핑 선택과 방향 전환(비교 기준)을 둔다. 역방향은 주황색으로 강조하고, 그 옆에 동기화 켬/끔 스위치와 실행 주기 입력(분, 0은 수동)을 둔다. 방향·켬/끔·주기는 바꾸는 즉시 서버 설정에 저장한다.

## 8. 안전장치
- `syncEnabled`가 켜져 있을 때만 서버가 동기화를 실행한다(화면 우회 방지). 기본값은 꺼짐이며 이때는 비교만 한다. 방향은 상단에서 고른 값을 따른다.
- 자동 동기화: 서버 기동 때(`instrumentation.ts`) 스케줄러(`lib/scheduler.ts`)를 시작한다. 30초마다 설정을 읽어, 켜져 있고 주기가 지났으면 모든 그룹 매핑을 권장 순서로 동기화한다. 실행이 겹치지 않게 하고, 바뀐 항목이 있거나 실패한 실행만 이력에 `trigger: "auto"`로 남긴다.
- 강제 push는 `allowForcePush`가 켜져 있어야 한다.
- 동기화 실행 전 확인 대화상자에 방향·쓰기 대상·건수를 보여준다.
- git 인증은 URL이 아닌 `GIT_CONFIG_*` 환경변수 헤더로 넘겨 프로세스 목록·로그에 토큰이 남지 않게 한다.
