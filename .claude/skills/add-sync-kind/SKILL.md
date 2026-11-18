---
name: add-sync-kind
description: 대시보드에 동기화 종류(kind)를 추가하거나 기존 종류의 비교 필드·짝 맞춤 키·동기화 동작을 바꿀 때 사용. 여러 파일에 흩어진 등록 지점과 문서·테스트 갱신 누락을 막음.
---

# 동기화 종류 추가·변경 (`dashboard/`)

## 먼저 읽을 것
- `lib/context.ts`: `Ctx`, `Entry`, `KindModule`(plan/apply), origin/dest 방향
- 가장 비슷한 기존 모듈. 그룹·프로젝트 범위의 단순 CRUD는 `lib/kinds/scoped.ts`의 `scopedKind`를 재사용하고, 새 파일은 만들지 않음
- `specs/02-design.md` 4~5장(비교 모델, 종류별 규칙), 9장(충돌)

## 등록 지점 (빠짐없이)
1. `lib/types.ts`: `KINDS`, 표시 이름 맵, `SYNC_ORDER`. 의존 순서상 앞 단계 뒤에 둠(예: 멤버는 사용자·그룹 뒤)
2. `lib/kinds/index.ts`: `MODULES` 레지스트리
3. `lib/rate-limit.ts`: 새 엔드포인트에 공식 분당 제한이 있으면 추가함(docs.gitlab.com/rate_limits 확인)
4. 화면: `components/metadata-tabs.tsx` 등이 `KINDS`를 따라가는지 확인함. 하드코딩된 목록이 있으면 갱신함
5. `scripts/e2e.mjs`: `KINDS` 배열과 양방향 시나리오(생성→동기화→변경 감지→역방향)

## 구현 규칙
- origin/dest 기준으로 작성함. source/target을 직접 참조하지 않음 → 역방향에서도 같은 코드가 동작해야 함
- `extra` 항목은 쓰지 않음. `syncable=false`인 항목은 `note`에 사유를 적음(예: "대상에 브랜치 없음: 소스 싱크 먼저")
- 짝 맞춤 키는 인스턴스 간에 안정된 값만 씀(이메일·username·상대 경로·title). 숫자 ID는 금지
- 충돌 판정용 snap에 비교 필드만 넣음. 기준선에는 해시만 저장됨
- 대상에 없는 참조(담당자·마일스톤 등)는 필드를 빼고 보냄. 오류를 내지 않음

## 마무리
```bash
npm run lint && npm run typecheck && npm test
```
- 순수 비교 로직을 바꿨다면 `tests/diff-core.test.ts` 또는 `tests/conflict.test.ts`에 케이스를 추가함
- e2e는 약 40분 걸리고 로컬 GitLab 쌍이 필요함(`/local-gitlab`). 실행 여부는 사용자에게 확인함
- 문서 갱신: `specs/02-design.md` 5장 표, `dashboard/README.md`의 권장 동기화 순서, `specs/04-test-report.md`
