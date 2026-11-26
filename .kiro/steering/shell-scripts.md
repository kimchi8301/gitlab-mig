---
inclusion: fileMatch
fileMatchPattern: ["**/*.sh", "**/env.sample", "**/env.local"]
---
# 셸 스크립트 규칙 (이관 스크립트 공통)

기준: `docs/migration-scripts/BRIEF-common.md`, 구현 예: `docs/migration-scripts/nexus/server/lib.sh`

- bash, 첫 줄 `#!/usr/bin/env bash`, `set -Eeuo pipefail`. 대상 OS는 Rocky Linux 9.5
- 비밀값은 env 파일(권한 600) 또는 환경변수로만 받음. `env.sample`에는 자리표시자만. curl 인증은 `-K` 설정 파일(600)이나 표준입력으로 넘겨 프로세스 목록·로그에 남지 않게 함
- 로그: 단계 출력을 `LOG_DIR`(기본 `/var/log/<도구>-migration/`) 타임스탬프 파일에 tee. 단계 시작·종료·소요 시간·결과(OK/FAIL)를 한 줄씩
- 승인: `confirm "메시지"`(`/dev/tty`에서 읽음, `AUTO_APPROVE=1`이면 자동 승인하고 로그에 남김). 되돌리기 어렵거나 운영 영향이 있는 지점에만, 스크립트 묶음당 3~4개 이내
- 재실행 안전: 이미 된 단계는 건너뜀
- 온프레미스(소스)에는 읽기 요청만. 소스 설정 변경·업그레이드 금지
- 모든 외부 호출·대기에 `timeout`. 다운로드는 공식 배포처만(download.sonatype.com, pkg.jenkins.io, get.jenkins.io, packages.gitlab.com, Rocky 공식 저장소)
- 삭제는 명시 경로로만(`rm -rf "$VAR"/*` 같은 변수·글롭 삭제 금지). 변수가 비어 있으면 중단하도록 `${VAR:?}` 사용
- 작성 후 `bash -n <파일>` 통과 확인. 가능하면 `shellcheck`
- Windows Git Bash에서 docker를 부를 때 `MSYS_NO_PATHCONV=1` 필요
