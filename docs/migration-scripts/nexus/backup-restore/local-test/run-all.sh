#!/usr/bin/env bash
# 로컬 전체 검증 (Windows Git Bash/Linux 호스트, Docker 필요). 접두사 mig-nbr-, 호스트 포트 18280~18299
#  1) 캐시(공식 배포처)·이미지·네트워크, S3 호환 서버(mig-nbr-s3), 소스 3.18.1(mig-nbr-src) + 시험 데이터
#  2) 소스 백업: 핫(11) → 콜드(10) → 업로드(20)  [mig-nbr-srcbk = 소스 서버 셸 겸 점프 서버]
#  3) 대상(mig-nbr-tgt, Rocky 9.5 + systemd)에서 server/00~07 (콜드 백업, H2)
#  4) 재실행 안전성: 00~07 다시
#  5) 핫 백업 복원: mig-nbr-tgt-hot 에서 00~02 (restore-from-backup)
#  6) 소스 읽기 전용 확인(request.log 메서드 집계), source/·server/ 공통 파일 동일 여부
# 사용: ./run-all.sh   (SKIP_HOT=1: 5 생략, KEEP_TARGET=1: 대상 재생성 안 함, SKIP_BACKUP=1: 2 생략)
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"
HERE=$(pwd)
say() { echo "[$(date '+%H:%M:%S')] [run-all] $*"; }
W() { pwd -W 2>/dev/null || pwd; }

# ---- 비밀값(로컬 전용, 무작위). 내용은 출력하지 않음 ----
if [ ! -f .secrets.env ]; then
  rnd() { head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
  (umask 077; printf 'SRC_ADMIN_PASS=S%s\nSRC_PASS=R%s\nUSER_INITIAL_PASSWORD=U%s\nAWS_ACCESS_KEY_ID=nbr%s\nAWS_SECRET_ACCESS_KEY=K%s\nPG_PASS=P%s\n' \
    "$(rnd)" "$(rnd)" "$(rnd)" "$(rnd)" "$(rnd)" "$(rnd)" > .secrets.env)
fi
set -a; . ./.secrets.env; set +a
export NEXUS_ADMIN_PASS=$SRC_ADMIN_PASS TASK_PASS=$SRC_ADMIN_PASS LOGIN_CHECK_PASS=$USER_INITIAL_PASSWORD

# ---- 캐시 (공식 배포처만) ----
mkdir -p cache
dl() { [ -f "cache/$(basename "$1")" ] || { say "다운로드 $1"; timeout 1800 curl -fSL --retry 3 -o "cache/$(basename "$1").part" "$1" && mv "cache/$(basename "$1").part" "cache/$(basename "$1")"; }; }
dl https://download.sonatype.com/nexus/3/nexus-3.18.1-01-unix.tar.gz
dl https://download.sonatype.com/nexus/3/nexus-3.70.5-02-java8-unix.tar.gz
dl https://download.sonatype.com/nexus/nxrm3-migrator/nexus-db-migrator-3.70.5-02.jar
dl https://download.sonatype.com/nexus/nxrm3-migrator/nexus-db-migrator-3.98.1-01.jar
dl https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip
F398=../../local-test/cache/nexus-3.98.1-01-linux-x86_64.tar.gz
[ -f "$F398" ] || { dl https://download.sonatype.com/nexus/3/nexus-3.98.1-01-linux-x86_64.tar.gz; F398=cache/nexus-3.98.1-01-linux-x86_64.tar.gz; }

# ---- 이미지·네트워크 ----
docker image inspect local/mig-nexus-rocky95:1 >/dev/null 2>&1 || timeout 900 docker build -t local/mig-nexus-rocky95:1 ../../local-test/target-image
if ! docker image inspect local/mig-nbr-tools:1 >/dev/null 2>&1; then
  cp cache/awscli-exe-linux-x86_64.zip tools-image/
  timeout 900 docker build -t local/mig-nbr-tools:1 tools-image; rm -f tools-image/awscli-exe-linux-x86_64.zip
fi
docker network inspect mig-nbr-net >/dev/null 2>&1 || docker network create mig-nbr-net >/dev/null

# ---- S3 호환 서버 (versitygw posix 백엔드) ----
# minio/minio 는 Docker Hub에서 내려가 받을 수 없음(2026-11 확인) → Docker Hub 공식 게시자 이미지 versity/versitygw 사용
if ! docker inspect mig-nbr-s3 >/dev/null 2>&1; then
  docker volume create mig-nbr-s3-data >/dev/null
  docker run -d --name mig-nbr-s3 --network mig-nbr-net -p 18282:7070 -v mig-nbr-s3-data:/data \
    -e ROOT_ACCESS_KEY="$AWS_ACCESS_KEY_ID" -e ROOT_SECRET_KEY="$AWS_SECRET_ACCESS_KEY" \
    versity/versitygw:v1.10.0 posix /data >/dev/null
fi
docker start mig-nbr-s3 >/dev/null

# ---- 소스 3.18.1 + 도구 컨테이너 ----
if ! docker inspect mig-nbr-src >/dev/null 2>&1; then
  docker volume create mig-nbr-src-data >/dev/null
  docker run -d --name mig-nbr-src --network mig-nbr-net -p 18280:8081 -p 18281:8083 -v mig-nbr-src-data:/nexus-data \
    -e INSTALL4J_ADD_VM_PARAMS="-Xms1g -Xmx1g -XX:MaxDirectMemorySize=1g" sonatype/nexus3:3.18.1 >/dev/null
fi
docker start mig-nbr-src >/dev/null
docker inspect mig-nbr-tools >/dev/null 2>&1 || docker run -d --name mig-nbr-tools --network mig-nbr-net local/mig-nbr-tools:1 >/dev/null
docker start mig-nbr-tools >/dev/null
src_up() { for i in $(seq 1 120); do [ "$(docker exec mig-nbr-tools curl -s -o /dev/null -w '%{http_code}' http://mig-nbr-src:8081/service/rest/v1/status)" = 200 ] && return 0; sleep 5; done; return 1; }
say "소스 기동 대기"; src_up
timeout 120 docker exec -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY mig-nbr-tools sh -c \
  'a="aws --endpoint-url http://mig-nbr-s3:7070 --region us-east-1"; $a s3 ls s3://nexus-migration >/dev/null 2>&1 || $a s3 mb s3://nexus-migration'
seeded=$(docker exec -e SRC_ADMIN_PASS mig-nbr-tools sh -c 'curl -s -o /dev/null -w "%{http_code}" -u "admin:$SRC_ADMIN_PASS" http://mig-nbr-src:8081/repository/raw-hosted/bin/big.bin')
if [ "$seeded" != 200 ]; then
  say "소스 시험 데이터 적재"
  docker exec mig-nbr-tools mkdir -p /work/images
  docker cp ../../local-test/cache/curl.tar mig-nbr-tools:/work/images/curl.tar
  docker cp seed-source.sh mig-nbr-tools:/work/seed-source.sh
  INIT=$(docker exec mig-nbr-src sh -c 'cat /nexus-data/admin.password 2>/dev/null || true')
  timeout 900 docker exec -e SRC_INIT_PASS="$INIT" -e SRC_ADMIN_PASS -e SRC_PASS -e USER_INITIAL_PASSWORD mig-nbr-tools bash /work/seed-source.sh
  timeout 900 docker run --rm --network mig-nbr-net -e SRC_ADMIN_PASS -v "$(W)/seed-maven.sh:/seed-maven.sh:ro" maven:3.9.9-eclipse-temurin-17 bash /seed-maven.sh
fi

RESULTS="$HERE/results.tsv"; : > "$RESULTS"
rec() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" | tee -a "$RESULTS"; }
# 한 단계 실행: $1=컨테이너 $2=스크립트 폴더(/opt/...) $3=결과 이름 $4=스크립트 [나머지=추가 env K=V]
run_in() {
  local ct=$1 dir=$2 name=$3 s=$4 t0 rc; shift 4
  local extra=(); for kv in "$@"; do extra+=(-e "$kv"); done
  t0=$(date +%s)
  if timeout "${STEP_TIMEOUT:-3600}" docker exec -e SRC_PASS -e TASK_PASS -e NEXUS_ADMIN_PASS -e LOGIN_CHECK_PASS -e PG_PASS \
       -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY "${extra[@]}" "$ct" bash "$dir/$s" > "$HERE/last-$name.log" 2>&1; then rc=OK; else rc=FAIL; fi
  rec "$name" "$rc" "$(( $(date +%s) - t0 ))s"
  grep -E 'WARN|ERROR|FAIL|불일치' "$HERE/last-$name.log" | head -8 | sed 's/^/    /' || true
  [ "$rc" = OK ] || [ "${CONTINUE_ON_FAIL:-0}" = 1 ] || { say "실패: $name → last-$name.log"; exit 1; }
}
push_scripts() { # $1=컨테이너 $2=폴더 $3=env 파일 $4=대상 경로
  docker exec "$1" mkdir -p "$4"
  docker cp "../$2/." "$1:$4/" >/dev/null
  docker cp "$3" "$1:$4/env" >/dev/null
  docker exec "$1" bash -c "chmod 600 $4/env; chmod 755 $4/*.sh"
}

# ---- 2) 소스 백업 ----
if [ "${SKIP_BACKUP:-0}" != 1 ]; then
  docker rm -f mig-nbr-srcbk >/dev/null 2>&1 || true
  docker run -d --name mig-nbr-srcbk --network mig-nbr-net --volumes-from mig-nbr-src \
    -v /var/run/docker.sock:/var/run/docker.sock local/mig-nbr-tools:1 >/dev/null
  push_scripts mig-nbr-srcbk source env.source /opt/nexus-backup
  SRC_REQ_START=$(docker exec mig-nbr-src sh -c 'wc -l < /nexus-data/log/request.log')
  SRCBK_IP=$(docker inspect -f '{{(index .NetworkSettings.Networks "mig-nbr-net").IPAddress}}' mig-nbr-srcbk)
  # 소스 설정 스냅샷(백업 전후 비교: etc·db 설정이 바뀌지 않았는지)
  docker exec mig-nbr-srcbk sh -c 'cd /nexus-data && find etc keystores -type f -exec sha256sum {} + | sort' > "$HERE/.src-etc-before"
  HOT_ID="$(date +%Y%m%d-%H%M%S)-hot"
  run_in mig-nbr-srcbk /opt/nexus-backup src-00-inventory 00-inventory.sh
  run_in mig-nbr-srcbk /opt/nexus-backup src-11-hot-backup 11-hot-backup.sh BACKUP_ID="$HOT_ID"
  run_in mig-nbr-srcbk /opt/nexus-backup src-20-upload-hot 20-upload.sh BACKUP_ID="$HOT_ID"
  echo "$HOT_ID" > "$HERE/.hot-id"
  run_in mig-nbr-srcbk /opt/nexus-backup src-10-cold-backup 10-cold-backup.sh
  run_in mig-nbr-srcbk /opt/nexus-backup src-20-upload 20-upload.sh
  run_in mig-nbr-srcbk /opt/nexus-backup src-20-upload-rerun 20-upload.sh
  src_up || { say "소스 재기동 실패"; exit 1; }
  docker exec mig-nbr-srcbk sh -c 'cd /nexus-data && find etc keystores -type f -exec sha256sum {} + | sort' > "$HERE/.src-etc-after"
  if cmp -s "$HERE/.src-etc-before" "$HERE/.src-etc-after"; then rec source-config-unchanged OK "etc·keystores sha256 동일"
  else rec source-config-unchanged FAIL "$(diff "$HERE/.src-etc-before" "$HERE/.src-etc-after" | grep '^[<>]' | head -3 | tr '\n' ' ')"; fi
  rm -f "$HERE/.src-etc-before" "$HERE/.src-etc-after"
  docker exec mig-nbr-src sh -c "tail -n +$((SRC_REQ_START+1)) /nexus-data/log/request.log" \
    | awk -v ip="$SRCBK_IP" '$1==ip {m=$6; gsub(/"/,"",m); u=$7; sub(/\?.*/,"",u); if (m!="GET" && m!="HEAD") k=m" "u; else k=m; c[k]++} END{for(k in c) print "    "k": "c[k]}' | tee "$HERE/src-methods.txt"
  if grep -vE '^\s+(GET|HEAD|POST /service/rest/v1/tasks/[^/]+/run):' "$HERE/src-methods.txt" | grep -q .; then rec source-readonly FAIL "src-methods.txt"
  else rec source-readonly OK "GET/HEAD + 핫 백업 태스크 실행(POST .../run)만"; fi
  docker exec -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY mig-nbr-tools aws --endpoint-url http://mig-nbr-s3:7070 --region us-east-1 s3 ls --recursive s3://nexus-migration/ | sed 's/^/    /'
fi
HOT_ID=$(cat "$HERE/.hot-id")

# ---- 3) 대상 (Rocky 9.5 + systemd PID 1) ----
new_target() { # $1=이름 $2=포트 인자
  docker rm -f "$1" >/dev/null 2>&1 || true
  docker run -d --name "$1" --hostname "$1" --network mig-nbr-net $2 \
    --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock local/mig-nexus-rocky95:1 >/dev/null
  sleep 5
  docker exec "$1" mkdir -p /opt/mig-cache
  for f in cache/nexus-3.18.1-01-unix.tar.gz cache/nexus-3.70.5-02-java8-unix.tar.gz cache/nexus-db-migrator-3.70.5-02.jar \
           cache/nexus-db-migrator-3.98.1-01.jar cache/awscli-exe-linux-x86_64.zip "$F398"; do
    docker cp "$f" "$1:/opt/mig-cache/" >/dev/null
  done
  say "$1 PID 1: $(docker exec "$1" ps -p 1 -o comm=), systemd: $(docker exec "$1" systemctl is-system-running || true)"
}
if [ "${KEEP_TARGET:-0}" != 1 ]; then new_target mig-nbr-tgt "-p 18283:8081 -p 18284:8083"; fi
push_scripts mig-nbr-tgt server env.target /opt/nexus-migration
for s in 00-preflight 01-install 02-restore 03-upgrade-mid 04-db-migrate 05-upgrade-final 06-db-postgres 07-verify; do
  run_in mig-nbr-tgt /opt/nexus-migration "$s" "$s.sh"
done
docker exec mig-nbr-tgt cat /var/lib/nexus-migration/verify/final-checks.tsv | sed 's/^/    /'

say "재실행 안전성"
for s in 00-preflight 01-install 02-restore 03-upgrade-mid 04-db-migrate 05-upgrade-final 06-db-postgres 07-verify; do
  run_in mig-nbr-tgt /opt/nexus-migration "rerun-$s" "$s.sh"
done
if docker exec mig-nbr-tgt bash -c 'timeout 400 systemctl restart nexus && for i in $(seq 1 120); do [ "$(curl -s -o /dev/null -w %{http_code} http://localhost:8081/service/rest/v1/status/writable)" = 200 ] && exit 0; sleep 5; done; exit 1'; then
  rec systemd-restart OK "$(docker exec mig-nbr-tgt bash -c 'systemctl show nexus -p User --value; grep "open files" /proc/$(systemctl show nexus -p MainPID --value)/limits | awk "{print \$4}"' | tr '\n' ' ')"
else rec systemd-restart FAIL -; fi
docker exec mig-nbr-tgt cat /var/lib/nexus-migration/stages.log > "$HERE/stages-tgt.log"

# ---- 5) 핫 백업 복원 ----
if [ "${SKIP_HOT:-0}" != 1 ]; then
  new_target mig-nbr-tgt-hot "-p 18285:8081"
  push_scripts mig-nbr-tgt-hot server env.target /opt/nexus-migration
  for s in 00-preflight 01-install 02-restore; do
    run_in mig-nbr-tgt-hot /opt/nexus-migration "hot-$s" "$s.sh" BACKUP_ID="$HOT_ID"
  done
  docker exec mig-nbr-tgt-hot cat /var/lib/nexus-migration/stages.log > "$HERE/stages-tgt-hot.log"
fi

# ---- 6) 공통 파일 동일 ----
if cmp -s ../source/lib.sh ../server/lib.sh && cmp -s ../source/nexus-inventory.sh ../server/nexus-inventory.sh; then rec common-files-same OK "lib.sh, nexus-inventory.sh"
else rec common-files-same FAIL "source/ 와 server/ 공통 파일이 다름"; fi

# 비밀값 노출 검사(로그·state)
leak=0
for ct in mig-nbr-tgt mig-nbr-srcbk; do
  for v in "$SRC_ADMIN_PASS" "$SRC_PASS" "$AWS_SECRET_ACCESS_KEY" "$USER_INITIAL_PASSWORD"; do
    V="$v" docker exec -e V "$ct" bash -c 'grep -rlF -- "$V" /var/log/nexus-migration /var/lib/nexus-migration* 2>/dev/null' && leak=1
  done
done
grep -lF -- "$SRC_ADMIN_PASS" "$HERE"/last-*.log >/dev/null 2>&1 && leak=1
rec secrets-not-logged "$([ $leak = 0 ] && echo OK || echo FAIL)" "로그·state에서 비밀번호·키 문자열 검색"
say "결과: $RESULTS"
