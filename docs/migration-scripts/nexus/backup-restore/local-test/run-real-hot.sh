#!/usr/bin/env bash
# 로컬 검증: 실제 온프렘 구성에서 핫 백업(리허설용, HOT_BLOBS=s3sync) → 대상 3.18.1 복원
#  - run-real.sh 가 먼저 돌아 mig-nbr-onprem(실제 db + 시드)·S3 버킷이 있어야 함
#  - 온프렘에 없는 "Admin - Export databases for backup" 태스크를 UI 내부 RPC로 1회 생성(운영도 UI로 1회 생성 = 소스 예외 변경)
#  - 소스 11(HOT_BLOBS=s3sync) → 20 업로드 → 대상 mig-nbr-tgt-realhot(18290) 00·01·02
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"
HERE=$(pwd)
say() { echo "[$(date '+%H:%M:%S')] [run-real-hot] $*"; }
set -a; . ./.secrets.env; set +a
export NEXUS_ADMIN_PASS=$SRC_ADMIN_PASS SRC_PASS=$SRC_ADMIN_PASS TASK_PASS=$SRC_ADMIN_PASS P=$SRC_ADMIN_PASS   # 비밀값은 argv 에 넣지 않음(-e 이름만)
SRC=mig-nbr-onprem; TGT=mig-nbr-tgt-realhot; SB=/BACKUP/nexus-migration-scripts
RESULTS="$HERE/results-real-hot.tsv"; : > "$RESULTS"
rec() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" | tee -a "$RESULTS"; }
run_in() {
  local ct=$1 dir=$2 name=$3 s=$4 t0 rc; shift 4
  local extra=(); for kv in "$@"; do extra+=(-e "$kv"); done
  t0=$(date +%s)
  if timeout "${STEP_TIMEOUT:-3600}" docker exec -e SRC_PASS -e TASK_PASS -e NEXUS_ADMIN_PASS -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY \
       "${extra[@]}" "$ct" bash "$dir/$s" > "$HERE/last-realhot-$name.log" 2>&1; then rc=OK; else rc=FAIL; fi
  rec "$name" "$rc" "$(( $(date +%s) - t0 ))s"
  grep -E 'WARN|ERROR|FAIL|불일치' "$HERE/last-realhot-$name.log" | head -6 | sed 's/^/    /' || true
  [ "$rc" = OK ] || { say "실패: $name → last-realhot-$name.log"; exit 1; }
}
docker exec $SRC bash -c 'mkdir -p /BACKUP/nexus-migration/db-export && chown unexs:unexs /BACKUP/nexus-migration/db-export'
# 태스크 1회 생성(이미 있으면 건너뜀)
docker exec -e P $SRC bash -c '
A=$(mktemp); chmod 600 $A; printf "user = \"admin:%s\"\n" "$P" > $A
if curl -s -K $A localhost:8081/service/rest/v1/tasks?type=db.backup | jq -e ".items[]|select(.name==\"migration-db-export\")" >/dev/null; then echo "태스크 있음"
else
  d="{\"action\":\"coreui_Task\",\"method\":\"create\",\"type\":\"rpc\",\"tid\":1,\"data\":[{\"enabled\":true,\"name\":\"migration-db-export\",\"typeId\":\"db.backup\",\"notificationCondition\":\"FAILURE\",\"schedule\":\"manual\",\"properties\":{\"location\":\"/BACKUP/nexus-migration/db-export\"}}]}"
  curl -s -K $A -H "Content-Type: application/json" -H "X-Nexus-UI: true" -d "$d" localhost:8081/service/extdirect | jq -c ".result.success"
fi; rm -f $A'
HOT_ID="$(date +%Y%m%d-%H%M%S)-hot"
docker cp ../source/. $SRC:$SB/ >/dev/null; docker cp env.source-real $SRC:$SB/env >/dev/null; docker exec $SRC bash -c "chmod 600 $SB/env; chmod 755 $SB/*.sh"
run_in $SRC $SB src-11-hot-backup 11-hot-backup.sh BACKUP_ID="$HOT_ID" HOT_BLOBS=s3sync TASK_USER=admin \
  HOT_TASK_NAME=migration-db-export HOT_EXPORT_DIR=/BACKUP/nexus-migration/db-export
run_in $SRC $SB src-20-upload-hot 20-upload.sh BACKUP_ID="$HOT_ID"
rec src-up-during-hot "$( [ "$(docker exec $SRC curl -s -o /dev/null -w '%{http_code}' http://localhost:8081/service/rest/v1/status)" = 200 ] && echo OK || echo FAIL)" "핫 백업 중 무중단"

docker rm -f $TGT >/dev/null 2>&1 || true
docker run -d --name $TGT --hostname $TGT --network mig-nbr-net -p 18290:8081 \
  --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock local/mig-nexus-rocky95:1 >/dev/null
sleep 5
docker exec $TGT mkdir -p /opt/mig-cache /opt/nexus-migration
for f in cache/nexus-3.18.1-01-unix.tar.gz cache/awscli-exe-linux-x86_64.zip; do docker cp "$f" $TGT:/opt/mig-cache/ >/dev/null; done
docker cp ../server/. $TGT:/opt/nexus-migration/ >/dev/null; docker cp env.target-real $TGT:/opt/nexus-migration/env >/dev/null
docker exec $TGT bash -c 'chmod 600 /opt/nexus-migration/env; chmod 755 /opt/nexus-migration/*.sh'
for s in 00-preflight 01-install 02-restore; do run_in $TGT /opt/nexus-migration "$s" "$s.sh" BACKUP_ID="$HOT_ID"; done
say "결과: $RESULTS"
