# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 저장소 개요

GitLab·Jenkins·Nexus를 온프레미스에서 AWS로 이관하는 프로젝트의 git 저장소. 이관 작업에 쓰는 코드와 문서가 이 저장소 하나에 모여 있음.

- `dashboard/`: 싱크 대시보드(Next.js). GitLab 그룹(전체 최상위 그룹 포함)·Jenkins job·Nexus 파일의 source → target 증분 동기화와 target → source 롤백 동기화를 담당함. Jenkins·Nexus는 `lib/tools/`, 통합 테스트는 `scripts/tools-e2e/`
- `specs/`: 대시보드 명세. 01 요구사항(F·N·G 번호), 02 설계, 03 작업, 04 테스트 결과
- 루트 `*.sh`, `docker-compose.yml`, `source-rocky/`: 로컬 GitLab 쌍(source CE 17.1.2 on Rocky 9.5 :8081, target EE 19.5.4 :8082)과 검증 스크립트
- `docs/`: 이관 결정·작업가이드·ASIS 확인항목, `docs/migration-scripts/`(GitLab·Nexus 백업·복원·업그레이드 `*/backup-restore/`, Jenkins·Nexus 이관 셸 스크립트, 온프렘 정보 수집, 통합 테스트)
  - 상위 폴더 `C:\00.project\KTG`의 문서·`migration-scripts/`와 같은 내용의 사본임. 작업은 상위 폴더에서 하고 이 저장소로 복사해 커밋함 → `/sync-docs` 사용
  - 스크립트 규칙은 상위 폴더 `CLAUDE.md`와 `docs/migration-scripts/BRIEF-common.md`를 따름
- 커밋 메시지·문서·주석은 한국어. 문서는 개조식(~함, ~됨)

## 대시보드 명령 (`dashboard/`에서 실행)

```bash
npm run dev                              # http://127.0.0.1:3100 (Node.js 24, git 필요)
npm run lint && npm run typecheck && npm test
npx vitest run tests/diff-core.test.ts   # 단일 테스트 파일
npx vitest run -t "<테스트 이름>"         # 단일 테스트
npm run e2e                              # dev 서버와 로컬 GitLab 쌍이 떠 있어야 함. 약 40분 걸림
```

- e2e는 `data/config.json`의 첫 그룹 매핑에 테스트 데이터를 만들고, 설정을 바꿨다가 되돌림. 도는 동안 화면에서 설정을 바꾸면 안 됨. 운영 GitLab에서는 실행 금지. `timeout`을 걸고 백그라운드로 돌림
- Next.js 16.4는 학습 데이터와 API가 다름. 라우트·설정 코드를 쓰기 전에 `node_modules/next/dist/docs/`를 확인함(`AGENTS.md`)
- UI는 shadcn/ui(`components/ui/`)와 Tailwind 4를 씀. 경로 별칭은 `@/`

## 대시보드 구조

- 요청 흐름: `app/api/*/route.ts` → `lib/api.ts` 공통 처리(Host·Origin·JSON 검사) → `lib/kinds/index.ts` → 종류 모듈
- 방향 모델(`lib/context.ts`)
  - forward이면 origin=source, dest=target. reverse이면 반대
  - 종류 모듈은 source/target이 아니라 origin/dest 기준으로 작성함
  - 그룹 매핑의 하위 경로는 상대 경로로 짝지음
- 종류 모듈 계약: `KindModule<P> = { plan(ctx), apply(ctx, entries) }`
  - `lib/kinds/index.ts`가 실행을 직렬화하고, 기준선 기록·이력 남기기·상태 단계(compare→write→verify)를 맡음
  - 라벨·마일스톤·멤버·변수는 `scoped.ts`의 `scopedKind` 팩토리를 공유함
- 종류 목록·순서의 단일 출처: `lib/types.ts`의 `KINDS`·`SYNC_ORDER`. 종류를 추가·변경할 때는 `/add-sync-kind` 사용
- 충돌 판정(`lib/conflict.ts`, `lib/baseline.ts`): `data/baseline.json`의 필드 해시와 비교함. 충돌 항목은 전체·자동 동기화에서 빠지고, 사용자가 화면에서 `keys`로 직접 고른 수동 실행에서만 덮어씀
- 자동 동기화: `instrumentation.ts`가 `lib/scheduler.ts`를 띄움. 30초마다 확인하고, forward 방향만 실행하며, 충돌 항목과 강제 push는 건너뜀. `POST /api/sync`의 `auto: true`(그룹 매핑 번호 지정 GitLab 동기화만)도 같은 규칙을 따름(keys가 있어도 충돌 건너뜀)
- `lib/rate-limit.ts`: GitLab 공식 엔드포인트별 제한의 75%만 씀. 429를 받으면 `Retry-After`만큼 기다렸다가 최대 2회 다시 보냄
- git 동작(`lib/git.ts`)
  - 토큰은 URL이 아닌 `GIT_CONFIG_PARAMETERS` 환경변수 헤더로 넘김(git 2.30 호환). 원본 캐시 `data/repos/`는 프로젝트 push 후 지움
  - 강제 push·대상 ref 삭제(`:refs/...`)는 `--force-with-lease=<ref>:<비교 때 sha>`로만 함
  - 404, 그리고 400 `Could not find ref`만 "커밋 없음"으로 읽음. 401·403·429 같은 다른 오류를 분기로 잘못 판정하면 강제 push 대상이 되므로 오류로 올려야 함
  - fetch·push는 시간 제한 대신 `http.lowSpeedLimit/Time`(`DX_GIT_LOW_SPEED_SECS`)과 출력·진행 없음 N분 끊기(`DX_GIT_STALL_MINUTES`)로 무응답을 끊음
  - MR에만 있는 커밋(`archiveMrRefs`)은 대상 `refs/tags/mr-archive/<iid>/<role>`로 `ci.skip`을 붙여 올림. `refs/merge-requests/*`는 GitLab이 push를 거부함(hidden ref)
- `scripts/push-relay.mjs`: source 시스템 훅의 push 이벤트를 받아 `POST /api/sync`(repos, forward, `auto: true`)를 호출하는 중계 서버
- `data/`(config·baseline·history·git 캐시)는 git에서 제외함. 관리자 토큰이 들어 있으므로 출력·커밋 금지

## 바꾸면 안 되는 동작 규칙

- `extra`(대상에만 있는 항목)는 건드리지 않음. 예외는 저장소 ref뿐임: 강제 push 허용(`allowForcePush`)이 켜져 있고 사람이 수동 실행에서 직접 고른 경우에만 대상 전용 브랜치·태그 삭제와 "대상이 앞섬" 브랜치 되감기를 함(대상 기본 브랜치는 삭제 불가). 대상에 없는 담당자·마일스톤은 그 필드를 빼고 보냄
- `syncEnabled`가 꺼져 있으면 서버가 모든 쓰기를 거부함. 화면에서만 막지 말고 서버에서 막음
- 동작 규칙을 바꾸면 `dashboard/README.md`, `specs/02-design.md`도 같이 갱신함. 테스트 결과는 `specs/04-test-report.md`에 기록함

## 로컬 GitLab 쌍

기동·시드·Direct Transfer 절차는 `/local-gitlab`을 따름. 핵심만 적음.
- 루트 비밀번호는 `.env`의 `GL_ROOT_PASSWORD`에 있음(`.env.example` 참고)
- PAT는 `lib.sh`의 `mkpat`이 `gitlab-rails runner`로 발급해 `.src_token`·`.tgt_token`에 저장함. 둘 다 git에서 제외됨
- Git Bash에서 실행하려면 `MSYS_NO_PATHCONV=1`이 필요함(`lib.sh`에서 설정함)
