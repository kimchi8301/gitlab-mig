#!/usr/bin/env bash
# 13. 최종 동기화(컷오버): 수치 수집 → [승인] 서비스 중지 → db·etc·keystores 등(blob 제외) tar + blob 차분 S3 동기화 → 재기동
#     → 메타 파일 sha256 → S3 업로드(20-upload.sh 재사용, LATEST 갱신)
# - 12(사전 동기화)를 먼저 돌려 두면 중단 시간 = 중지 + 메타 tar + blob 차분 동기화 + 재기동
# - 메타 tar는 blob을 빼서 작음(실제 온프렘 db 660M + elasticsearch 등) → /BACKUP 여유로 충분
# - blob 파일 목록(경로·크기)을 중지 상태에서 떠서 대상이 내려받은 뒤 같은지 비교함
# - 실패해도 EXIT 훅이 소스를 다시 올림. 소스는 읽기만 함(tar, find, S3 업로드)
# 결과(S3 <BACKUP_ID>/): nexus-meta.tar, blobs-files.tsv, extra-<n>-files.tsv, inventory.tar, MANIFEST, SHA256SUMS
#       + sync/blobs/, sync/extra-<n>/ (12와 같은 위치)
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/src-layout.sh"
init_step 13-final-sync
require_cmds curl jq tar sha256sum find
require_vars SRC_URL S3_BUCKET BACKUP_DIR
src_layout
command -v aws >/dev/null 2>&1 || die "aws cli 없음 → 12-presync.sh 주석의 사용자 경로 설치 참고"
s3_tuning
: "${BACKUP_ID:=$(date +%Y%m%d-%H%M%S)-final}" "${STOP_WAIT:=600}" "${START_WAIT:=900}" "${S3_TIMEOUT:=86400}"
: "${BACKUP_EXCLUDES:=tmp cache log backup-export}"
export S3_TIMEOUT
skip_if_done "backup-$BACKUP_ID"
B="$BACKUP_DIR/$BACKUP_ID"; mkdir -p "$B"; chmod 700 "$B"
echo "$BACKUP_ID" > "$STATE_DIR/last-backup-id"
[ -f "$STATE_DIR/presync.last" ] && log "사전 동기화: $(tr '\n' ' ' < "$STATE_DIR/presync.last")" \
  || warn "사전 동기화(12) 기록 없음 → blob 전체가 중단 시간 안에 올라감"

# 디스크: blob 제외 크기 이상 여유
need=$(du -sk --exclude=blobs "$SRC_DATA_DIR" | cut -f1); free=$(df -Pk "$B" | awk 'NR==2{print $4}')
log "data dir(blob 제외) $((need/1024))MB, $BACKUP_DIR 여유 $((free/1024))MB"
[ "$free" -gt "$need" ] || die "$BACKUP_DIR 여유 부족"

# 1) 기동 중 수치 수집 (쓰기 중지 상태여야 백업 내용과 같음)
if [ "${SKIP_INVENTORY:-0}" != 1 ]; then
  require_vars SRC_USER SRC_PASS
  INV_URL=$SRC_URL INV_USER=$SRC_USER INV_PASS=$SRC_PASS timeout 7200 bash "$SCRIPT_DIR/nexus-inventory.sh" "$B/inventory" | sed 's/^/  /'
  src_ver=$(cat "$B/inventory/version.txt")
else
  warn "SKIP_INVENTORY=1 → 대상 수치 비교 불가"; src_ver=unknown
fi

# 2) 중지 (되돌리기 어려운 지점: 서비스 중단)
confirm "소스 Nexus 중지 후 최종 동기화 ($SRC_URL, 예상 중단: 메타 tar + blob 차분). 쓰기 중지·Jenkins 잡 중지 확인했는가?"
STOPPED=0
restart_source() {
  [ "$STOPPED" = 1 ] || return 0
  log "소스 재기동: $NEXUS_START_CMD"
  timeout 300 bash -c "$NEXUS_START_CMD" || { echo "ERROR: 재기동 명령 실패 → 수동 기동 필요" >&2; return 1; }
  local t=0
  until [ "$(http_code "$SRC_URL/service/rest/v1/status")" = 200 ]; do
    sleep 5; t=$((t+5)); [ "$t" -lt "$START_WAIT" ] || { echo "ERROR: 재기동 ${START_WAIT}s 초과 → 수동 확인 필요" >&2; return 1; }
  done
  log "소스 재기동 완료 (${t}s)"; STOPPED=0
}
ON_EXIT_HOOK=restart_source
t0=$(date +%s)
log "중지: $NEXUS_STOP_CMD"
STOPPED=1
timeout "$STOP_WAIT" bash -c "$NEXUS_STOP_CMD"
t=0
while [ "$(http_code "$SRC_URL/service/rest/v1/status")" != 000 ] || pgrep -f 'org.sonatype.nexus.karaf.NexusMain' >/dev/null 2>&1; do
  sleep 3; t=$((t+3)); [ "$t" -lt "$STOP_WAIT" ] || die "중지 ${STOP_WAIT}s 초과"
done
log "중지 확인 (${t}s)"

# 3) 메타 tar (blob·재생성 디렉터리 제외)
ex=(--exclude=./blobs); for d in $BACKUP_EXCLUDES; do ex+=(--exclude="./$d"); done
t1=$(date +%s)
timeout "${TAR_TIMEOUT:-21600}" tar -C "$SRC_DATA_DIR" --numeric-owner "${ex[@]}" -cf "$B/nexus-meta.tar" .
log "메타 tar: $(du -sh "$B/nexus-meta.tar" | cut -f1) ($(( $(date +%s) - t1 ))s, 제외: blobs $BACKUP_EXCLUDES)"

# 4) blob 차분 동기화 + 파일 목록 (중지 상태)
t2=$(date +%s)
file_list "$SRC_DATA_DIR/blobs" > "$B/blobs-files.tsv"
sync_up "$SRC_DATA_DIR/blobs" sync/blobs
i=0
for d in ${SRC_EXTRA_DIRS:-}; do i=$((i+1)); file_list "$d" > "$B/extra-$i-files.tsv"; sync_up "$d" "sync/extra-$i"; done
sync_sec=$(( $(date +%s) - t2 ))
log "blob: $(wc -l < "$B/blobs-files.tsv")개 파일, $(awk -F'\t' '{s+=$2} END{printf "%.1f", s/1024/1024/1024}' "$B/blobs-files.tsv")GiB, 차분 동기화 ${sync_sec}s"

# 5) 재기동
restart_source
downtime=$(( $(date +%s) - t0 ))
log "서비스 중단 시간: ${downtime}s (차분 동기화 ${sync_sec}s)"

# 6) 메타데이터·체크섬 → 업로드
[ -d "$B/inventory" ] && { tar -C "$B" -cf "$B/inventory.tar" inventory; rm -rf "$B/inventory"; }
{
  echo "BACKUP_ID=$BACKUP_ID"; echo "MODE=s3sync"; echo "SOURCE_VERSION=$src_ver"
  echo "SOURCE_DATA_DIR=$SRC_DATA_DIR"; echo "EXTRA_DIRS=${SRC_EXTRA_DIRS:-}"; echo "BLOBS_S3=sync/blobs"
  echo "CREATED=$(date -Is)"; echo "SYNC_SEC=$sync_sec"; echo "DOWNTIME_SEC=$downtime"
} > "$B/MANIFEST"
(cd "$B" && timeout 7200 sha256sum $(ls | grep -v '^SHA256SUMS$') > SHA256SUMS)
sed 's/^/  /' "$B/SHA256SUMS"
mark_done "backup-$BACKUP_ID"
log "메타 업로드(20-upload.sh)"
BACKUP_ID=$BACKUP_ID bash "$SCRIPT_DIR/20-upload.sh"
log "최종 동기화 완료: $(s3_uri "$BACKUP_ID/"). 대상: BACKUP_ID=$BACKUP_ID ./02-restore.sh"
