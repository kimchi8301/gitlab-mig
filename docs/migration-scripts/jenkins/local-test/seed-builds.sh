#!/usr/bin/env bash
# 로컬 검증 전용: 소스 Jenkins에 빌드 이력을 만든다 (API 토큰 인증 → crumb 불필요)
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
SRC=http://127.0.0.1:18080/jenkins
TOK=$(docker exec mig-jenkins-src cat /tmp/seed-admin-token)
b() { timeout 30 curl -fsS -u "admin:$TOK" -X POST "$SRC/$1/build" > /dev/null && echo "queued $1"; }
for i in 1 2 3; do b job/freestyle-hello; sleep 4; done
for i in 1 2; do b job/pipeline-hello; sleep 4; done
b job/team-a/job/pipeline-inner
sleep 15
for j in job/freestyle-hello job/pipeline-hello job/team-a/job/pipeline-inner job/pipeline-timer; do
  printf '%s next=%s\n' "$j" "$(timeout 30 curl -fsS -u "admin:$TOK" "$SRC/$j/api/json?tree=nextBuildNumber" | sed 's/.*"nextBuildNumber":\([0-9]*\).*/\1/')"
done
