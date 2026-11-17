#!/usr/bin/env bash
# 로컬 전체 검증 (Windows Git Bash/Linux 호스트에서 실행, Docker 필요)
#  1) 네트워크·이미지·소스(3.18.1) 준비 + 시험 데이터 적재(처음 1회)
#  2) 대상(Rocky 9.5 + systemd) 컨테이너를 새로 만들고 server/ 00~06 실행
#  3) 차분 시험: 소스에 추가분 적재 → 05 재실행(추가분만) → 06
#  4) 재실행 안전성: 00~04 다시 실행
#  5) 07-cutover (AUTO_APPROVE=1)
#  6) 소스 읽기 전용 확인: 소스 request.log에서 대상 컨테이너가 보낸 요청 메서드 집계
# 사용: ./run-all.sh   (KEEP_TARGET=1이면 대상 컨테이너 재생성 안 함)
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"
HERE=$(pwd)
T() { timeout "$@"; }
say() { echo "[$(date '+%H:%M:%S')] [run-all] $*"; }

# ---- 비밀번호(로컬 전용, 무작위) ----
if [ ! -f .secrets.env ]; then
  rnd() { head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
  (umask 077; printf 'SRC_ADMIN_PASS=S%s\nSRC_PASS=R%s\nTGT_ADMIN_PASS=T%s\nUSER_INITIAL_PASSWORD=U%s\nPG_PASS=P%s\n' "$(rnd)" "$(rnd)" "$(rnd)" "$(rnd)" "$(rnd)" > .secrets.env)
fi
set -a; . ./.secrets.env; set +a

# ---- 네트워크·이미지 ----
docker network inspect mig-nexus-net >/dev/null 2>&1 || docker network create mig-nexus-net >/dev/null
docker image inspect local/mig-nexus-rocky95:1 >/dev/null 2>&1 || T 900 docker build -t local/mig-nexus-rocky95:1 target-image
docker image inspect local/mig-nexus-tools:1   >/dev/null 2>&1 || T 900 docker build -t local/mig-nexus-tools:1 tools-image
mkdir -p cache
[ -f cache/nexus-3.98.1-01-linux-x86_64.tar.gz ] || T 1800 curl -fSL -o cache/nexus-3.98.1-01-linux-x86_64.tar.gz https://download.sonatype.com/nexus/3/nexus-3.98.1-01-linux-x86_64.tar.gz

# ---- 소스 3.18.1 ----
if ! docker inspect mig-nexus-src >/dev/null 2>&1; then
  docker run -d --name mig-nexus-src --network mig-nexus-net -p 18081:8081 -p 18083:8083 \
    -e INSTALL4J_ADD_VM_PARAMS="-Xms1g -Xmx1g -XX:MaxDirectMemorySize=1g" sonatype/nexus3:3.18.1 >/dev/null
fi
docker start mig-nexus-src >/dev/null
docker inspect mig-nexus-tools >/dev/null 2>&1 || docker run -d --name mig-nexus-tools --network mig-nexus-net local/mig-nexus-tools:1 >/dev/null
docker start mig-nexus-tools >/dev/null
say "소스 기동 대기"
for i in $(seq 1 120); do
  [ "$(docker exec mig-nexus-tools curl -s -o /dev/null -w '%{http_code}' http://mig-nexus-src:8081/service/rest/v1/status)" = 200 ] && break; sleep 5
done
seeded=$(docker exec -e SRC_ADMIN_PASS mig-nexus-tools sh -c 'curl -s -o /dev/null -w "%{http_code}" -u "admin:$SRC_ADMIN_PASS" http://mig-nexus-src:8081/repository/raw-hosted/docs/readme.txt')
if [ "$seeded" != 200 ]; then
  say "소스 시험 데이터 적재"
  [ -f cache/curl.tar ]  || T 300 docker save curlimages/curl:8.10.1 -o cache/curl.tar
  [ -f cache/nginx.tar ] || T 300 docker save nginx:1.27-alpine -o cache/nginx.tar
  docker exec mig-nexus-tools mkdir -p /work/images
  docker cp cache/curl.tar mig-nexus-tools:/work/images/curl.tar; docker cp cache/nginx.tar mig-nexus-tools:/work/images/nginx.tar
  docker cp seed-source.sh mig-nexus-tools:/work/seed-source.sh; docker cp seed-diff.sh mig-nexus-tools:/work/seed-diff.sh
  INIT=$(docker exec mig-nexus-src sh -c 'cat /nexus-data/admin.password 2>/dev/null || true')
  T 900 docker exec -e SRC_INIT_PASS="$INIT" -e SRC_ADMIN_PASS -e SRC_PASS -e USER_INITIAL_PASSWORD mig-nexus-tools bash /work/seed-source.sh
  T 900 docker run --rm --network mig-nexus-net -e SRC_ADMIN_PASS -v "$(pwd -W 2>/dev/null || pwd)/seed-maven.sh:/seed-maven.sh:ro" maven:3.9.9-eclipse-temurin-17 bash /seed-maven.sh
fi
SRC_REQ_START=$(docker exec mig-nexus-src sh -c 'wc -l < /nexus-data/log/request.log')

# ---- 대상 (Rocky 9.5 + systemd PID 1) ----
if [ "${KEEP_TARGET:-0}" != 1 ]; then
  docker rm -f mig-nexus-tgt >/dev/null 2>&1 || true
  docker run -d --name mig-nexus-tgt --hostname mig-nexus-tgt --network mig-nexus-net -p 18082:8081 -p 18084:8083 \
    --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock local/mig-nexus-rocky95:1 >/dev/null
  sleep 5
  docker exec mig-nexus-tgt mkdir -p /opt/mig-cache /opt/nexus-migration
  docker cp cache/nexus-3.98.1-01-linux-x86_64.tar.gz mig-nexus-tgt:/opt/mig-cache/
fi
say "PID 1: $(docker exec mig-nexus-tgt ps -p 1 -o comm=), systemd: $(docker exec mig-nexus-tgt systemctl is-system-running || true)"
TGT_IP=$(docker inspect -f '{{(index .NetworkSettings.Networks "mig-nexus-net").IPAddress}}' mig-nexus-tgt)

RESULTS="$HERE/results.tsv"; : > "$RESULTS"
step() { # 이름 스크립트 [env 추가]
  local name=$1 s=$2 t0 rc; t0=$(date +%s)
  if STEP_TIMEOUT=1800 EXTRA_ENV="${3:-}" ./run-step.sh "$s" > "$HERE/last-$name.log" 2>&1; then rc=OK; else rc=FAIL; fi
  printf '%s\t%s\t%ss\n' "$name" "$rc" "$(( $(date +%s) - t0 ))" | tee -a "$RESULTS"
  grep -E 'WARN|ERROR|FAIL ' "$HERE/last-$name.log" | grep -v '^\s*$' | head -8 | sed 's/^/    /' || true
}

step 00-preflight 00-preflight.sh
step 01-install   01-install.sh
step 02-db        02-db.sh
step 03-start     03-start-init.sh
step 04-config    04-config.sh
step 05-copy      05-copy.sh
step 06-verify    06-verify.sh

say "차분 시험: 소스에 추가분 적재"
docker cp seed-diff.sh mig-nexus-tools:/work/seed-diff.sh
T 600 docker exec -e SRC_ADMIN_PASS mig-nexus-tools bash /work/seed-diff.sh > "$HERE/last-seed-diff.log" 2>&1
T 900 docker run --rm --network mig-nexus-net -e SRC_ADMIN_PASS -e SEED_STAGE=diff -v "$(pwd -W 2>/dev/null || pwd)/seed-maven.sh:/seed-maven.sh:ro" maven:3.9.9-eclipse-temurin-17 bash /seed-maven.sh >> "$HERE/last-seed-diff.log" 2>&1
step 05-copy-diff 05-copy.sh
docker exec mig-nexus-tgt cat /var/lib/nexus-migration/copy-summary.tsv | sed 's/^/    /'
step 06-verify-diff 06-verify.sh

say "재실행 안전성"
step 00-rerun 00-preflight.sh
step 01-rerun 01-install.sh
step 02-rerun 02-db.sh
step 03-rerun 03-start-init.sh
step 04-rerun 04-config.sh
step 07-cutover 07-cutover.sh

say "systemd 재시작 확인"
if docker exec mig-nexus-tgt bash -c 'timeout 400 systemctl restart nexus && for i in $(seq 1 60); do [ "$(curl -s -o /dev/null -w %{http_code} http://localhost:8081/service/rest/v1/status/writable)" = 200 ] && exit 0; sleep 5; done; exit 1'; then
  printf 'systemd-restart\tOK\t-\n' | tee -a "$RESULTS"
else printf 'systemd-restart\tFAIL\t-\n' | tee -a "$RESULTS"; fi
docker exec mig-nexus-tgt bash -c 'systemctl show nexus -p LimitNOFILE -p User -p MainPID; cat /proc/$(systemctl show nexus -p MainPID --value)/limits | grep "open files"' | sed 's/^/    /'

say "소스 읽기 전용 확인 (대상 $TGT_IP → 소스 요청 메서드)"
docker exec mig-nexus-src sh -c "tail -n +$((SRC_REQ_START+1)) /nexus-data/log/request.log" \
  | awk -v ip="$TGT_IP" '$1==ip {m=$6; gsub(/"/,"",m); u=$7; sub(/\?.*/,"",u); if (m!="GET" && m!="HEAD") k=m" "u; else k=m; c[k]++} END{for(k in c) print "    "k": "c[k]}' | tee "$HERE/src-methods.txt"
if grep -vE '^\s+(GET|HEAD|POST /service/extdirect):' "$HERE/src-methods.txt" | grep -q .; then
  printf 'source-readonly\tFAIL\t-\n' | tee -a "$RESULTS"
else printf 'source-readonly\tOK\t-\n' | tee -a "$RESULTS"; fi
say "결과: $RESULTS"
