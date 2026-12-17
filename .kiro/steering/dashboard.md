---
inclusion: fileMatch
fileMatchPattern: ["dashboard/**", "specs/**"]
---
# GitLab 싱크 대시보드 (`dashboard/`, Next.js)

- 목적: Direct Transfer 뒤 source → target 증분 동기화, target → source 롤백 동기화
- 명령(`dashboard/`에서): `npm run dev`(:3100), `npm run lint && npm run typecheck && npm test`. e2e(`npm run e2e`)는 로컬 GitLab 쌍 전용, 약 40분, 운영 GitLab에서 실행 금지
- Next.js 16.4는 학습 데이터와 API가 다름 → 라우트·설정 코드를 쓰기 전에 `node_modules/next/dist/docs/` 확인(`dashboard/AGENTS.md`)
- 구조: `app/api/*/route.ts` → `lib/api.ts` → `lib/kinds/index.ts` → 종류 모듈(`plan`/`apply`). 종류 목록·순서는 `lib/types.ts`의 `KINDS`·`SYNC_ORDER`가 단일 출처
- 방향 모델(`lib/context.ts`): 종류 모듈은 source/target이 아니라 origin/dest 기준으로 작성
- 바꾸면 안 되는 규칙
  - 대상에만 있는 항목(`extra`)은 건드리지 않음
  - `syncEnabled`가 꺼져 있으면 서버가 모든 쓰기를 거부(화면만이 아니라 서버에서 막음)
  - 강제 push는 `--force-with-lease=<ref>:<sha>`로만. 404·400 `Could not find ref`만 "커밋 없음"으로 판정, 401·403·429는 오류로 올림
  - 토큰은 URL이 아닌 `GIT_CONFIG_PARAMETERS` 환경변수 헤더로 넘김(git 2.30 호환)
- `dashboard/data/`(config·baseline·history)에는 관리자 토큰이 있음 → 읽기·출력·커밋 금지
- 동작 규칙을 바꾸면 `dashboard/README.md`, `specs/02-design.md`를 갱신하고 테스트 결과는 `specs/04-test-report.md`에 기록
