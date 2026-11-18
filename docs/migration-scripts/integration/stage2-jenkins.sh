#!/usr/bin/env bash
# 2단계 Jenkins: README 로컬 검증 절차(소스 기동·시드) 후 run-all.sh 실행
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
cd /c/00.project/KTG/migration-scripts/jenkins/local-test
docker image inspect mig-jenkins-src:2.346.3 >/dev/null 2>&1 || timeout 1200 docker build -t mig-jenkins-src:2.346.3 -f src/Dockerfile .
docker image inspect mig-jenkins-tgt:rocky9.5 >/dev/null 2>&1 || timeout 1200 docker build -t mig-jenkins-tgt:rocky9.5 -f tgt/Dockerfile .
docker network inspect mig-jenkins-net >/dev/null 2>&1 || docker network create mig-jenkins-net
docker run -d --name mig-jenkins-src --network mig-jenkins-net -p 18080:8080 --env-file work/test-secrets.env mig-jenkins-src:2.346.3
for i in $(seq 1 120); do
  docker exec mig-jenkins-src test -s /tmp/seed-admin-token 2>/dev/null && \
  [ "$(timeout 10 curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/jenkins/login)" = 200 ] && break; sleep 5; done
echo "source up after $i"
sleep 10
timeout 300 bash seed-builds.sh
timeout 3600 bash run-all.sh
