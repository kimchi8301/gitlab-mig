#!/usr/bin/env bash
# 컨테이너에 최신 스크립트를 넣고 한 단계 실행: ./run-step.sh <컨테이너> <source|server>/<스크립트> [타임아웃초]
#  - 비밀값(AWS 키, VERIFY_PASS)은 docker exec -e 로만 전달(파일에 안 씀)
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"
c=$1 s=$2 to=${3:-${STEP_TIMEOUT:-3600}}
set -a; . ./.secrets.env; set +a
AWS_ACCESS_KEY_ID=$MINIO_ROOT_USER AWS_SECRET_ACCESS_KEY=$MINIO_ROOT_PASSWORD
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY VERIFY_PASS
docker exec "$c" mkdir -p /opt/gitlab-migration
docker cp ../source "$c:/opt/gitlab-migration/" >/dev/null
docker cp ../server "$c:/opt/gitlab-migration/" >/dev/null
docker cp env.source.local "$c:/opt/gitlab-migration/source/env" >/dev/null
docker cp "${SERVER_ENV:-env.server.local}" "$c:/opt/gitlab-migration/server/env" >/dev/null   # rsync 검증은 SERVER_ENV로 다른 env
docker exec "$c" sh -c 'chmod 600 /opt/gitlab-migration/*/env; chmod 700 /opt/gitlab-migration/*/*.sh; sed -i "s/\r$//" /opt/gitlab-migration/*/*.sh /opt/gitlab-migration/*/env'
exec timeout "$to" docker exec -e AUTO_APPROVE=1 -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e VERIFY_PASS ${EXTRA_ENV:-} "$c" bash "/opt/gitlab-migration/$s"
