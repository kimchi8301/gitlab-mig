#!/usr/bin/env bash
# 01s. (TRANSFER_MODE=rsync) 최종 pull(컷오버): 소스 수치(REST, 선택) → [승인] 소스 중지(게이트 nexus-stop)
#      → 소스 파일 목록(경로·크기) → data dir 전체 차분 pull(db·etc·keystores·blobs…) → 대상 목록 비교 → 소스 재기동
# - 01r 를 먼저 돌려 두면 중단 시간 = 중지 + 목록 + 차분 pull + 재기동
# - 삭제 반영: RSYNC_DELETE=1(기본) → 소스에 없는 파일은 대상에서도 지움(01r 이후 compact·삭제분). 0이면 남김(목록 비교는 실패할 수 있음)
# - 소스 중지·기동: 게이트(SRC_REMOTE_STOP=1, 기본). 0이면 운영자가 소스에서 직접 중지한 뒤 실행하고, 끝나면 직접 기동
# - 실패해도 EXIT 훅이 소스를 다시 올림(SRC_REMOTE_STOP=1일 때)
# 결과: $RSYNC_WORK/<BACKUP_ID>/{MANIFEST, source-files.tsv, inventory.tar}, $STATE_DIR/rsync-id → 02-restore 가 로컬 경로로 복원
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/rsync-lib.sh"
init_step 01s-rsync-final
require_root
if [ -f "$STATE_DIR/restore.done" ] && [ "$FORCE" != 1 ]; then log "02-restore 완료 상태 → 건너뜀(다시 받으려면 FORCE=1, 대상 data dir을 덮어씀)"; exit 0; fi
rsync_setup
: "${BACKUP_ID:=$(date +%Y%m%d-%H%M%S)-rsync}" "${SRC_REMOTE_STOP:=1}"
skip_if_done "rsync-final-$BACKUP_ID"
W="$RSYNC_WORK/$BACKUP_ID"; mkdir -p "$W"
[ -f "$STATE_DIR/rsync-presync.last" ] && log "사전 pull: $(tr '\n' ' ' < "$STATE_DIR/rsync-presync.last")" || warn "사전 pull(01r) 기록 없음 → blob 전체가 중단 시간 안에 넘어옴"
src_ver=$(gate version 2>/dev/null || true)
log "소스 버전: ${src_ver:-확인 불가}"

# 1) 수치(소스 기동 중, 쓰기 중지 상태). 대상에서 소스 REST(SRC_URL)에 닿을 때만
if [ -n "${SRC_URL:-}" ] && [ -n "${SRC_PASS:-}" ]; then
  INV_URL=$SRC_URL INV_USER=${SRC_USER:-admin} INV_PASS=$SRC_PASS timeout 7200 bash "$SCRIPT_DIR/nexus-inventory.sh" "$W/inventory" | sed 's/^/  /'
  [ -n "$src_ver" ] || src_ver=$(cat "$W/inventory/version.txt")
  tar -C "$W" -cf "$W/inventory.tar" inventory; rm -rf "$W/inventory"
else
  warn "SRC_URL·SRC_PASS 없음 → 소스 수치 없이 진행(02 수치 비교 생략)"
fi

# 2) 중지 (되돌리기 어려운 지점: 서비스 중단)
confirm "소스 Nexus 중지 후 최종 rsync pull ($SRC_SSH_HOST). 쓰기 중지·Jenkins 잡 중지 확인했는가?"
STOPPED=0
restart_source() {
  [ "$STOPPED" = 1 ] || return 0
  log "소스 재기동(게이트 nexus-start)"
  gate nexus-start | sed 's/^/  /' || { echo "ERROR: 소스 재기동 실패 → 소스에서 수동 기동 필요" >&2; return 1; }
  STOPPED=0
}
t0=$(date +%s)
if [ "$SRC_REMOTE_STOP" = 1 ]; then
  ON_EXIT_HOOK=restart_source; STOPPED=1
  log "소스 중지: $(gate nexus-stop)"
else
  [ "$(gate nexus-status 2>/dev/null || echo stopped)" = stopped ] || die "SRC_REMOTE_STOP=0 인데 소스가 아직 기동 중 → 소스에서 먼저 중지"
fi

# 3) 소스 목록 → 차분 pull → 비교
gate filelist | filter_list > "$W/source-files.tsv"
log "소스 목록: $(wc -l < "$W/source-files.tsv")개 파일, $(awk -F'\t' '{s+=$2} END{printf "%.1f", s/1024/1024/1024}' "$W/source-files.tsv")GiB"
del=(); [ "$RSYNC_DELETE" = 1 ] && del=(--delete)
t1=$(date +%s)
rsync_pull "" "$RSYNC_DEST/" "${del[@]}" "${RSYNC_EX[@]}" || die "최종 pull 실패 → 다시 실행(같은 BACKUP_ID, 이어받음)"
pull_sec=$(( $(date +%s) - t1 ))
local_list "$RSYNC_DEST" > "$W/target-files.tsv"
if cmp -s "$W/source-files.tsv" "$W/target-files.tsv"; then log "목록 일치: $(wc -l < "$W/target-files.tsv")개 (pull ${pull_sec}s)"
else diff "$W/source-files.tsv" "$W/target-files.tsv" | grep '^[<>]' | head -5 | sed 's/^/  /'; die "소스·대상 목록 불일치(RSYNC_DELETE=$RSYNC_DELETE)"; fi

# 4) 재기동
if [ "$SRC_REMOTE_STOP" = 1 ]; then restart_source; else log "SRC_REMOTE_STOP=0 → 소스는 운영자가 직접 기동"; fi
downtime=$(( $(date +%s) - t0 ))
log "서비스 중단 시간: ${downtime}s (차분 pull ${pull_sec}s)"
{
  echo "BACKUP_ID=$BACKUP_ID"; echo "MODE=rsync"; echo "SOURCE_VERSION=${src_ver:-unknown}"
  echo "SOURCE_HOST=$SRC_SSH_HOST"; echo "RSYNC_DEST=$RSYNC_DEST"; echo "CREATED=$(date -Is)"
  echo "PULL_SEC=$pull_sec"; echo "DOWNTIME_SEC=$downtime"
} > "$W/MANIFEST"
echo "$BACKUP_ID" > "$STATE_DIR/rsync-id"
mark_done "rsync-final-$BACKUP_ID"
log "최종 pull 완료. 권장: 지금 data EBS 스냅샷(재사용·롤백용) → aws ec2 create-snapshot --volume-id <data 볼륨> --description \"nexus $BACKUP_ID rsync\" --tag-specifications 'ResourceType=snapshot,Tags=[{Key=Name,Value=nexus-$BACKUP_ID}]'"
log "다음: ./02-restore.sh (TRANSFER_MODE=rsync, S3 없이 로컬 경로)"
