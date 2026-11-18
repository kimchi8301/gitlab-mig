#!/usr/bin/env bash
# 로컬 검증: server/ 스크립트를 대상 컨테이너(mig-nexus-tgt 등)에 복사 후 한 단계 실행
# 사용: ./run-step.sh <스크립트명> [컨테이너명(기본 mig-nexus-tgt)] [env 파일(기본 env.local)]
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"
step=$1; ct=${2:-mig-nexus-tgt}; envf=${3:-env.local}
set -a; . ./.secrets.env; set +a
docker cp ../server/. "$ct:/opt/nexus-migration/" >/dev/null
docker cp "$envf" "$ct:/opt/nexus-migration/env" >/dev/null
docker exec "$ct" bash -c 'chmod 600 /opt/nexus-migration/env; chmod 755 /opt/nexus-migration/*.sh'
timeout "${STEP_TIMEOUT:-1800}" docker exec -e SRC_PASS -e TGT_ADMIN_PASS -e USER_INITIAL_PASSWORD -e PG_PASS \
  ${EXTRA_ENV:+-e "$EXTRA_ENV"} "$ct" bash "/opt/nexus-migration/$step"
