# 04. 테스트 결과 (2026-11-12)

## 환경
| 구분 | 내용 |
|------|------|
| source | docker `gitlab-source` — GitLab CE 17.1.2 (Rocky 9.5), http://localhost:8081 |
| target | docker `gitlab-target` — GitLab EE 19.5.4, http://localhost:8082 |
| 대시보드 | Next.js 16.4.6, React 19.3, Tailwind CSS 4.3, shadcn/ui(radix), Node.js 24.20 |
| 토큰 | 양쪽 root 개인 액세스 토큰, 범위 `api` + `sudo` |
| 그룹 매핑 | `dx-demo` ↔ `dx-demo` (direct transfer 로 이관된 상태에서 시작) |

## 결과 요약
| 검사 | 명령 | 결과 |
|------|------|------|
| 타입 검사 | `npm run typecheck` | 오류 0 |
| 린트 | `npm run lint` | 오류 0 |
| 단위 테스트 | `npm test` | 42건 통과 (비교 로직, git 출력 해석, 충돌 판정, 요청 속도 조절) |
| 프로덕션 빌드 | `npm run build` | 성공 |
| 통합 테스트 | `npm run e2e` | LDAP 연동 검증 6건을 더한 374건 중 365건 통과, 실패 9건 (2026-11-13). 실패 9건은 모두 직전 실행이 남긴 사용자 1명의 시험용 연동(github) 때문에 "사용자 차이 0" 확인이 걸린 것으로, 이번 실행에서 만든 항목의 검증은 모두 통과했다. 잔여 연동을 지운 뒤 양방향 사용자 비교가 차이 0 인 것을 확인했으며 전체 재실행은 하지 않았다. 직전 기준: 368건 통과, 실패 0 (2026-11-12, 약 40분 소요. 이 중 GitLab 을 직접 조회해 값을 확인한 검증은 약 120건) |
| 화면 확인 | Aside 브라우저 | 10개 항목 통과 (콘솔·스크린샷은 일부 화면만 확인) |

## 통합 테스트 시나리오 (`dashboard/scripts/e2e.mjs`)
매 실행마다 새 하위그룹·프로젝트·사용자를 만들어 검증한다.

| 단계 | 내용 | 대응 요구사항 |
|------|------|---------------|
| 0 | 설정 API: 토큰 원문 미노출, 빈 토큰 저장 시 기존 값 유지, 잘못된 URL 거부, 연결 테스트. URL만 바꾸고 토큰을 비우면 거부, 허용하지 않은 Host·다른 출처·text/plain 본문은 403, 옵션 값 형식 검사 | F1, F2, N2, N7 |
| 1 | 기준선: 양방향 동기화 후 9종 차이 0 | F5, F7 |
| 2~3 | source 에 사용자(SSH 키)·하위그룹·프로젝트·브랜치·태그·라벨·마일스톤·이슈(댓글)·MR·변수 생성 → 누락 감지, 대상에 그룹·프로젝트가 없는 항목은 동기화 불가로 표시 | F4, F6 |
| 4 | 선택한 1건만 동기화 | F9 |
| 5 | 전체 동기화 → 재비교 차이 0. 프로젝트 속성, 커밋 SHA, 주석 태그, 이슈 iid·작성자·담당자·마일스톤·라벨, 댓글 순서·작성자, MR, 변수 값, 멤버 확인 | F5, F7 |
| 6 | 재실행 시 할 일 0건 | N5 |
| 7 | 증분: 커밋 추가(빨리감기), 새 브랜치·태그, 이슈 수정·닫기·댓글 추가, MR 수정, 변수 값·멤버 권한·라벨·마일스톤·그룹 설명 변경 → 필드 단위 감지 → 동기화 → 차이 0, 댓글 중복 없음 | G1 |
| 7b | 증분 실측: 대시보드의 재비교가 아니라 target 을 직접 조회해 이슈 제목·상태·라벨, MR 제목·본문, 변수 값, 멤버 권한, 라벨 색, 마일스톤 상태, 그룹 설명, 브랜치 커밋을 확인 | F5, F7 |
| 8 | source 에서 MR 병합 → 소스 싱크만으로 target MR 이 merged 로 바뀜 | 알려진 제약 |
| 9 | 역방향: target 에 커밋·브랜치·이슈·댓글·MR 닫기·변수·라벨·마일스톤·사용자 생성 → source 로 동기화 → 양방향 차이 0 | G2, F8 |
| 9b | 역방향 전수: target 에서 새로 만든 사용자(SSH 키)·하위그룹·프로젝트·브랜치·태그·멤버·라벨·마일스톤·이슈(댓글)·MR(댓글)·변수를 source 로 동기화하고 source 를 GitLab API 로 직접 조회해 값까지 확인. 재실행 시 할 일 0건(중복 없음). source 에서 수정 후 정방향으로 되돌리는 왕복까지 확인 | G2, F1~F7 |
| 9c | 충돌 감지: 같은 이슈를 양쪽에서 수정, target 에서만 수정, 라벨(수정 시각 없는 종류), 변수 값 양쪽 수정, 양쪽에서 따로 만들어 같은 번호를 받은 이슈. 전체 동기화가 건너뛰고 대상 값이 보존되는지, 직접 고르면 덮어쓰는지를 GitLab 직접 조회로 확인 | F12 |
| 9d | 실패 경로: 보호 브랜치 push 거부가 실패로 집계되고 이력에 남는지, 해제 후 재시도 성공. 잘못된 토큰이면 비교·동기화가 502, 연결 테스트가 실패로 표시 | F2, F10 |
| 9e | 라벨 105개: 페이지를 넘겨 모두 동기화되는지 target 에서 개수 확인 | F7 |
| 9f | 테스트가 만들지 않은 기존 프로젝트에 이슈·댓글 추가 → 같은 번호로 생성(번호가 겹치면 충돌로 남는지) | G1 |
| 9g | 경로가 다른 두 번째 매핑(source `…/m2src-*` ↔ target `…/m2tgt-*`): 그룹·프로젝트·라벨·이슈 정방향, 라벨 역방향을 직접 조회로 확인 | F3 |
| 10 | 분기된 브랜치: 강제 push 꺼짐이면 동기화 불가, 켜면 덮어씀. 서로 다른 커밋을 가리키는 태그도 lease 를 건 강제 push 로 맞춤 | 안전장치 |
| 10b | 자동 동기화(주기 1분): 두 매핑 모두 버튼 없이 반영, 켠 직후가 아니라 한 주기 뒤에 실행, 화면 방향이 역방향이어도 source → target 으로만 실행(source 에 쓰지 않음), 강제 push 허용이어도 분기된 브랜치를 덮어쓰지 않음, 끈 뒤에는 실행 없음 | F8 |
| 11 | 이번 실행의 이력에 양방향 기록, 변수 값(수정된 값 포함)·토큰 미포함, 매핑·옵션 원복 | F10, N3 |

## 테스트 중 발견해 고친 것
| 현상 | 원인 | 조치 |
|------|------|------|
| 방금 올린 커밋이 비교에 안 잡힘 | GitLab 19.5.4 의 브랜치 목록 REST API 가 응답을 약 30초 캐시 | 브랜치·태그 조회를 `git ls-remote` 로 교체, MR 의 브랜치 확인은 단건 조회로 변경 |
| 프로젝트 라벨 동기화가 409 로 실패 | 17.1.2 는 `include_ancestor_groups=false` 를 줘도 상위 그룹 라벨을 함께 반환 | `is_project_label` 로 한 번 더 거름 |
| vitest 설치 실패 | `@types/node` 20 과 peer 충돌 | 실행 환경에 맞춰 `@types/node` 24 로 올림 |

- 자동 동기화 스케줄러를 붙인 뒤 개발 서버가 `data/` 폴더를 소스처럼 감시해, 쓰기가 생길 때마다 페이지 전체가 새로고침됐다(약 0.7초 간격). `data/` 경로를 번들러 추적에서 제외(`turbopackIgnore`)해 해결. 브라우저에서 새로고침 0회 확인.

## 악역(devil's advocate) 검증에서 나와 고친 것
정확성·보안·자동 동기화·테스트 타당성 네 관점으로 결함을 찾게 한 뒤 고쳤다.

| 지적 | 조치 | 검증 |
|------|------|------|
| 방향 버튼이 곧 자동 실행 방향이라, 비교하려고 "롤백"을 누르면 다음 주기에 전체 역방향 쓰기가 실행됨 | 자동 실행을 source → target 으로 고정 | 10b |
| 강제 push 허용 + 자동 실행이 분기된 브랜치를 주기마다 덮어씀 | 자동 실행은 강제 push 를 하지 않음 | 10b |
| 켜자마자(최대 30초 안에) 전체 동기화가 실행됨 | 켜거나 주기를 바꾼 시점부터 한 주기를 셈 | 10b |
| 최신 여부 판정이 없어 양쪽에서 수정하면 한쪽 내용이 조용히 사라짐 | 기준선 기반 충돌 감지. 충돌은 전체·자동 동기화에서 제외 | 9c, 단위 테스트 |
| 양쪽에서 따로 만든 이슈가 같은 번호면 서로 덮어씀 | 작성 시각·제목으로 다른 항목임을 판정해 충돌 처리 | 9c |
| 브랜치 비교 중 401·403·429 를 "커밋 없음"으로 읽어 분기로 오판 | 404 와 400 `Could not find ref` 만 "없음"으로 처리(두 버전에서 실측) | 코드 확인 |
| 강제 push 가 비교 이후 대상에 올라온 커밋을 지울 수 있음 | `--force-with-lease=<ref>:<비교 때 본 커밋>` | 10 |
| 대상에 없는 담당자·마일스톤이 "해제"로 전송됨 | 그 필드를 보내지 않음 | 단위 테스트(비수렴 필드) |
| 수동 실행과 자동 실행이 동시에 돌아 댓글이 중복될 수 있음 | 프로세스 안에서 한 번에 하나만 실행 | 코드 확인 |
| 인증 없는 API 를 다른 웹페이지가 호출할 수 있음(DNS rebinding, 단순 POST) | Host·Origin·Sec-Fetch-Site·Content-Type 검사 | 0 |
| URL만 바꾸면 저장된 관리자 토큰이 그 서버로 전송됨 | URL 변경 시 토큰 재입력 요구, 환경변수 값은 파일에 옮겨 적지 않음 | 0 |
| 화면의 낡은 값으로 전체 설정을 저장해 다른 옵션이 되돌아감 | 옵션은 `PATCH`로 일부만 보내 서버에서 합침 | 0, 9g |
| 설정 파일이 깨지면 자동 실행 타이머 오류가 버려짐, 같은 실패가 종류 수만큼 이력에 쌓임 | 확인 단계 전체를 오류 처리, 매핑이 실패하면 나머지 종류는 건너뜀 | 코드 확인 |
| 통합 테스트 대부분이 대시보드 자신의 비교 결과만 믿음 | target·source 직접 조회 검증, 실패 경로, 두 번째 매핑, 기존 프로젝트, 105건, 이력 범위 한정 추가 | 7b, 9c~9g, 11 |

테스트 보강 중 추가로 발견해 고친 것:
- target(19.5.4)의 `GET /users/:id/keys` 가 429 를 돌려줌. 공식 문서의 기본 제한(분당 120회, 사용자별)을 확인하고, 엔드포인트별로 보내는 속도를 기본값의 75%로 맞췄다. 429 가 오면 `Retry-After` 만큼 기다려 다시 보낸다. 이후 실행에서 429 는 0건.
- 속도 조절 뒤 사용자 비교가 느려져(SSH 키를 사용자마다 조회) 화면을 여러 번 열면 15초 넘게 걸렸다. 조회 결과를 1분간 재사용하게 해 두 번째부터 0.5초로 줄였다(사용자 33명 기준, 첫 회 4.3초). 사용자가 많으면 첫 비교는 분당 90명 속도로 걸린다.
- 자동 동기화 검증이 일부러 만든 분기 브랜치를 남겨 다음 실행의 "차이 0" 검증이 실패했다. 검증 끝에 정리하도록 고쳤다.

## 화면 상태 전수 점검에서 나와 고친 것
"전체 동기화 버튼은 계속 도는데 실제로는 처리가 끝나 있었다"는 보고에서 출발해, 화면 상태와 서버 상태가 어긋나는 경우를 코드 검토(별도 에이전트)와 브라우저 확인으로 점검했다.

- 원인: 대상에 쓴 뒤 기준선을 남기려고 양쪽을 다시 읽는 동안에도 화면은 "동기화 중"으로만 보였다. 사용자 종류는 SSH 키 조회 속도 제한 때문에 이 구간이 길다. → 실행 단계(확인·쓰기·쓰기 완료 후 결과 확인)와 건수를 상태 줄과 진행 안내에 표시.
- 동기화가 끝난 직후 표가 다시 비교되는 동안 옛 건수로 버튼이 다시 눌렸다(누르면 0건). → 다시 비교 중에는 버튼을 잠그고 표를 흐리게 표시.
- 버튼 잠금이 그 화면의 상태에만 의존해, 새로고침·탭 전환·다른 탭·자동 실행 중에도 버튼이 눌려 요청이 쌓였다. → 서버 실행 상태로 잠그고 이유를 표시.
- 스위치를 끄면 상태 줄이 사라져 남은 실행을 알 수 없었고, 대기 중이던 요청은 꺼진 뒤에도 실행됐다. → 상태는 항상 읽고, 대기 요청은 실행 직전에 스위치를 다시 확인해 거부.
- 3초 폴링 사이에 끝난 실행·자동 실행 뒤에 표·개요·이력이 갱신되지 않았다. → 종류별 완료 횟수(`done`)의 변화로 다시 읽음.
- 실행 시점에 대상이 아니게 된 항목이 말없이 빠졌다. → 건너뜀 건수를 결과·토스트에 표시. 전체 동기화 확인창에 제외되는 충돌 건수 표시.
- 그룹·방향을 바꿔도 체크 선택과 "최근 실행"이 남았다. → 바꾸면 비움. "최근 실행"에 시각·방향·그룹 표시.
- 상태 조회 실패가 "대기 중"으로 보였고, 주기를 바꾼 뒤 최대 30초간 옛 예정 시각이 나왔다. → 실패를 따로 표시, 저장 시 예정 시각을 바로 갱신.
- 긴 요청이 끊기면 "Failed to fetch"만 나왔다. → 서버에서 계속 실행 중일 수 있음을 안내. 설정 조회 실패는 모든 화면 상단에 표시. 주기 저장 실패 시 입력값 복구.

남긴 것: 동기화 요청의 응답은 여전히 결과 확인(기준선 기록)이 끝난 뒤에 온다. 응답을 먼저 보내면 기준선이 남기 전에 대상이 수정됐을 때 충돌을 놓칠 수 있어서다.

검증: 수정 뒤 통합 테스트를 다시 돌려 368건 통과·실패 0. 실행 상태 API 로 단계·대기 건수·대기 중 스위치 끄기·건너뜀·예정 시각 유지를 확인했고, 브라우저에서 두 차례(선택·전체 동기화, 다른 탭 실행, 실행 중 새로고침·스위치 끄기, 방향 전환, 주기 변경) 확인했다. 버튼이 풀리는 시각과 서버 실행 종료 시각의 차이는 0.1초 이내, 상태 줄 지연은 1초 이내였다.
확인하지 못한 것: 다른 실행 때문에 활성 버튼이 비활성으로 바뀌는 순간(검증 시점에 동기화할 항목이 0건이었다. 이유 문구 표시는 확인).
참고: 개발 서버를 강제 종료한 뒤 다시 띄웠을 때 페이지가 계속 새로고침된 적이 있다. 서버를 완전히 내리고 `.next` 를 지운 뒤 다시 띄우자 사라졌다(원인 미확인).

## 악역 검증에서 나왔지만 고치지 않은 것
- 사용자 짝은 이메일로 맞추지만 담당자·멤버·작성자는 username 으로 찾는다. 양쪽에 username 은 같고 사람이 다른 계정이 있으면 그 사람에게 권한·작성자가 귀속된다. 이관 전에 username 충돌을 확인한다.
- 기존 프로젝트의 공개 범위·기본 브랜치·보관 상태·보호 브랜치 규칙은 비교 대상이 아니다(프로젝트를 새로 만들 때만 일부 반영).
- 댓글은 순서와 본문으로만 비교한다. 원본 댓글을 수정·삭제하거나 양쪽에서 각각 댓글을 달면 "댓글 내용 불일치"로 남고 수동 확인이 필요하다.
- 이슈의 가중치·잠금·시간 추적·첨부 파일은 동기화하지 않는다. 프로젝트·그룹 경로를 바꾸면 새 프로젝트로 인식한다.
- 토큰과 이력 파일은 평문이다. Windows 에서는 파일 권한(0600)이 적용되지 않으므로 `data/` 폴더의 접근 권한을 따로 제한한다.
- 테스트용 GitLab 컨테이너의 8081·8082 포트가 모든 인터페이스에 열려 있다(`docker-compose.yml`).
- 이력 파일은 자르지 않는다. 화면은 최근 200건만 보여준다.
- 기준선이 없고 수정 시각도 없는 종류(라벨·변수·멤버·그룹·사용자)는 첫 비교 전에는 충돌을 가려내지 못한다.
- 서버를 재시작하면 자동 실행은 한 주기를 다시 기다린다.

## 확인된 제약 (고치지 않음)
- 일반 사용자 명의(sudo)로 만든 이슈·댓글은 작성 시각이 동기화 시각으로 들어간다. 관리자 명의 댓글은 작성 시각이 유지되는 것을 확인했다.
- 화면 확인에서 콘솔 오류는 페이지 로드 이후 구간과 개발 오버레이 배지로만 확인했다. 개요·소스 싱크·이력 화면은 스크린샷 없이 DOM 텍스트로만 확인했다.
- 창 폭이 약 850px 이하이면 상단 바가 두 줄로 밀리고 표 오른쪽 열이 가로 스크롤 영역으로 넘어간다.

## 운영 전 확인할 것
- source 의 `dx-demo/backend/sample-app` 에 target 으로 향하는 push 미러가 걸려 있다. source 에 push 가 생기면 target 으로 자동 전파되므로, 컷오버 후 역방향 운영 전에 꺼야 한다.
- 테스트가 양쪽에 `team-*`, `carol-*`, `dave-*` 테스트 데이터를 남겼다. 지우려면 양쪽에서 해당 하위그룹과 사용자를 삭제한다.

## 전체 그룹 모드 (2026-11-27)
그룹별 부분 전환 → 일괄 전환으로 방식이 바뀌어, 원본 최상위 그룹 전체를 같은 경로끼리 비교·동기화하는 `mapping=all`을 추가하고 로컬 GitLab 쌍(source CE 17.1.2, target EE 19.5.4)으로 확인함.

- 정적 검사·단위 테스트: `npm run lint`·`npm run typecheck` 통과. `npm test` 5파일 52건 통과(새 `tests/all-groups.test.ts` 10건: 최상위 그룹 짝짓기, 키 접두사 붙이기·나누기, 범위·결과 제목 변환, 대상에만 있는 최상위 그룹 항목)
- 시험 데이터: source에 최상위 그룹 `dx-alltest`(라벨 1개)를 만들어 원본 최상위 그룹 3개(dx-alltest·dx-demo·mig-coexist)로 확인함. target에는 `mig-integ`가 대상에만 있음. 끝나고 양쪽에서 지움(target은 최상위 그룹 즉시 삭제가 API로 안 돼 `gitlab-rails runner`의 `Groups::DestroyService`로 지움)
- 비교(`GET /api/diff?mapping=all`, forward)

| 종류 | 결과 | 시간 |
|---|---|---|
| groups | 최상위 3개 합침. 동일 42·대상에 없음 1(dx-alltest)·다름 1(mig-coexist 설명)·대상에만 2(dx-demo 하위 1, `mig-integ` "원본에 없는 최상위 그룹") | 6초 |
| repos | 동일 182·다름 1(mig-coexist/app main, 충돌: 분기)·대상에만 1 | 10초 |
| labels | 동일 877·대상에 없음 1(dx-alltest, "대상에 그룹 없음"으로 동기화 불가)·대상에만 1 | 7초 |
| issues | 동일 75 | 8초 |
| users | 동일 47(인스턴스 전체 한 번) | 2초 |

- 그룹별 모드(`mapping=0`, dx-demo)와 비교: groups 동일 42·대상에만 1, labels 877·1, repos 181·1로 전체 모드의 dx-demo 몫과 같음
- 역방향(`direction=reverse`): target 최상위 그룹(dx-demo·mig-coexist·mig-integ)을 기준으로 삼고, `mig-integ`는 대상(source)에 없음, source에만 있는 `dx-alltest`는 대상에만으로 나옴
- 동기화(syncEnabled는 원래 켜져 있어 그대로 둠)
  - groups `["dx-alltest|group:"]` → target에 최상위 그룹 생성 성공 1, 결과 제목 `dx-alltest`
  - 그 뒤 labels 다시 비교 → dx-alltest 라벨이 동기화 가능으로 바뀜. `["dx-alltest|group:::alltest-label"]` → 생성 성공 1, 제목 `dx-alltest · alltest-label`. 재비교에서 동일
  - 이력에는 매핑(`dx-alltest`)별로 남음
  - 접두사 없는 키 → 400. 스위치를 끈 상태의 전체 그룹 동기화 → 400 "동기화가 꺼져 있습니다"(확인 뒤 다시 켬)
  - keys 없는 labels 전체 동기화(쓸 항목 0) 중 `/api/status`의 `running.group`이 `전체 1/3 · dx-alltest` → `2/3 · dx-demo` → `3/3 · mig-coexist`로 바뀜. 결과 total 0, 빈 그룹은 이력에 남기지 않음
  - `PATCH /api/settings {"autoScope":"x"}` → 400
- 화면(헤드리스 Chrome, CDP로 `dx.mapping=all` 지정)
  - 선택 상자: "전체 그룹(최상위 자동)" / "dx-demo"
  - 개요: "전체 그룹(원본 최상위 그룹 전체, …)" 설명과 9종 건수 표시, 오류 없음
  - 그룹 표: "source 최상위 그룹 3개 → target 같은 경로", 범위 열 링크 `http://localhost:8081/dx-alltest`·`http://localhost:8082/dx-alltest`
  - 소스 싱크: 범위 `mig-coexist/app` → `http://localhost:8081/mig-coexist/app`, 대상에만 `dx-demo/m2tgt-mwe4k0vj/m2app` → target 링크
- 확인하지 못한 것: 자동 동기화의 `autoScope=all` 실제 주기 실행(코드·검증 규칙만 확인), 최상위 그룹 21개 규모의 소요 시간, e2e(`npm run e2e`)는 돌리지 않음
- 참고: 첫 개발 서버에서 브라우저가 페이지를 연 뒤 "Compiled in 1ms → GET /"가 반복되며 약 1.5초마다 다시 로드됨(파일 변경 없음). 서버를 내리고 `.next`를 지운 뒤 다시 띄우자 재현되지 않음. 앞서 적은 현상과 같으며 원인은 확인하지 못함

## Jenkins·Nexus 증분 비교·동기화 (2026-12-02)
백업·복원 일괄 전환 뒤 변경분 싱크용으로 `kind=jenkins·nexus`를 추가하고 로컬 컨테이너 쌍으로 확인함. 대시보드는 `DX_DATA_DIR`을 임시 폴더로 돌려 실제 `data/`는 건드리지 않음.

- 환경: Jenkins 2.346.3(Tomcat, `mig-jenkins-src` 이미지) 2대(`mig-jenkins-dsrc`·`dtgt`, 같은 시드 = 복원 직후 상태), Nexus 3.18.1(`mig-nexus-dsrc`) ↔ 3.98.1(`mig-nexus-dtgt`, EULA 동의). 대상 Jenkins 2.580.2는 플러그인 준비가 필요해 같은 2.346.3으로 대신함
- 정적 검사·단위 테스트: lint·typecheck 통과, `npm test` 6파일 60건 통과(새 `tests/tools.test.ts` 8건: config.xml 정규화, 폴더 자격증명 제외·유지, 첫 차이 줄, job URL·Nexus 경로 인코딩, 메타데이터 판정)
- 연결 테스트(`POST /api/tools/test`): Jenkins 양쪽 2.346.3·admin, Nexus 3.18.1-01·3.98.1-01, nuget-hosted 업로드 미지원 경고
- Jenkins
  - 첫 비교에서 Tomcat이 `tree=jobs[name]`의 대괄호를 400으로 거부 → 인코딩해 해결
  - 원본 변경(설명 수정 1, 폴더 안 새 job 1, 자격증명 있는 새 폴더 + job 1) → 다름 1·대상에 없음 3. createItem 직후 한 줄 저장된 대상 설정과 들여쓰기 차이는 정규화로 무시됨
  - 전체 동기화 → 성공 4(설정 갱신 1, 폴더 생성 후 하위 job 생성). 대상 team-b에 원본 폴더 자격증명(`folder-secret`) 없음
  - 기준선 생성 후 대상만 수정(maven-app) → "대상에서 수정됨", 양쪽 수정(pipeline-hello) → "양쪽에서 수정됨", 원본만 수정(freestyle-hello) → 충돌 없음. 전체 동기화는 freestyle-hello 1건만 씀
  - 대상 team-b에 자격증명 추가 → 비교는 동일 유지. 원본 폴더 설명 변경 후 동기화 → 대상 자격증명(`tgt-own`) 유지, 원본 자격증명 미전송, 설명 반영
- Nexus(maven-releases·maven-snapshots)
  - 대상에 없음 5·다름 2(스냅샷 1, 대상에서 바꾼 릴리스 pom 1 = 3.98 `lastModified`로 "대상에서 수정됨")·대상에만 1
  - 전체 동기화 → 업로드 5·덮어씀 1(스냅샷 내용 `snap-v2-changed` 확인), 충돌 pom 제외
  - 충돌 pom 직접 선택 → 대상 409 "redeploy is not allowed" 실패와 쓰기 정책 안내
- 역방향 비교: Jenkins·Nexus 모두 target → source 기준으로 나옴. 없는 연결 번호 → 400
- 자동 동기화: `intervalMinutes 1`, `autoTools [jenkins, nexus]` → 1분 뒤 원본 새 파일 1건 업로드, 이력 `trigger: auto` 1건. Jenkins 충돌 2건은 건너뜀(이력 없음)
- 화면(Aside 브라우저, 접근성 트리·DOM): 메뉴 2개 추가, /jenkins·/nexus에서 그룹 선택 숨김·연결 선택·연결 테스트 결과·충돌 배지·범위 링크(Jenkins `…/job/team-a`, Nexus `#browse/browse:maven-releases`), 설정의 연결 카드·자동 동기화 도구, 이력의 새 종류 표시. 콘솔 오류 0
- 확인하지 못한 것: 대상 Jenkins 2.580.2·멀티브랜치 job, 파일 수만 건 규모의 Nexus 비교 시간, raw 저장소, e2e(`npm run e2e`)

## Jenkins·Nexus 전수 테스트와 반대 검증 (2026-12-02)
`scripts/tools-e2e`(Docker 4대 + 격리된 dev 서버) 전수 테스트와 관점별 반대 검증 4건(Jenkins 정확성·Nexus 정확성·보안·GitLab 회귀)을 병렬로 돌리고, 나온 결함을 고친 뒤 깨끗한 환경에서 다시 돌림.

- 환경: Jenkins 2.346.3(Tomcat) ↔ **2.580.2 LTS(Java 21, 플러그인 최신)**, 대상은 원본 `jobs/`를 옮겨 reload(복원과 같은 조건). Nexus 3.18.1 ↔ 3.98.1
- 1차 결과: PASS 19 · WARN 1 · FAIL 6. 고친 결함
  - 기준선 캐시가 모듈마다 따로 있어 스케줄러가 새 기준선을 모르고 충돌 항목을 덮어씀(GitLab도 해당) → `globalThis` 캐시
  - "동일"이 돼도 옛 기준선을 남겨 한쪽만 바뀐 것을 "양쪽에서 수정됨"으로 봄(GitLab도 해당) → 동일이면 갱신
  - 2.580 재직렬화(`&apos;`·기본 필드)로 동기화 뒤에도 "다름"이 남아 매 회차 다시 씀 → 표기 정규화 확대 + 기준선 쌍 규칙
  - 기준선 없는 "다름"이 충돌이 아니어서 대상 수정을 덮어씀 → 충돌로 표시, "현재 상태를 기준선으로"·"기준선 없음 N건 선택" 추가
  - 자격증명만 있던 폴더가 계속 "다름", 멀티브랜치 자격증명 저장소를 원본 것으로 덮어씀, `<properties>` 없는 설정에서 대상 자격증명 삭제 → 유형 무관 유지·위치 없으면 실패
  - 상위 유형이 다른 하위 job이 쓸 수 있음으로 표시, 한 항목 읽기 오류로 비교 전체 실패 → 항목 단위 처리
  - Nexus 역방향 비교가 원본에 없는 저장소 하나로 전체 502 → 저장소 안내 항목. raw 체크섬 파일 제외, 체크섬 없음 = same, 실패한 내용 파일의 메타데이터 업로드, form Content-Type 전달, EULA 미동의 미경고
  - 보안·운영: 역방향 전체 동기화(온프레미스 쓰기) 차단, 연결 번호와 이름 대조, `..` 경로 거부, 원격 URL 분기 제거, 오류 본문의 Basic 값 가림, 도구 토큰 끝자리 미노출, http 평문 경고, 비밀값 줄 화면 가림
  - 대상에서 지운 항목을 다시 만듦 → "대상에서 삭제됨" 충돌. 개요가 도구 실행마다 GitLab 전체를 다시 비교 → GitLab 종류만
- 2차(깨끗한 환경 재생성 후) 결과: **PASS 26 · WARN 1 · FAIL 0**(약 8분). 새 시나리오 7e: 복원 직후 "다름" 4건이 모두 기준선 없음 충돌 → 기준선 7건 기록 뒤 모두 동일, 연결 이름 불일치 400
  - WARN 7a(현실성 데이터): 복원 직후 시드 7건 중 4건 "다름". 2.580이 `blockBuildWhen*Building`·`configuredLocalRules`·`incrementalBuild`·`<actions/>`를 더함
  - 측정: assets 페이지 3.18=10건·3.98=100건, 3100건 비교 10.3초(응답 303B), 20MB 포함 raw 10건 동기화 1.1초
- 정적 검사·단위 테스트: lint·typecheck 통과, `npm test` 6파일 67건 통과
- 확인하지 못한 것: GitLab `npm run e2e`(기준선 캐시·동일 시 갱신 변경의 GitLab 쪽은 단위 테스트와 코드로만 확인), 조직 폴더, 실제 스캔으로 생긴 멀티브랜치 하위 job, 운영 규모(수십만 asset)의 잠금 시간

## 실행 구역·부하 제한 튜닝 (2026-12-03)
한 대시보드에서 GitLab·Jenkins(여러 쌍)·Nexus가 서로 기다리지 않고, 원격 운영 서버와 대시보드 VM에 부하를 몰지 않도록 바꿈(설계 13장). 리소스·시간·정확성 관점 반대 분석 3건 → 구현 → 반대 재검증 2건(동시성 정확성·튜닝 효과) → 수정 → Docker 전수 테스트 순으로 진행함.

- 반대 분석에서 확인한 주요 문제: 전역 잠금 하나라 Nexus 비교(3.18 페이지당 10건, 30만 건이면 측면당 약 16분)·검증 재목록 동안 GitLab·push-relay·모든 버튼이 멈춤, 비교 중 스위치 끄기가 무효, 원격 서버별 동시 요청 상한 없음(GitLab 이슈 댓글 조회 호스트당 최대 48~96건), 같은 비교 중복 실행, 기준선 동기 쓰기·비원자적 쓰기, 검증 단계의 TOCTOU, 이력 한 줄 수십 MB
- 정적 검사·단위 테스트: lint·typecheck 통과, `npm test` 7파일 78건 통과(새 `tests/lanes.test.ts` 11건: 구역 격리, 같은 키 차례·구역 한도, 자리 넘김 시 한도 초과 없음, 상태·대기 건수, ready 실패, 비교 단계 중 스위치 끄기, 시간 예산, single-flight, 호스트 문, 기준선 관측 순서, 이력 상한·잘린 줄)
- Docker(`scripts/tools-e2e`, Jenkins 2.346.3 ↔ 2.580.2, Nexus 3.18.1 ↔ 3.98.1, `DX_NEXUS_MAX_ITEMS=300`): **PASS 27 · WARN 1 · FAIL 0**
  - 18 구역 격리: Nexus 16MB×8 쓰기 2건(같은 대상)과 Jenkins 동기화를 동시에 시작 → Jenkins 1.6초에 끝남(Nexus 4.8·5.0초), 같은 Nexus 대상은 동시 1·대기 1, 상태에 두 구역이 동시에 보임
  - 22 실행당 상한·중단: 1차 300건(남음 360) → 2차 시작 1초 뒤 스위치 끔 → 쓴 0·중단 300(실패 0) → 이어서 2회 360건 → 차이 0, 쓴 건수 합계 일치
  - 17 자동 동기화: 쌍별 단위로 70초 안에 Jenkins·Nexus 자동 이력, 충돌 유지, 끈 뒤 미실행
  - 15 규모: 3100건 비교 12.8초(호스트 문 적용 후), 3.18 목록 311페이지 9.5초
  - 앞선 1차 실행(튜닝 직후)에서 18번 판정이 Jenkins(호스트 간격 적용)보다 짧은 Nexus 데이터로 잘못 설계돼 실패 → 데이터 크기를 늘려 판정 기준을 바로잡음
- 화면(Aside): 상태 줄에 GitLab·Jenkins·Nexus 구역별 표시와 연결별 최근 자동 실행, /jenkins·/nexus·개요·이력·설정 콘솔 오류 0
- 확인하지 못한 것: GitLab `npm run e2e`(호스트 문·구역 변경의 GitLab 쪽은 단위 테스트·코드로만 확인, 로컬 GitLab 쌍 미기동), 운영 규모(수십만 asset·job 수백 개 × 여러 쌍)의 실제 소요 시간과 메모리, 별도 프로세스 분리(남은 한계로 기록)

## GitLab 통합 테스트와 GitLab 요청 문 조정 (2026-12-04)
구역·부하 제한 변경 뒤 GitLab 쪽은 단위 테스트로만 확인했던 것을 로컬 GitLab 쌍(source CE 17.1.2 :8081, target EE 19.5.4 :8082)과 `npm run e2e`로 확인함.

- 1차(튜닝 직후, GitLab REST도 도구와 같은 문 6·20ms): **통과 376건, 실패 0건**, 52분. 직전 기록(2026-11-12) 약 40분보다 길어 GitLab 전용 문(8·0)으로 바꿔 다시 실행
- 2차(GitLab 문 8·0): **통과 376건, 실패 0건**, 57분. 빨라지지 않음
- 원인 분리(같은 데이터, 비교 18종 = 9종류 × 매핑 0·전체 그룹, 순서대로 실행한 합계): 문 사실상 끔(32·0) 128초, 8·0 153초, 6·20 120초. 종류별로도 차이가 측정 편차(같은 설정 반복 시 ±30%) 안 → GitLab 요청 문은 병목이 아님. e2e 시간 증가는 그동안 쌓인 시험 데이터와 로컬 GitLab 부하 차이로 추정(시점별 비교 자료 없음)
- 결정: GitLab REST 문은 도구와 분리하되 기본값은 원격 부하가 적은 6·20ms로 둠(`DX_GITLAB_HOST_CONCURRENCY`·`DX_GITLAB_HOST_MIN_GAP_MS`로 조절). 반론: 운영 데이터가 훨씬 크면 문이 병목이 될 수 있어 그때는 값을 올려 재측정 필요
- 정적 검사·단위 테스트: lint·typecheck 통과, `npm test` 78건 통과

## 전체 기능 재점검·성능 개선 (2026-12-18)
4개 영역(저장소·메타데이터·API/안전장치·Jenkins/Nexus)을 나눠 점검하고, 나온 결함을 고침. 동작 변경은 `dashboard/README.md`·설계 문서에 반영함.

- 결함 수정 19건: 비교 후 원본에서 지워진 ref·대소문자만 다른 ref(대소문자 무시 파일시스템) 건너뜀, 대상 기본 브랜치 맞춤, ref별 재push 실패 시 성공 결과 유지, `auto: true`(push-relay)의 충돌·강제 push 제외, 환경변수 토큰 사용 중 URL 변경 거부, GitLab 리다이렉트 미추종·askpass 호스트 제한, 설정 PUT으로 끌 때 작업 중지, 중단을 실패로 세지 않음, config.json 원자적 저장, 검증 재비교 실패 시 결과·이력 유지, MR 제목 변경 짝 맞춤, 내부 노트 유지, 대상에 없는 담당자·리뷰어·마일스톤만의 차이 제외, 이슈·MR 생성 뒤 단계 실패 처리, 삭제된 Jenkins 폴더 아래 새 job 충돌, maven-metadata.xml 미루기, Nexus 쓰기 직전 대상 재확인 등
- 성능 개선 7건: 쓸 항목이 있는 프로젝트만 크기 조회·LFS 통계 재사용, 검증·선택 동기화 범위 축소, 그룹·프로젝트 목록 공유, SSH 키 조회 10분 재사용, Jenkins 같은 깊이 3건 동시 쓰기, Nexus 선택 비교 검색 중복 제거·6개 동시, 상태 조회·비교 표 다시 그리기 줄임
- Nexus 비교 성능: 전체·자동 동기화 직후 비교는 실행 시작 때 목록에 쓴 결과를 반영해 답함(2분·1회, 그 사이 다른 Nexus 실행 없을 때). 수동 전체 동기화 1회의 전체 목록 읽기 3회 → 2회(30만 건·3.18 기준 측면당 약 16분 절감). 페이지 크기 확대는 보류: Sonatype 문서상 페이지 크기는 설정 불가(3.74+ 100건), 3.18 값·전체 목록용 다른 엔드포인트는 문서에 없음
- 기능 추가: 강제 push 허용 시 대상 전용 브랜치·태그 삭제와 "대상이 앞섬" 브랜치 되감기(충돌 항목, 수동 직접 선택만)
- 정적 검사·단위 테스트: tsc·lint 통과, `npm test` 22파일 165건 통과. 새 테스트 파일: `git-local-refs`, `git-case-collision`, `repos-apply`, `sync-safety`, `issues-mrs`, `tools-sync`, `verify-focus`
- 확인하지 못한 것: `npm run e2e`(로컬 GitLab 쌍)·`scripts/tools-e2e` 미실행 → 실서버 확인 필요. 특히 CE 17.1 MR 내부 노트(internal) 반영, Nexus 3.18 HEAD·검색 응답, 대상 보호 브랜치 삭제 거부 문구

## 다시 비교 성능 튜닝 (2026-12-18)
로컬 GitLab 쌍(source CE 17.1 :8081, target EE 19.5 :8082), 첫 그룹 매핑 `dx-demo` forward, 종류마다 `GET /api/diff` 2회 연속. 호출 수는 양쪽 `api_json.log` 줄 수(git ls-remote의 내부 감사 호출 포함). 데이터는 프로젝트 49개·하위 그룹 49개로 모든 종류가 동일 상태라 merge-base·충돌 경로는 실측에 나타나지 않음(단위 테스트로 확인).

| 종류 | 전 1회 | 전 2회 | 후 1회 | 후 2회 | 호출 수(전 → 후 2회) |
|---|---|---|---|---|---|
| users | 3.8초 | 1.0초 | 2.5초 | 0.8초 | 2 → 2 (SSH 키 10분 재사용, 기존) |
| groups | 3.0초 | 4.2초 | 3.0초 | 2.6초 | 6 → 6 |
| repos | 15.9초 | 14.8초 | 15.6초 | 14.8초 | 55 → 55 |
| members | 7.4초 | 7.9초 | 10.3초 | 7.8초 | 204 → 204 |
| labels | 10.6초 | 11.2초 | 11.4초 | 12.6초 | 222 → 222 |
| milestones | 7.0초 | 6.6초 | 6.8초 | 6.3초 | 204 → 204 |
| issues | 13.0초 | 9.5초 | 13.2초 | 6.8초 | 224 → 104 |
| mrs | 11.4초 | 10.1초 | 10.6초 | 6.8초 | 204 → 104 |
| variables | 6.8초 | 7.1초 | 8.8초 | 7.6초 | 204 → 204 |

- 변경
  - 이슈·MR 댓글 본문 캐시: 2회째 댓글 조회 120·100건 → 0건. issues 9.5 → 6.8초, mrs 10.1 → 6.8초
  - 그룹·프로젝트 목록을 경로로 세 개 함께 조회(루트 그룹 id 왕복 제거). 로컬 target 컨테이너는 동시 조회 때 개별 응답이 느려져 차이가 측정 편차 안
  - merge-base·커밋 정보 캐시, 빨리감기면 대상 쪽 merge-base 생략(충돌·빨리감기 ref가 있는 저장소에서만 효과)
- 변경 없는 종류(members·labels·milestones·variables·repos)의 차이는 측정 편차(target 컨테이너 응답 시간 변동). members 등은 범위 6개 동시로 GitLab 호스트 문(6) 한도에 이미 닿아 있고, repos는 git ls-remote(호스트당 2개, `DX_GIT_CONCURRENCY`)가 대부분
- 재시작 전후 동일성: 캐시가 찬 상태의 9종 비교 결과와 dev 서버 재시작 직후 결과(항목·요약)가 모두 같음
- 보류
  - 수동 비교 간 그룹·프로젝트 목록 TTL 공유(요청당 약 2~4초): GitLab에서 직접 만든·지운 그룹·프로젝트가 TTL 동안 안 보여 재시작 전후 결과가 달라질 수 있음
  - 프로젝트 목록 `simple=true`(로컬 실측 3~7배 빠름): 지연 삭제 표시(`marked_for_deletion_on`)와 17.1의 `visibility`가 빠져 삭제 예약 제외·프로젝트 생성에 필요한 값이 없음
  - Jenkins·Nexus 비교: 목록·config 읽기가 이미 6개 동시, Nexus 목록은 continuationToken 순차라 코드상 여지 없음
- 단위 테스트: `tests/diff-cache.test.ts` 9건(가짜 HTTP로 실제 GitLab 클라이언트 사용). 캐시 적중, `updated_at` 변경 시 재조회, 10분 안 갱신 미캐시, 댓글 쓰기 후 무효화(목록 값이 그대로인 최악의 경우), merge-base 없음·제3 조상·오류 미캐시, 모듈을 새로 읽은(재시작) 결과와 같음, 목록 병렬 조회·그룹 없음 오류. 무효화·조건을 지운 변형으로 실패함을 확인

## 전체 기능 재점검 2차 (2026-12-18)
4개 영역(저장소·메타데이터·API/안전장치·Jenkins/Nexus)을 다시 나눠 점검하고, 나온 결함을 고침. 동작 변경은 `dashboard/README.md`·설계 문서에 반영함.

- 결함 수정 16건. 가장 심각한 것: 전체 동기화가 화면의 항목을 keys로 보내 비교 뒤 새로 생긴 충돌 항목을 덮어쓰던 문제 → `full: true`로 충돌 제외
- 그 밖: 쓰기 범위별 마지막 동기화 시각·`basis`로 낡은 비교 판정, 대상 ref 삭제만 있는 프로젝트의 원본 받기·크기 조회 생략, 삭제만 남은 push의 LFS 생략, LFS ref별 재push의 삭제 refspec·lease, MR·사용자 기준선 키, 이슈·MR 생성 직후 기준선, maven-metadata.xml 미룸 범위, Jenkins 쓰지 못한 폴더 아래 항목 실패 처리, 도구 비교 재사용 지문, 도구 전체 동기화 확인창 건수·실행당 상한 안내 등
- 정적 검사·단위 테스트: tsc·lint 통과, `npm test` 26파일 205건 통과. 추가 테스트: `full-sync`, `stale-diff`(재작성), `baseline-keys`, `repos-apply` 4건, `tools-sync` 5건, `issues-mrs` 추가분
- 확인하지 못한 것: `npm run e2e`(로컬 GitLab 쌍)·`scripts/tools-e2e` 미실행 → 실서버 확인 필요

## 소스 싱크 302·대소문자 겹침 ref 수정 (2026-12-19)
- 증상 1: 원본 `GET /projects/<경로>` → 302 리다이렉트로 실패. LFS 원격 확인이 `%2F` 인코딩 경로로 조회하던 부분 → 숫자 id 조회로 바꿈(대상 기본 브랜치 조회·설정도 id)
- 증상 2: `hotfix` 브랜치가 대소문자만 다른 ref와 겹쳐 건너뜀 → git 2.45 이상이면 캐시를 reftable 형식으로 다시 만들어 모두 받음
- 확인: Windows(git 2.55, git-lfs 3.7.1)에서 reftable 캐시로 `hotfix`·`HOTFIX`·`Hotfix/x` fetch·push·`git lfs` 명령 동작 확인. `tests/git-case-collision.test.ts`가 대소문자 무시 캐시에서 두 ref를 모두 받는지 검사
- 정적 검사·단위 테스트: tsc·lint 통과, `npm test` 26파일 205건 통과. e2e 미실행 → 운영 서버 git 버전(2.45 이상인지) 확인 필요

## 전체 기능 재점검 3차 (2026-12-19)
4개 영역(저장소·메타데이터·API/화면·Jenkins/Nexus)을 다시 점검해 나온 결함 32건(사용자 보고 1건 포함: 실행 중 다른 메뉴로 옮긴 뒤 진행 표시 유실)을 고침. 바뀐 동작은 `dashboard/README.md`·설계 문서 "재점검 3차" 절에 정리함.

- 가장 심각한 것: 스위치를 꺼도 진행 중 프로젝트의 LFS·push 계속, Nexus 메타데이터만 고르거나 내용 파일 확인이 실패해도 메타데이터 업로드, 이슈 iid가 버려지면 매 회차 중복 생성, 차단된 사용자가 활성 계정으로 생성, 확인창의 삭제 미표시
- 정적 검사·단위 테스트: tsc·lint 통과, `npm test` 29파일 258건 통과. 새 테스트 `api-guards`·`git-stop`·`kinds-guards`, 기존 `repos-apply`·`issues-mrs`·`diff-core`·`tools-sync`·`tools-auth`·`stale-diff`·`sync-safety`·`git-case-collision` 보강
- 확인하지 못한 것: 로컬 GitLab 쌍이 내려가 있어 GitLab 동작에 기대는 수정(sudo 시 iid·created_at 무시, 만료 SSH 키 거부)은 방어적으로만 고침. 화면 변경(확인창 경고·최근 실행·재시작 안내)은 브라우저 미확인. e2e·tools-e2e 미실행

## 배포 키 동기화 추가 (2026-12-19)
- 새 종류 `deploy_keys`(`lib/kinds/deploy-keys.ts`). `scopedKind`에 `projectOnly`·`titleOf`·`ignore`를 더해 재사용함
- 단위 테스트 `tests/deploy-keys.test.ts` 11건(가짜 GitLab)
  - 지문: 공식 문서 예시 키의 `fingerprint_sha256`과 일치, 주석·공백 무시, 해석 불가 시 GitLab 지문 사용, 만료 판정, 선택 동기화 범위
  - 비교: 지문 짝 맞춤, 제목·can_push 차이 "다름", 만료 원본 키 제외, 대상 전용 "대상에만"(쓰기 불가), 그룹 범위 미조회, 대상 프로젝트 없음·대상 키 만료 시 동기화 불가
  - 쓰기: 신규 POST 본문, 기존 키 연결 응답이 다르면 PUT, POST 400 → `/keys?fingerprint` → enable → PUT, 사용자 SSH 키면 실패, 다름은 PUT만
- 전체: vitest 30파일 269건 통과, `tsc --noEmit`·`npm run lint` 통과
- e2e(`scripts/e2e.mjs`)에 배포 키 생성·변경 감지·증분·역방향 시나리오를 추가했으나 로컬 GitLab 쌍이 내려가 있어 실행하지 않음. 실제 17.1 CE·19.5 EE에서의 enable 경로(접근 불가 프로젝트의 키)는 미검증

## Nexus docker 저장소 동기화 추가 (2026-12-19)
- `lib/tools/nexus-docker.ts`: 레지스트리 v2 API로 태그 단위 비교·스트림 복사. 설정 `dockerRegistries`, 설정 화면 행 추가
- 단위 테스트 `tests/nexus-docker.test.ts` 14건(node http 가짜 레지스트리)
  - 비교: missing·same·different·extra, 목록 Link 페이지네이션(페이지 2건), 크기(config + 레이어), 기준선 없는 다름 충돌, 주소 미설정 안내, 비교 중 401은 저장소 안내 항목
  - OCI: Content-Type이 docker v2여도 본문 mediaType으로 판정해 쓸 수 없음, 선택해도 대상 쓰기 요청 없음
  - 복사: 대상에 있는 blob 건너뜀, 업로드 PUT이 Content-Length로 감(chunked 아님), 절대 Location 처리, 매니페스트 바이트·mediaType 일치, manifest list 하위 먼저, Bearer 토큰 받기(결과에 토큰 없음), 쓰는 도중 401 → 남은 항목 미요청, 쓰기 직전 대상 태그 생김 → 덮어쓰지 않음, 같은 호스트 리다이렉트 따라감·다른 호스트 거부, 405 → PATCH 방식, 전송 중 스위치 끄기 → 2건 중단
  - 설정: 계정 든 주소·http(s) 아님·저장소 이름 겹침 거부, 주소 추가·변경 시 비밀번호 재입력
- 전체: vitest 31파일 283건 통과, `tsc --noEmit`·`npm run lint` 통과
- 확인하지 못한 것: 로컬 Nexus docker 컨테이너가 떠 있지 않아 실제 3.18.1 → 3.98.1 복사 미실행(Bearer realm 응답 형식, HEAD의 digest 헤더, 3.18.1 manifest list 응답, 대용량 blob 전송 시간)

## Jenkins 플러그인·노드·뷰·컷오버 점검 추가 (2026-12-19)
- `lib/tools/jenkins-extra.ts`: 플러그인(업데이트 센터 설치 요청)·고정 에이전트 노드·최상위 뷰 비교·동기화와 컷오버 점검(실행 중 빌드·재시작 필요) 안내. `jenkins.ts`가 플러그인 → 노드 → job → 뷰 순서로 묶음
- Jenkins API 확인: 코어 소스(GitHub `jenkinsci/jenkins`)로 `installNecessaryPlugins`(302 응답, 업데이트 센터에 없으면 경고 로그만 남기고 건너뜀), 업데이트 센터 작업 내보내기 필드(`jobs[id,errorMessage,plugin,status[type]]`, `restartRequiredForCompletion`), `createView`(XML 200), 뷰·노드 `config.xml` POST(유형이 다르면 거부), `/computer/createItem` XML 생성(PR #11229, 2.346에는 없음), `doDoCreateItem`(302), `busyExecutors`, credentials 플러그인 `DomainWrapper.credentials[id]` 확인
- 추정(실서버 미확인): `doCreateItem` 폼 JSON 형식(python-jenkins와 같은 최소 JNLP 에이전트), DumbSlave의 config.xml 루트가 `<slave>`, 시스템 자격증명 경로 `/credentials/store/system/domain/_`, 옛 Jenkins가 XML 노드 생성 요청에 400 또는 무응답으로 답함, #11229가 들어간 첫 버전(2.580.2 포함 여부)
- 단위 테스트 `tests/jenkins-extra.test.ts` 11건(node http 가짜 Jenkins 2대, 실제 `ToolHttp` 사용)
  - 비교: 버전 낮음·없음만 동기화 가능, 대상이 높음·대상에만 있음·원본 비활성은 쓰지 않음, 낮음은 기준선 없음 충돌 아님, 기본 노드·All 뷰 제외, 클라우드 노드 생성 불가, 대상에 없는 노드 자격증명 ID 비고, 컷오버 점검 실행 중 빌드(Pipeline 포함), 재시작 대기 플러그인은 다시 요청하지 않음
  - 쓰기: 플러그인 → 노드 → job → 뷰 순서, 재시작 요청 없음·"대상 재시작 필요" 표시, 설치 실패 사유(`errorMessage`)·작업 없음(업데이트 센터에 없음) 실패, 옛 Jenkins 노드 생성 대체 경로, 비교 이후 대상 뷰 변경 시 쓰지 않음, 선택 동기화가 job 목록을 읽지 않음, 401 뒤 남은 노드·뷰 미요청, 동기화 스위치 꺼짐 거부, 버전 비교·루트 요소·자격증명 참조
- `scripts/tools-e2e/run.mjs`: Jenkins 시드 비교·동기화 시나리오(7a·7b·7d·7e)가 `job:` 항목만 보도록 좁힘(새 항목 유형이 섞여 깨지지 않게). tools-e2e는 미실행
- 전체: vitest 32파일 294건 통과, `tsc --noEmit`·`npm run lint` 통과
- 실서버 확인 필요: 대상(AWS)이 업데이트 센터에 나갈 수 없을 때 실제 작업 상태(작업이 생기지 않는지, Failure인지), 2.580.2의 `/computer/createItem` XML 지원 여부, 2.346 `doCreateItem` 폼 생성, 플러그인 설치 60초 대기와 실행 시간 예산(20분)의 균형

## Nexus npm·SNAPSHOT 메타데이터·설정 항목 동기화 추가 (2026-12-19)
- `lib/tools/nexus.ts`(npm `.tgz` 비교·components API 업로드·업로드 후 SHA-1 확인), `lib/tools/nexus-rebuild.ts`(SNAPSHOT 메타데이터 재빌드 태스크), `lib/tools/nexus-config.ts`(저장소 정의·privilege·역할·로컬 사용자·realm·익명 접근). 연결 설정에 신규 사용자 초기 비밀번호 추가
- Nexus REST 확인: help.sonatype.com Tasks API(`POST /v1/tasks`는 3.70 신규·Pro 절에 있음, `?type=` 필터, `/run` 204), Context7 `sonatype/nexus-public`(roles·privileges application·wildcard·script·realms active·anonymous·ApiUser 필드), terraform-provider-nexus 문서(repository-view·admin·content-selector privilege 필드). 3.98에서 `POST /v1/tasks`가 되는 것은 저장소의 backup-restore 스크립트 로컬 검증 기록 기준
- 추정(실서버 미확인): `/v1/repositorySettings` 응답 모양, 3.18.1 ExtDirect `coreui_Privilege` properties 키(format·repository·actions 쉼표 문자열·script는 name), `coreui_RealmSettings`·`coreui_AnonymousSettings` read 응답, 3.98 REST privilege actions 대문자 배열, 대문자 writePolicy 허용(04-config.sh 로컬 통과 기록)
- 단위 테스트 `tests/nexus-config.test.ts` 11건(node http 가짜 Nexus 3.18.1·3.98 2대, 실제 `ToolHttp` 사용)
  - 비교: 3.18.1 원본은 ExtDirect read로 읽음(원본 요청은 GET·ExtDirect read뿐), 기본 제공 privilege·역할·admin·LDAP 사용자 제외, 초기 비밀번호 없으면 신규 사용자 동기화 불가, realm은 원본에만 활성인 것만 차이, 대상 blob store 없음·같은 이름 다른 유형 쓸 수 없음, 역방향 쓰기 불가
  - 쓰기: 전체 동기화 순서(저장소 hosted→proxy→group → privilege → 역할 → 사용자), 다시 비교 시 동일, 결과에 초기 비밀번호·토큰 없음, realm 대상 목록 뒤에 추가(대상 것 유지)·익명 접근 갱신, 기존 사용자 PUT에 비밀번호 없음, 비교 이후 대상 역할 변경 시 쓰지 않음
  - npm: `.tgz`만 비교, components API 업로드·대상 내용 일치, 패키지 경로가 다르면 실패
  - SNAPSHOT: 메타데이터를 함께 옮기면 태스크 없음, 파일만이면 GAV 범위 태스크 생성·실행·삭제(`remaining` 0 유지), 태스크 생성 REST 405면 수동 안내 실패
- 기존 테스트: `tests/nexus-docker.test.ts`·`tests/tools-sync.test.ts`의 항목 목록 비교에서 설정 항목(가짜 서버라 읽기 실패 안내)을 빼도록 고침. `scripts/tools-e2e/run.mjs` 시나리오 13(설정 범위 제외·12에서 만든 저장소 허용)·14(npm 동기화)를 고침(tools-e2e 미실행)
- 전체: vitest 33파일 305건 통과, `tsc --noEmit`·`npm run lint` 통과
- 실서버 확인 필요: 위 추정 항목, 3.18.1 ExtDirect가 Basic 인증만으로 응답하는지(CSRF 토큰 요구 여부), 3.98 CE에서 태스크 생성·삭제 REST, 큰 npm tgz(메모리에 올림), 재빌드한 메타데이터가 다음 비교에서 "다름"으로 보이는 영향

## 낡은 비교 결과 표시·자동 다시 비교 (2026-12-19)
- 증상: 소스 싱크가 중간에 끊긴 뒤 화면은 차이 없음(완료)인데 대상에 커밋이 빠져 있었음. 저장된 결과는 성공 1건 이상 실행(lastWrite)에서만 낡음으로 판정해, 실패만 한 실행·원본 새 커밋 뒤에도 옛 "동일"이 남음
- 수정(화면만): 비교한 지 30분(`DIFF_MAX_AGE_MS`) 지난 결과는 표 위 경고·개요 "낡음 · N분 전 비교"·메타데이터 탭 "낡음" 표시. `/api/status` `recent`에서 비교 뒤 같은 종류·범위에 성공 0건으로 끝난 실행(실패·중단·오류·서버 재시작으로 끊김)이 있으면 낡음으로 봄. 두 경우 모두 화면(표·개요 행)을 열 때 한 번만 자동으로 다시 비교하고, 그 구역이 실행 중이면 끝난 뒤 비교
- 단위 테스트 `tests/stale-diff.test.ts` 추가분: 30분 경계·받은 시각 대체·음수 방지, 실패·중단·오류·재시작 끊김 실행 판정, 성공 있는 실행·실패 없는 실행·비교 전 실행·다른 종류·다른 매핑·이름만 앞부분 같은 그룹 제외, 전체 그룹 모드 실행 그룹("전체 i/n · 그룹")의 상위·하위 매핑 겹침, 도구 연결 이름
- 확인하지 못한 것: 브라우저 화면 미확인, e2e 미실행

## 끊긴 실행 흔적·충돌 건너뜀 표시·push-relay 재시도 (2026-12-19)
- 증상: 소스 싱크가 중간에 끊긴 뒤 화면엔 완료로 나오는데 대상에 커밋이 빠져 있었음. push-relay는 대시보드 호출 실패 시 이벤트를 버렸고, 서버 재시작으로 끊긴 실행은 이력·상태에 흔적이 없었고, 자동 실행의 충돌 건너뜀은 "완료"로만 보였고, 구역별 최근 실행 1건이 뒤 종류 결과로 덮였음
- 수정: push-relay 재시도(연결 실패·시간 초과·5xx·429, 두 배 간격·상한, 같은 매핑 합침, 4xx는 로그만), `data/runs-inflight.json` 진행 중 표식과 기동 때 "중단(서버 재시작)" 이력, 결과·이력·상단의 `conflicts`, 구역별 최근 실행 목록과 실패·중단 우선 표시, 자동 회차 60분 초과 표시
- 단위 테스트
  - `tests/push-relay.test.ts` 3건(실제 스크립트를 자식 프로세스로 띄우고 가짜 대시보드 사용): 503·502 뒤 성공까지 같은 키로 다시 보냄·재시도 로그, 재시도 대기 중 같은 매핑 이벤트 합침, 400은 1회만·5xx는 상한(3회) 뒤 버림
  - `tests/run-recovery.test.ts` 5건: 실행 중에만 표식이 있고 끝나면 지움(임시 파일 없음), 남은 표식 → 실패 이력(`중단(서버 재시작)`, 자동, 매핑·시작 시각)·상단 대표 결과·표식 삭제·두 번 불러도 한 번만, 이 프로세스에서 도는 실행은 옮기지 않음, 자동 회차 묶임 분 계산, 스케줄러가 `autoSince`를 내보내고 끝나면 비움
  - `tests/sync-safety.test.ts` 추가분: keys 있는 auto의 `conflicts` 1, keys 없는 자동 실행이 충돌을 건너뛰면 결과·최근 실행에 `conflicts` 1(result ok)
  - `tests/api-guards.test.ts` 추가·수정분: 최근 실행이 목록이 되고 같은 종류·그룹은 1건, 자동 회차에서 뒤 종류가 끝나도 앞 소스 싱크 실패가 대표 결과로 남고 다시 성공하면 사라짐
- 전체: vitest 36파일 335건 중 331건 통과. 실패 4건은 동시 작업 중인 다른 변경의 `tests/mr-archive.test.ts`(이번 변경과 무관). `npm run lint` 통과, `tsc --noEmit`은 같은 `tests/mr-archive.test.ts` 4건만 오류
- 확인하지 못한 것: 브라우저 화면 미확인, 실제 서버 재시작·실 GitLab 훅 미확인, e2e 미실행

## 소스 싱크 무응답 끊기·LFS 경고·MR 커밋 보관 (2026-12-19)
- 증상: 소스 싱크가 중간에 끊긴 뒤 완료로 나오는데 대상에 커밋이 빠짐. merged-mr 스크립트 점검에서 병합 MR 159건 중 152건이 "대상 저장소에 없는 커밋"·"병합 커밋이 대상에 없음"(원본 브랜치·태그에서 닿지 않는 커밋)
- 수정
  - git fetch·push에 `http.lowSpeedLimit=1000`·`http.lowSpeedTime`(`DX_GIT_LOW_SPEED_SECS`, 기본 600), 모든 git 명령에 출력·진행 없음 `DX_GIT_STALL_MINUTES`분(기본 15) 끊기 → "무응답으로 끊음" 실패
  - push 성공 결과에도 LFS 받기·올리기 경고를 붙임
  - "MR 커밋" 항목: MR head(ls-remote 한 번으로 함께 읽음)와 병합 MR의 병합·squash·diff base·start·head 커밋 중 대상에 없는 것. `archiveMrRefs`(기본 꺼짐)일 때 SHA(→ MR ref → keep-around)로 받아 대상 `mr-archive/<iid>/<종류>` 태그로 `ci.skip` push
- 공식 문서 확인: `refs/merge-requests/`·`refs/keep-around/` 등은 Gitaly 읽기 전용 ref라 push 거부(docs.gitlab.com 19.6 Gitaly troubleshooting), `ci.skip` push 옵션(Git 2.10+, 문서 19.4·19.6), GitLab에서 `git fetch origin <SHA>`로 광고되지 않은 커밋 받기(CI 문서). Gitaly의 `uploadpack.allowAnySHA1InWant` 설정 자체와 17.1 CE 동작은 문서로 확인하지 못함(추정) → 실패하면 MR ref·keep-around ref로 다시 받음
- 단위 테스트
  - `tests/mr-archive.test.ts` 10건: 원본만 MR head 포함 ls-remote, 옵션 꺼짐 안내, 병합 MR 커밋 집합·중복 SHA·원본 브랜치 끝 제외, 대상 끝·커밋 API 존재 시 항목 없음, 404 외 오류는 실패, 보관 태그 같음·대상 전용 보관 태그 미변경(태그 삭제 후보 아님), 다른 커밋 충돌·lease, 받기 출처 순서·ci.skip 별도 push, 받지 못한 커밋 사유
  - `tests/git-mr-archive.test.ts` 3건(실제 git, 로컬 bare): 패턴 ls-remote(MR merge ref·keep-around 제외), MR ref·keep-around로만 닿는 커밋 받기·없는 SHA 사유, `receive.hideRefs`로 GitLab처럼 막은 `refs/merge-requests` push 거부와 보관 태그 ci.skip push
  - `tests/git-stall.test.ts` 3건: 저속 인자 환경변수, 응답 없는 서버에서 무응답 끊기, 저속 제한만으로 fetch 종료
  - `tests/repos-apply.test.ts` 추가분: push 성공 시 LFS 경고 문구 유지
- 전체: vitest 38파일 341건 통과, `tsc --noEmit` 통과, `npm run lint` 통과
- 확인하지 못한 것: 로컬 GitLab 쌍이 꺼져 있어 실제 GitLab(17.1 CE·19.5 EE)에서 SHA 받기·태그 push·ci.skip 미확인, 브라우저 화면 미확인, e2e 미실행

## Nexus pypi hosted 파일 업로드 (2026-12-19)
- 배경: 대상에 pypi-hosted·proxy·group 저장소는 설정 동기화로 생겼으나 파일이 없음. pypi는 "자동 업로드를 지원하지 않음"으로 막혀 있었음
- 수정: pypi hosted를 components API(`pypi.asset`)로 업로드. `packages/` 아래 배포 파일만 비교(`simple/` 인덱스 제외), 올린 뒤 대상 같은 경로 SHA-1 재확인. npm·pypi 업로드를 임시 파일 + 파일 기반 Blob 스트림으로 바꿔 큰 파일을 메모리에 올리지 않음. proxy·group 안내 문구·Nexus 화면 설명 보완
- 공식 문서 확인: `pypi.asset`·`nuget.asset`·`rubygems.asset`·`helm.asset`·`r.asset` 필드(help.sonatype.com components-api, Context7). 형식별 업로드 후 asset 경로는 문서·공개 소스(nexus-public에 pypi·nuget·rubygems·helm·r 형식 소스 없음)로 확인하지 못함 → pypi만 추가(요청 형식), 나머지는 추가하지 않음
- 단위 테스트 `tests/nexus-config.test.ts` 추가분 5건(가짜 Nexus http 서버): `simple/` 인덱스 제외·배포 파일만 비교, `pypi.asset` 필드·원본 파일 이름·Content-Length 붙은 업로드와 재확인·재비교 동일, 업로드 후 같은 경로에 없으면 실패, 비교 이후 대상에 생긴 파일은 올리지 않음(쓰기 직전 재확인), proxy·group은 파일 비교 없이 안내 항목만
- 전체: vitest 38파일 346건 통과, `tsc --noEmit` 통과, `npm run lint` 통과
- 확인하지 못한 것: 실 Nexus(3.18.1 원본·3.98 대상)에서 pypi 경로 형식·이름 정규화·HEAD 응답·재배포 거부 상태 코드, 브라우저 화면, e2e 미실행

## Nexus proxy 캐시 → 대상 hosted 복사 (2026-12-19)
- 배경: 원본 pypi-group 화면에는 패키지가 보이나 대상은 비어 있음. 원본 pypi-hosted에는 `simple/` 인덱스뿐이고 패키지는 원본 pypi-proxy 캐시에 있음. 대상은 외부망에 못 나가 proxy가 채워지지 않음
- 수정: 연결 설정 `proxyCopies`(`원본proxy=대상hosted`) 추가. 정방향에서 원본 proxy 캐시 파일을 대상 hosted에 기존 업로드 규칙으로 올림. pypi는 파일 이름으로 짝지음, maven 메타데이터 제외, 역방향·proxy 아님·docker는 안내 항목
- 단위 테스트 `tests/nexus-config.test.ts` 추가분 3건: 파일 이름 짝짓기·원본 proxy에서 받아 대상 hosted 업로드·재비교 같음, 역방향 미복사, 대상 hosted 없음·proxy 아님 안내
- 전체: vitest 38파일 351건 통과, `tsc --noEmit` 통과, `npm run lint` 통과
- 확인하지 못한 것: 실 Nexus 3.18.1 proxy 캐시 경로 형식, 브라우저 화면, e2e 미실행

## 비교 표 체크박스 비활성 제거 (2026-12-19)
- 배경: 안내 행·쓸 수 없는 행의 체크박스가 비활성이라 선택이 안 된다는 문의가 반복됨
- 수정: 행 체크박스를 항상 고를 수 있게 함. 고른 키를 모두 보내고 서버가 쓸 수 있는 항목만 씀(기존 서버 필터 그대로). 확인창에 쓸 수 없는 항목 건수 표시. 머리줄 체크는 충돌·동일 제외 보이는 항목
- 전체: vitest 38파일 351건 통과, `tsc --noEmit` 통과, `npm run lint` 통과
- 확인하지 못한 것: 브라우저 화면, e2e 미실행

## MR 생성 전 브랜치 확인 (2026-12-19)
- 배경: 소스 싱크는 차이 없음인데 열린 MR이 "대상에 브랜치 없음"으로 남음
- 수정: 브랜치 확인을 `/repository/branches/<이름>`(%2F 경로)에서 검색 쿼리(`search=^이름`) + 이름 일치로 바꿈. 대상에 없으면 원본도 확인해 "원본에서도 브랜치가 지워짐" 사유를 따로 표시하고 브랜치명을 적음
- 단위 테스트 `tests/issues-mrs.test.ts` 추가분 2건. 전체 vitest 353건 통과(1회 간헐 실패 후 재실행 2회 통과), tsc·lint 통과
- 확인하지 못한 것: 운영 GitLab에서 해당 MR(!4776)의 실제 원인

## MR 불필요 표시 (2026-12-19)
- 요청: 원본에 브랜치·커밋이 없는 MR은 불필요로 표시
- 수정: 병합 안 된 MR의 브랜치가 원본에도 없으면 "불필요(원본에 브랜치 없음)", 병합 MR의 병합 결과 커밋이 원본의 어느 브랜치·태그에도 없으면(`/repository/commits/:sha/refs?type=all` 빈 목록·404) "불필요(원본 브랜치에 커밋 없음)". 처음엔 커밋 존재(`/commits/:sha`)로 봤으나 MR 전용 ref로 서버에 남아 있어 운영에서 하나도 걸리지 않아 바꿈. "동기화 불가 N건" 사유별 집계에 따로 셈
- 단위 테스트 `tests/issues-mrs.test.ts` 추가분 2건 + 기존 1건 수정. 전체 vitest 355건 통과(git-kill 시간 의존 테스트 1회 간헐 실패 후 재실행 통과), tsc·lint 통과
- 확인하지 못한 것: 운영 GitLab에서 MR 목록 API의 sha·merge_commit_sha 값, 병합 MR 수만큼 늘어나는 원본 커밋 조회 시간
