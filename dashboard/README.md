# GitLab DX Sync 대시보드

source GitLab(이관 원본)과 target GitLab(이관 대상) 사이의 차이를 그룹 단위로 비교하고 맞추는 대시보드입니다.
direct transfer 이후의 증분 동기화(source → target)와 롤백용 역방향 동기화(target → source)를 지원합니다.

요구사항·설계·테스트 결과는 [`../specs`](../specs) 에 있습니다.

## 실행

```bash
npm install
npm run dev      # http://127.0.0.1:3100
```

필요한 것: Node.js 24, git (서버가 `git ls-remote` / `fetch` / `push`를 실행합니다).

처음 실행하면 **설정** 화면에서 다음을 입력합니다.

| 항목 | 설명 |
|------|------|
| source / target URL | 대시보드 서버에서 접근할 수 있는 주소 |
| 액세스 토큰 | 관리자 계정의 개인 액세스 토큰. 범위는 `api` + `sudo` 권장 |
| 그룹 매핑 | 비교할 그룹의 전체 경로 쌍 (예: `dx-demo` ↔ `dx-demo`) |
| 동기화 옵션 | 작성자 유지, 강제 push 허용 |

토큰은 `data/config.json`(git 제외)에만 저장합니다. 환경변수로 줄 수도 있으며 파일 값보다 우선합니다.

```
DX_SOURCE_URL  DX_SOURCE_TOKEN  DX_TARGET_URL  DX_TARGET_TOKEN
```

관리자 토큰을 다루므로 서버는 `127.0.0.1`에만 바인딩합니다. 외부에 열려면 앞단에 인증을 두세요.

## 권장 동기화 순서

사용자 → 그룹 → 소스 → 멤버 → 라벨 → 마일스톤 → 이슈 → MR → CI/CD 변수.
앞 단계가 안 된 항목은 화면 비고란에 사유가 표시됩니다(예: "대상에 브랜치 없음: 소스 싱크 먼저").

## 동기화 켬/끔과 주기

상단 바에서 바로 바꾸며, 바꾸는 즉시 저장됩니다.

- **동기화 스위치**: 기본은 꺼짐(비교만). 꺼져 있으면 서버가 어느 방향의 쓰기도 거부합니다.
- **주기(분)**: 0이면 버튼을 누를 때만 실행합니다. 1 이상이면 스위치가 켜져 있는 동안 상단에서 고른 방향으로 모든 그룹 매핑을 권장 순서대로 자동 동기화합니다. 서버가 30초마다 확인하므로 실제 간격은 최대 30초 늦을 수 있습니다.
- 자동 실행은 바뀐 항목이 있거나 실패했을 때만 **이력**에 "자동"으로 남습니다.

## 테스트

```bash
npm test         # 단위 테스트 (비교 로직, git 출력 해석)
npm run e2e      # 통합 테스트: 실행 중인 대시보드 + 실제 source/target 으로 양방향 검증
```

`npm run e2e`는 첫 번째 그룹 매핑 안에 테스트용 그룹·프로젝트·사용자를 만듭니다. 운영 인스턴스에서 실행하지 마세요.

## 구조

```
app/            화면과 API route handler
components/     화면 컴포넌트 (ui/ 는 shadcn/ui)
lib/            설정, GitLab REST 클라이언트, 비교 코어, git 실행
lib/kinds/      종류별 비교·동기화 (repos, groups, users, members, labels, milestones, issues, mrs, variables)
scripts/e2e.mjs 통합 테스트
data/           설정·이력·git 캐시 (git 제외)
```
