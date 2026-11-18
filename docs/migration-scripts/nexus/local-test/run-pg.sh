#!/usr/bin/env bash
# 로컬 검증(PostgreSQL 모드): postgres:16 컨테이너(mig-nexus-pg) + 별도 대상(mig-nexus-tgt-pg, 포트 미공개)에서 00~06 실행
# run-all.sh(소스 준비) 이후 실행
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"; HERE=$(pwd)
set -a; . ./.secrets.env; set +a
docker rm -f mig-nexus-tgt-pg mig-nexus-pg >/dev/null 2>&1 || true
docker run -d --name mig-nexus-pg --network mig-nexus-net -e POSTGRES_DB=nexus -e POSTGRES_USER=nexus -e POSTGRES_PASSWORD="$PG_PASS" postgres:16 >/dev/null
docker run -d --name mig-nexus-tgt-pg --hostname mig-nexus-tgt-pg --network mig-nexus-net \
  --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock local/mig-nexus-rocky95:1 >/dev/null
sleep 5
docker exec mig-nexus-tgt-pg mkdir -p /opt/mig-cache /opt/nexus-migration
docker cp cache/nexus-3.98.1-01-linux-x86_64.tar.gz mig-nexus-tgt-pg:/opt/mig-cache/
for i in $(seq 1 30); do docker exec mig-nexus-pg pg_isready -U nexus -d nexus >/dev/null 2>&1 && break; sleep 2; done
RESULTS="$HERE/results-pg.tsv"; : > "$RESULTS"
for s in 00-preflight 01-install 02-db 03-start-init 04-config 05-copy 06-verify 02-db; do
  t0=$(date +%s)
  if STEP_TIMEOUT=1800 ./run-step.sh "$s.sh" mig-nexus-tgt-pg env.pg > "$HERE/last-pg-$s.log" 2>&1; then rc=OK; else rc=FAIL; fi
  printf '%s\t%s\t%ss\n' "$s" "$rc" "$(( $(date +%s) - t0 ))" | tee -a "$RESULTS"
done
docker exec mig-nexus-tgt-pg bash -c 'timeout 400 systemctl restart nexus; for i in $(seq 1 60); do [ "$(curl -s -o /dev/null -w %{http_code} http://localhost:8081/service/rest/v1/status/writable)" = 200 ] && break; sleep 5; done'
echo "    store 권한(재시작 후): $(docker exec mig-nexus-tgt-pg stat -c '%a %U:%G' /data/nexus/etc/fabric/nexus-store.properties)"
echo "    pool: $(docker exec mig-nexus-tgt-pg grep -o 'maximumPoolSize=[0-9]*' /data/nexus/log/nexus.log | tail -1), pg 연결 수: $(docker exec mig-nexus-pg psql -U nexus -d nexus -tAc "select count(*) from pg_stat_activity where usename='nexus'")"
echo "    db tables: $(docker exec mig-nexus-pg psql -U nexus -d nexus -tAc "select count(*) from information_schema.tables where table_schema='public'")"
echo "    log: $(docker exec mig-nexus-tgt-pg grep -m1 -oE 'jdbc:postgresql[^ ]*|Started Sonatype Nexus.*' /data/nexus/log/nexus.log | head -2 | paste -sd' ' -)"
