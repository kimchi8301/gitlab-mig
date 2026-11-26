# Kiro 설정 (G/J/N 이관 프로젝트)

회사 노트북에서 Kiro로 이 저장소를 작업할 때 쓰는 설정. 저장소를 clone하면 `.kiro/`와 `.kiroignore`가 함께 들어옴. 아래 "처음 한 번" 단계만 직접 하면 됨.

## 들어 있는 것

| 경로 | 종류 | 내용 |
|---|---|---|
| `steering/product.md` | 항상 포함 | 프로젝트 범위, **확정 결정**(재론 금지)과 **미결정**(Kiro가 임의로 정하지 않음) |
| `steering/working-rules.md` | 항상 포함 | 한국어·개조식, 공식 문서 확인, **검증 필수**, 비밀값·운영 서버 금지 |
| `steering/shell-scripts.md` | `*.sh`·env 파일 작업 시 | 이관 스크립트 규칙(set -Eeuo pipefail, 로그·승인, 읽기 전용 소스, 명시 경로 삭제) |
| `steering/migration-docs.md` | `docs/`·`specs/` 문서 작업 시 | 문서 작성 규칙(완료/미실행/추정 표기, 계획서 표 일치) |
| `steering/dashboard.md` | `dashboard/`·`specs/` 작업 시 | 싱크 대시보드 구조와 바꾸면 안 되는 규칙 |
| `hooks/sh-syntax-check.json` + `hooks/scripts/check-sh.ps1` | 훅 | 에이전트가 `.sh`를 저장하면 `bash -n`(있으면 shellcheck) 검사. 오류는 에이전트에 전달됨. bash가 없으면 건너뜀 |
| `../.kiroignore` | 제외 목록 | 비밀값·토큰·키, `dashboard/data/`, 로컬 검증 산출물, 대용량 base64 HTML |
| `samples/permissions.yaml` | 예시(자동 적용 안 됨) | 비밀값 읽기·위험 명령 차단, 읽기 명령 자동 허용 |

항상 포함 steering은 2개(약 1쪽)로 최소화함 → 나머지는 해당 파일을 다룰 때만 들어감.

## 처음 한 번 (노트북마다)

1. **로그인·데이터**: 회사 IAM Identity Center(조직 SSO)로 로그인하면 콘텐츠 수집·학습 사용이 자동으로 꺼짐. 개인 계정(Builder ID 등)이면 Settings > User > Application > Telemetry and Content에서 "Content Collection for Service Improvement"를 끔
2. **에이전트 모드**: Supervised로 둠(설정 `kiroAgent.agentAutonomy`). 이관 스크립트·운영 문서라 변경마다 확인
3. **.kiroignore 켜기**: 설정 `kiroAgent.agentIgnoreFiles`에 `.kiroignore` 추가(예: `[".gitignore", ".kiroignore"]`). 이 설정이 없으면 `.kiroignore`가 동작하지 않음
4. **권한 규칙**: `samples/permissions.yaml`을 `~/.kiro/settings/permissions.yaml`로 복사. `.kiroignore`·`fs_read` 규칙은 셸 명령(`cat .env` 등)을 막지 않으므로 셸 deny 규칙이 함께 필요함. 워크스페이스 범위 규칙 파일은 저장소 밖에 있어 저장소로 배포할 수 없음
5. **터미널**: Git for Windows(Git Bash)가 있으면 기본 터미널을 Git Bash로 두는 것이 좋음(스크립트가 bash 기준). 없으면 훅의 문법 검사가 건너뛰어짐. docker를 부를 때 `MSYS_NO_PATHCONV=1`
6. **프록시**: 사내 프록시가 있으면 Settings > Proxy 또는 `HTTP_PROXY`·`HTTPS_PROXY`·`NO_PROXY`. TLS 검사 장비로 연결이 끊기면 IT와 `managed-settings.json` 설정 확인

## 모델 선택 (크레딧 배수는 2026-11 공식 문서 기준, 관리자가 허용 모델을 제한할 수 있음)

| 작업 | 모델 | 이유 |
|---|---|---|
| 기본 | Auto (1.0x) | 비용 기준선 |
| 이관 설계·절차 판단, 위험 검토 | Claude Opus 5.5 (2.0x) | 판단이 많은 작업 |
| 스크립트 작성·수정, 문서 정리 | Claude Sonnet 5.5 (1.3x) | 품질·비용 균형 |
| 단순 반복 편집, 목록화 | Claude Haiku 5.5 (0.06x) | 저비용 |

## 사용 요령

- **spec 단위**: 도구·단계별로 하나씩(예: "Nexus 05-copy 차분 개선", "Jenkins 06-cutover 웨이브 잡 비활성화"). 한 spec에 여러 도구를 섞지 않음. 버그는 Bugfix spec
- **컨텍스트**: 주제가 바뀌면 새 세션. `#file`·`#folder`로 필요한 문서만 붙임(예: `#file:docs/Nexus-마이그레이션-작업가이드.md`)
- **미결정 사항**: `product.md`의 미결정 목록은 Kiro가 결정하지 않고 선택지·근거만 내게 되어 있음. 결정되면 이 파일을 갱신
- **검증**: 이 노트북에서 Docker 검증이 안 되면 `bash -n`까지만 하고 "로컬 실행 미검증"으로 표시하게 되어 있음

## 노트북에서 확인할 것 (5분)

이 설정은 Kiro 공식 문서 형식에 맞춰 만들었지만, Kiro를 실제로 띄워 확인하지는 않음(미검증). 처음 열었을 때 아래를 확인:

1. Steering 패널에 5개 파일이 보이고, product·working-rules는 Always, 나머지는 File match로 표시되는지
2. 에이전트에게 `docs/migration-scripts/` 안의 `.sh` 하나를 수정시키면 훅 "셸 스크립트 문법 검사"가 실행되는지
   - 실행 안 되면 `hooks/sh-syntax-check.json`의 `matcher`를 glob 형식 `**/*.sh`로 바꿔 봄(문서에 정규식·glob 설명이 섞여 있음)
3. 에이전트에게 `.env` 내용을 보여 달라고 하면 거부되는지
4. 에이전트 모드가 Supervised인지
5. Telemetry and Content의 콘텐츠 수집이 꺼져 있는지(조직 SSO면 자동)

## 로컬 검증 결과 (2026-11-20, 이 PC)

- 훅 JSON·permissions YAML·steering front matter: 파서로 읽기 확인
- `check-sh.ps1`(Windows PowerShell 5.1): 정상 .sh → 0, 문법 오류 .sh → 1과 오류 메시지, STDIN 없음 → git 변경 .sh 검사, bash 없음 → 경고 후 0. 한글 출력 정상(UTF-8 BOM)
- fileMatch 패턴이 실제 파일에 맞는지 확인: `**/*.sh` 40개, `docs/**/*.md` 18개, `docs/**/*.html` 6개, `specs/**/*.md` 4개, `dashboard/**` 79개(git 추적 파일 기준)

참고 문서: [Steering](https://kiro.dev/docs/steering/) · [Hooks](https://kiro.dev/docs/hooks/) · [Permissions](https://kiro.dev/docs/permissions/) · [.kiroignore](https://kiro.dev/docs/kiroignore/) · [데이터 보호](https://kiro.dev/docs/privacy-and-security/data-protection/) · [모델](https://kiro.dev/docs/models/)
