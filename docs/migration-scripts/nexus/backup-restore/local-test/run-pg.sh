#!/usr/bin/env bash
# 로컬 검증: DB_MODE=postgres (3.98.1에서 H2 → PostgreSQL)
#  mig-nbr-pg(postgres:16) + mig-nbr-tgt-pg(Rocky 9.5 + systemd)에서 server/00~07
#  run-all.sh 가 먼저 돌아 S3에 콜드 백업(LATEST)과 cache/ 가 있어야 함
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"
HERE=$(pwd)
say() { echo "[$(date '+%H:%M:%S')] [run-pg] $*"; }
set -a; . ./.secrets.env; set +a
export NEXUS_ADMIN_PASS=$SRC_ADMIN_PASS LOGIN_CHECK_PASS=$USER_INITIAL_PASSWORD
F398=../../local-test/cache/nexus-3.98.1-01-linux-x86_64.tar.gz
[ -f "$F398" ] || F398=cache/nexus-3.98.1-01-linux-x86_64.tar.gz

# PostgreSQL (공식 문서: UTF8 nexus DB, 소유자 = Nexus 계정)
[ "${KEEP_TARGET:-0}" = 1 ] || docker rm -f mig-nbr-pg >/dev/null 2>&1 || true   # 새 대상이면 빈 DB부터
if ! docker inspect mig-nbr-pg >/dev/null 2>&1; then
  docker run -d --name mig-nbr-pg --network mig-nbr-net -e POSTGRES_USER=nexus -e POSTGRES_PASSWORD="$PG_PASS" \
    -e POSTGRES_DB=nexus -e POSTGRES_INITDB_ARGS=--encoding=UTF8 postgres:16 >/dev/null
fi
docker start mig-nbr-pg >/dev/null
for i in $(seq 1 60); do docker exec mig-nbr-pg pg_isready -U nexus -d nexus >/dev/null 2>&1 && break; sleep 2; done

RESULTS="$HERE/results-pg.tsv"; : > "$RESULTS"
rec() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" | tee -a "$RESULTS"; }
run_in() {
  local ct=$1 name=$2 s=$3 t0 rc; t0=$(date +%s)
  if timeout "${STEP_TIMEOUT:-3600}" docker exec -e NEXUS_ADMIN_PASS -e LOGIN_CHECK_PASS -e PG_PASS -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY \
       "$ct" bash "/opt/nexus-migration/$s" > "$HERE/last-pg-$name.log" 2>&1; then rc=OK; else rc=FAIL; fi
  rec "$name" "$rc" "$(( $(date +%s) - t0 ))s"
  grep -E 'WARN|ERROR|FAIL|불일치' "$HERE/last-pg-$name.log" | head -8 | sed 's/^/    /' || true
  [ "$rc" = OK ] || { say "실패: $name → last-pg-$name.log"; exit 1; }
}
if [ "${KEEP_TARGET:-0}" != 1 ]; then
  docker rm -f mig-nbr-tgt-pg >/dev/null 2>&1 || true
  docker run -d --name mig-nbr-tgt-pg --hostname mig-nbr-tgt-pg --network mig-nbr-net -p 18286:8081 \
    --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock local/mig-nexus-rocky95:1 >/dev/null
  sleep 5
  docker exec mig-nbr-tgt-pg mkdir -p /opt/mig-cache /opt/nexus-migration
  for f in cache/nexus-3.18.1-01-unix.tar.gz cache/nexus-3.70.5-02-java8-unix.tar.gz cache/nexus-db-migrator-3.70.5-02.jar \
           cache/nexus-db-migrator-3.98.1-01.jar cache/awscli-exe-linux-x86_64.zip "$F398"; do
    docker cp "$f" mig-nbr-tgt-pg:/opt/mig-cache/ >/dev/null
  done
fi
docker cp ../server/. mig-nbr-tgt-pg:/opt/nexus-migration/ >/dev/null
docker cp env.target-pg mig-nbr-tgt-pg:/opt/nexus-migration/env >/dev/null
docker exec mig-nbr-tgt-pg bash -c 'chmod 600 /opt/nexus-migration/env; chmod 755 /opt/nexus-migration/*.sh'
for s in 00-preflight 01-install 02-restore 03-upgrade-mid 04-db-migrate 05-upgrade-final 06-db-postgres 07-verify; do
  run_in mig-nbr-tgt-pg "$s" "$s.sh"
done
docker exec mig-nbr-tgt-pg cat /var/lib/nexus-migration/verify/final-checks.tsv | sed 's/^/    /'
run_in mig-nbr-tgt-pg rerun-06-db-postgres 06-db-postgres.sh
rec pg-tables "$(docker exec mig-nbr-pg psql -U nexus -d nexus -tAc "select count(*) from information_schema.tables where table_schema='public'" | tr -d ' ' | awk '{print ($1>100)?"OK":"FAIL"}')" \
  "$(docker exec mig-nbr-pg psql -U nexus -d nexus -tAc "select count(*) from information_schema.tables where table_schema='public'" | tr -d ' ')개 테이블"
rec store-props-perm "$(docker exec mig-nbr-tgt-pg stat -c %a /data/nexus/etc/fabric/nexus-store.properties | awk '{print ($1=="600")?"OK":"FAIL"}')" \
  "$(docker exec mig-nbr-tgt-pg stat -c '%a %U' /data/nexus/etc/fabric/nexus-store.properties)"
docker exec mig-nbr-tgt-pg cat /var/lib/nexus-migration/stages.log > "$HERE/stages-tgt-pg.log"
say "결과: $RESULTS"
