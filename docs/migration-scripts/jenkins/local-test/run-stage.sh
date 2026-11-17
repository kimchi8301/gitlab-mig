#!/usr/bin/env bash
# 로컬 검증: server/ 스크립트를 대상 컨테이너(mig-jenkins-tgt)에 복사해 그대로 실행
#   사용: bash run-stage.sh 00-preflight.sh [추가 환경변수 KEY=VAL ...]
# 승인은 AUTO_APPROVE=1 (무인 실행). 비밀값은 컨테이너 환경변수로만 넘김
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
HERE="$(cd "$(dirname "$0")" && pwd)"
command -v cygpath >/dev/null && HERE="$(cygpath -m "$HERE")"   # Windows Git Bash: docker cp용 경로
T=mig-jenkins-tgt
STAGE="$1"; shift
docker exec "$T" mkdir -p /opt/jenkins-migration /root/.ssh
docker cp "$HERE/../server" "$T:/opt/jenkins-migration/"
docker cp "$HERE/env.local" "$T:/opt/jenkins-migration/env.local"
docker cp "$HERE/node-label-map.local.txt" "$T:/opt/jenkins-migration/node-label-map.local.txt"
docker cp "$HERE/plugins-exclude.local.txt" "$T:/opt/jenkins-migration/plugins-exclude.local.txt"
docker cp "$HERE/reapply" "$T:/opt/jenkins-migration/"
docker cp "$HERE/work/id_ed25519" "$T:/root/.ssh/jenkins_mig"
docker exec "$T" chmod 600 /root/.ssh/jenkins_mig
TOK=$(docker exec mig-jenkins-src cat /tmp/seed-admin-token)
DEVPW=$(sed -n 's/^SEED_DEV_PW=//p' "$HERE/work/test-secrets.env")
ENVS=(-e ENV_FILE=/opt/jenkins-migration/env.local -e AUTO_APPROVE="${AUTO_APPROVE:-1}"
  -e TARGET_API_TOKEN="$TOK" -e SRC_API_TOKEN="$TOK" -e VERIFY_LOGIN_PASSWORD="$DEVPW")
for kv in "$@"; do ENVS+=(-e "$kv"); done
if [ -n "${APPROVE_INPUT:-}" ]; then
  # 승인 입력 시험: script로 가상 터미널을 만들어 /dev/tty에 APPROVE_INPUT을 넣음
  printf '%s\n' "$APPROVE_INPUT" | docker exec -i "${ENVS[@]}" "$T" \
    timeout "${STAGE_TIMEOUT:-1800}" script -qec "bash /opt/jenkins-migration/server/$STAGE" /dev/null
else
  docker exec "${ENVS[@]}" "$T" timeout "${STAGE_TIMEOUT:-1800}" bash "/opt/jenkins-migration/server/$STAGE"
fi
