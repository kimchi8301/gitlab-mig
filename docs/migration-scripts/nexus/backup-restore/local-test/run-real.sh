#!/usr/bin/env bash
# 로컬 검증: 실제 온프렘 구성(oprem-참고 설치본·db) 기준 전체 흐름 (S3 2단계 동기화, H2)
#  1) 온프렘 모사 mig-nbr-onprem(onprem-emu.sh) + hosted blob 시드(seed-real.sh base)
#  2) 소스(모사 안에서 실행): 00 수치·배치 확인 → 12 사전 동기화(가동 중) → 변경분 시드(diff) → 12 재실행(차분)
#  3) 대상 mig-nbr-tgt-real: 00 → 01 → 01b(blob 미리 받기)
#  4) 소스 13 최종 동기화(중지 → 메타 tar + blob 차분 → 재기동 → 업로드)
#  5) 대상 02(3.18.1 복원) → [실험] 3.98.1을 OrientDB data에 바로 기동 → 03 → 04 → 05 → 07, docker 커넥터 포트 확인
#  6) 소스 무변경(설치본·etc·keystores sha256), 비밀값 노출 검사
# 사용: ./run-real.sh  (KEEP_TARGET=1: 대상 재생성 안 함, SKIP_SOURCE=1: 1·2·4 생략)
#  S3 접두사는 backup-restore/onprem (run-all.sh 의 backup-restore/source 와 분리)
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"
HERE=$(pwd)
say() { echo "[$(date '+%H:%M:%S')] [run-real] $*"; }
set -a; . ./.secrets.env; set +a
export NEXUS_ADMIN_PASS=$SRC_ADMIN_PASS SRC_PASS=$SRC_ADMIN_PASS P=$SRC_ADMIN_PASS   # 비밀값은 argv 에 넣지 않음(-e 이름만)
F398=../../local-test/cache/nexus-3.98.1-01-linux-x86_64.tar.gz
[ -f "$F398" ] || F398=cache/nexus-3.98.1-01-linux-x86_64.tar.gz
SRC=mig-nbr-onprem; TGT=mig-nbr-tgt-real
RESULTS="${RESULTS_FILE:-$HERE/results-real.tsv}"; [ "${KEEP_RESULTS:-0}" = 1 ] || : > "$RESULTS"
rec() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" | tee -a "$RESULTS"; }
run_in() { # $1=컨테이너 $2=폴더 $3=결과 이름 $4=스크립트 [K=V...]
  local ct=$1 dir=$2 name=$3 s=$4 t0 rc; shift 4
  local extra=(); for kv in "$@"; do extra+=(-e "$kv"); done
  t0=$(date +%s)
  if timeout "${STEP_TIMEOUT:-3600}" docker exec -e SRC_PASS -e NEXUS_ADMIN_PASS -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY \
       "${extra[@]}" "$ct" bash "$dir/$s" > "$HERE/last-real-$name.log" 2>&1; then rc=OK; else rc=FAIL; fi
  rec "$name" "$rc" "$(( $(date +%s) - t0 ))s"
  grep -E 'WARN|ERROR|FAIL|불일치' "$HERE/last-real-$name.log" | grep -v 'is missing from the source' | head -6 | sed 's/^/    /' || true
  [ "$rc" = OK ] || { say "실패: $name → last-real-$name.log"; exit 1; }
}
push() { # $1=컨테이너 $2=폴더 $3=env $4=경로
  docker exec "$1" mkdir -p "$4"; docker cp "../$2/." "$1:$4/" >/dev/null; docker cp "$3" "$1:$4/env" >/dev/null
  docker exec "$1" bash -c "chmod 600 $4/env; chmod 755 $4/*.sh"
}
seed() { # $1=base|diff
  docker exec mig-nbr-tools mkdir -p /work/images
  docker exec mig-nbr-tools test -f /work/images/curl.tar || docker cp ../../local-test/cache/curl.tar mig-nbr-tools:/work/images/curl.tar >/dev/null
  docker cp seed-real.sh mig-nbr-tools:/work/seed-real.sh >/dev/null
  timeout 900 docker exec -e SRC_ADMIN_PASS -e SEED_STAGE="$1" mig-nbr-tools bash /work/seed-real.sh | sed 's/^/    /'
}
src_hash() { docker exec $SRC bash -c 'cd /APP/UNEXS/nexus-3.18.1-01 && find bin etc -type f -exec sha256sum {} + | sort; cd /DATA/UNEXS/sonatype-work/nexus3 && find etc keystores -type f -exec sha256sum {} + | sort'; }

# ---- 1·2) 소스 ----
SB=/BACKUP/nexus-migration-scripts
if [ "${SKIP_SOURCE:-0}" != 1 ]; then
  timeout 1800 ./onprem-emu.sh
  docker exec mig-nbr-s3 true
  timeout 120 docker exec -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY mig-nbr-tools sh -c \
    'a="aws --endpoint-url http://mig-nbr-s3:7070 --region us-east-1"; $a s3 ls s3://nexus-migration >/dev/null 2>&1 || $a s3 mb s3://nexus-migration'
  say "blob 시드(base)"; seed base
  push $SRC source env.source-real $SB
  src_hash > "$HERE/.real-src-before"
  run_in $SRC $SB src-00-inventory 00-inventory.sh
  run_in $SRC $SB src-12-presync 12-presync.sh
  say "사전 동기화 뒤 변경분(diff)"; seed diff
  run_in $SRC $SB src-12-presync-2 12-presync.sh
fi

# ---- 3) 대상 준비 ----
if [ "${KEEP_TARGET:-0}" != 1 ]; then
  docker rm -f $TGT >/dev/null 2>&1 || true
  docker run -d --name $TGT --hostname $TGT --network mig-nbr-net -p 18288:8081 -p 18289:8080 \
    --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock local/mig-nexus-rocky95:1 >/dev/null
  sleep 5
  docker exec $TGT mkdir -p /opt/mig-cache
  for f in cache/nexus-3.18.1-01-unix.tar.gz cache/nexus-3.70.5-02-java8-unix.tar.gz cache/nexus-db-migrator-3.70.5-02.jar \
           cache/awscli-exe-linux-x86_64.zip "$F398"; do docker cp "$f" $TGT:/opt/mig-cache/ >/dev/null; done
fi
push $TGT server env.target-real /opt/nexus-migration
run_in $TGT /opt/nexus-migration 00-preflight 00-preflight.sh
run_in $TGT /opt/nexus-migration 01-install 01-install.sh
run_in $TGT /opt/nexus-migration 01b-prefetch-blobs 01b-prefetch-blobs.sh

# ---- 4) 컷오버: 소스 최종 동기화 ----
if [ "${SKIP_SOURCE:-0}" != 1 ]; then
  say "마지막 사전 동기화 뒤 변경분(diff) → 13 최종 동기화로만 넘어가야 함"; seed diff
  LATE=$(docker exec mig-nbr-tools cat /work/seed-real-diff.id)
  run_in $SRC $SB src-13-final-sync 13-final-sync.sh
  src_hash > "$HERE/.real-src-after"
  if cmp -s "$HERE/.real-src-before" "$HERE/.real-src-after"; then rec source-config-unchanged OK "설치본 bin·etc + data etc·keystores sha256 동일"
  else rec source-config-unchanged FAIL "$(diff "$HERE/.real-src-before" "$HERE/.real-src-after" | grep '^[<>]' | head -3 | tr '\n' ' ')"; fi
  rm -f "$HERE/.real-src-before" "$HERE/.real-src-after"
  rec source-up "$( [ "$(docker exec $SRC curl -s -o /dev/null -w '%{http_code}' http://localhost:8081/service/rest/v1/status)" = 200 ] && echo OK || echo FAIL)" "최종 동기화 뒤 소스 재기동"
fi

# ---- 5) 대상 복원·업그레이드 ----
run_in $TGT /opt/nexus-migration 02-restore 02-restore.sh

# [실험] 복원 data(OrientDB)에 3.98.1을 바로 기동하면? (설치·중간 단계 없이 "sh 기동만"으로 되는지)
if ! docker container inspect mig-nbr-exp398 >/dev/null 2>&1; then
  docker volume rm mig-nbr-exp398 >/dev/null 2>&1 || true; docker volume create mig-nbr-exp398 >/dev/null
  docker exec $TGT tar -C /data/nexus --exclude=./blobs --exclude=./log --exclude=./tmp -cf - . \
    | docker run -i --rm -v mig-nbr-exp398:/nexus-data rockylinux/rockylinux:9.5 bash -c 'tar -xf - -C /nexus-data && mkdir -p /nexus-data/blobs && chown -R 200:200 /nexus-data'
  docker run -d --name mig-nbr-exp398 --network mig-nbr-net -v mig-nbr-exp398:/nexus-data \
    -e INSTALL4J_ADD_VM_PARAMS="-Xms1g -Xmx1g -XX:MaxDirectMemorySize=1g" sonatype/nexus3:3.98.1 >/dev/null
fi
st=""; for i in $(seq 1 36); do
  sleep 5
  [ "$(docker container inspect -f "{{.State.Running}}" mig-nbr-exp398)" = true ] || { st=exited; break; }
  [ "$(docker exec mig-nbr-exp398 curl -s -o /dev/null -w '%{http_code}' http://localhost:8081/service/rest/v1/status 2>/dev/null)" = 200 ] && { st=up; break; }
done
msg=$(docker logs mig-nbr-exp398 2>&1 | grep -iE 'orient|unsupported|upgrade|migrat|ERROR' | grep -v DEBUG | head -3 | cut -c1-220 | tr '\n' ' ')
rec exp-398-direct-on-orientdb "$( [ "$st" = up ] && echo "UNEXPECTED-UP" || echo "OK(기동 불가 확인)")" "${st:-timeout}: $msg"
docker stop mig-nbr-exp398 >/dev/null 2>&1 || true

for s in 03-upgrade-mid 04-db-migrate 05-upgrade-final 06-db-postgres 07-verify; do
  run_in $TGT /opt/nexus-migration "$s" "$s.sh"
done
docker exec $TGT cat /var/lib/nexus-migration/verify/final-checks.tsv | sed 's/^/    /'

# docker 커넥터(DB에 저장된 포트가 3.98.1에서도 열리는지) + hosted pull
ports=$(docker exec $TGT bash -c 'for p in 8080 8090 8091 8092 8093; do c=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 http://localhost:$p/v2/); [ "$c" != 000 ] && printf "%s:%s " $p $c; done; true')
rec docker-connector-ports "$( [ "$(wc -w <<<"$ports")" = 5 ] && echo OK || echo FAIL)" "포트:/v2/ 응답 $ports(온프렘 DB의 커넥터 5개)"
LATE=${LATE:-$(docker exec mig-nbr-tools cat /work/seed-real-diff.id)}
code=$(docker exec -e P -e T="v2-$LATE" $TGT bash -c 'curl -s -o /dev/null -w "%{http_code}" -u "admin:$P" -H "Accept: application/vnd.docker.distribution.manifest.v2+json" "http://localhost:8080/v2/ktng/curl/manifests/$T"')
rec docker-pull-hosted "$( [ "$code" = 200 ] && echo OK || echo FAIL)" "docker-registry(8080) ktng/curl:v2-$LATE(마지막 사전 동기화 뒤 push) manifest HTTP $code"
o=$(docker exec -e P -e V="1.2.$LATE" $TGT bash -c 'curl -s -o /tmp/l.jar -w "%{http_code}" -u "admin:$P" "http://localhost:8081/repository/maven-releases/com/ktng/mig/demo-lib/$V/demo-lib-$V.jar"; echo " $(sha1sum /tmp/l.jar | cut -c1-12)"; rm -f /tmp/l.jar')
rec late-change-maven "$( [ "${o%% *}" = 200 ] && echo OK || echo FAIL)" "demo-lib 1.2.$LATE(마지막 사전 동기화 뒤 업로드) HTTP $o"
docker exec $TGT cat /var/lib/nexus-migration/stages.log > "$HERE/stages-tgt-real.log"
docker exec $SRC bash -c 'cat /BACKUP/nexus-migration/state/stages.log 2>/dev/null' > "$HERE/stages-src-real.log" || true

# ---- 6) 비밀값 노출 ----
leak=0
for ct in $TGT $SRC; do
  for v in "$SRC_ADMIN_PASS" "$AWS_SECRET_ACCESS_KEY"; do
    V="$v" docker exec -e V "$ct" bash -c 'grep -rlF -- "$V" /var/log/nexus-migration /var/lib/nexus-migration /BACKUP/nexus-migration/log /BACKUP/nexus-migration/state 2>/dev/null' && leak=1
  done
done
grep -lF -- "$SRC_ADMIN_PASS" "$HERE"/last-real-*.log >/dev/null 2>&1 && leak=1
rec secrets-not-logged "$([ $leak = 0 ] && echo OK || echo FAIL)" "로그·state에서 비밀번호·키 문자열 검색"
say "결과: $RESULTS"
