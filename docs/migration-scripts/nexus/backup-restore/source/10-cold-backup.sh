#!/usr/bin/env bash
# 10. 콜드 백업(컷오버 기본): 수치 수집 → [승인] 서비스 중지 → data dir tar + sha256 → 재기동
# - 쓰기가 멈춘 상태의 db·blobs·etc·keystores를 한 번에 떠서 정합성이 가장 높음
# - 소스는 읽기만 함(tar). 실패해도 EXIT 훅이 서비스를 다시 올림
# - 재실행: BACKUP_ID를 지정했고 이미 끝났으면 건너뜀. 지정 안 하면 새 백업을 만듦
# 결과: $BACKUP_DIR/<BACKUP_ID>/{nexus-data.tar[.gz], extra-*.tar, inventory.tar, MANIFEST, SHA256SUMS}
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/src-layout.sh"
init_step 10-cold-backup
require_cmds curl jq tar sha256sum
require_vars SRC_URL BACKUP_DIR
src_layout   # SRC_DATA_DIR·중지/기동 명령 비우면 설치본 설정에서 찾음
: "${BACKUP_ID:=$(date +%Y%m%d-%H%M%S)-cold}" "${BACKUP_COMPRESS:=none}" "${STOP_WAIT:=600}" "${START_WAIT:=900}"
: "${BACKUP_EXCLUDES:=tmp cache log backup-export}"
skip_if_done "backup-$BACKUP_ID"
B="$BACKUP_DIR/$BACKUP_ID"; mkdir -p "$B"; chmod 700 "$B"
echo "$BACKUP_ID" > "$STATE_DIR/last-backup-id"

# 디스크: data dir 크기 이상 여유 필요
need=$(du -sk "$SRC_DATA_DIR" | cut -f1); free=$(df -Pk "$B" | awk 'NR==2{print $4}')
log "data dir $((need/1024))MB, 백업 디스크 여유 $((free/1024))MB"
[ "$free" -gt "$need" ] || die "백업 디스크 여유 부족"

# 1) 기동 중 수치 수집 (쓰기 중지 상태라면 백업 내용과 같음)
if [ "${SKIP_INVENTORY:-0}" != 1 ]; then
  require_vars SRC_USER SRC_PASS
  INV_URL=$SRC_URL INV_USER=$SRC_USER INV_PASS=$SRC_PASS timeout 7200 bash "$SCRIPT_DIR/nexus-inventory.sh" "$B/inventory" | sed 's/^/  /'
  src_ver=$(cat "$B/inventory/version.txt")
else
  warn "SKIP_INVENTORY=1 → 대상 수치 비교 불가"; src_ver=unknown
fi

# 2) 중지 (되돌리기 어려운 지점: 서비스 중단)
confirm "소스 Nexus 중지 후 콜드 백업 ($SRC_URL, 예상 중단: tar 시간). 쓰기 중지·Jenkins 잡 중지 확인했는가?"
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

# 3) tar (data dir 전체, 재생성되는 디렉터리 제외) + data dir 밖 blob store
ex=(); for d in $BACKUP_EXCLUDES; do ex+=(--exclude="./$d"); done
z=""; ext=tar; [ "$BACKUP_COMPRESS" = gzip ] && { z=z; ext=tar.gz; }
log "tar: $SRC_DATA_DIR → $B/nexus-data.$ext (제외: $BACKUP_EXCLUDES)"
timeout "${TAR_TIMEOUT:-21600}" tar -C "$SRC_DATA_DIR" --numeric-owner "${ex[@]}" -c${z}f "$B/nexus-data.$ext" .
i=0
for d in ${SRC_EXTRA_DIRS:-}; do
  i=$((i+1)); log "tar(추가 blob 경로): $d → extra-$i.$ext"
  timeout "${TAR_TIMEOUT:-21600}" tar -C / --numeric-owner -c${z}f "$B/extra-$i.$ext" "${d#/}"
done
down=$(( $(date +%s) - t0 ))

# 4) 재기동 (EXIT 훅과 같은 함수)
restart_source
downtime=$(( $(date +%s) - t0 ))
log "서비스 중단 시간: ${downtime}s (tar ${down}s)"

# 5) 메타데이터·체크섬
[ -d "$B/inventory" ] && { tar -C "$B" -cf "$B/inventory.tar" inventory; rm -rf "$B/inventory"; }
{
  echo "BACKUP_ID=$BACKUP_ID"; echo "MODE=cold"; echo "SOURCE_VERSION=$src_ver"
  echo "SOURCE_DATA_DIR=$SRC_DATA_DIR"; echo "EXTRA_DIRS=${SRC_EXTRA_DIRS:-}"; echo "CREATED=$(date -Is)"
  echo "TAR_SEC=$down"; echo "DOWNTIME_SEC=$downtime"
} > "$B/MANIFEST"
log "sha256 계산"
(cd "$B" && timeout 7200 sha256sum $(ls | grep -v '^SHA256SUMS$') > SHA256SUMS)
sed 's/^/  /' "$B/SHA256SUMS"
log "백업 완료: $B ($(du -sh "$B" | cut -f1)). 다음: ./20-upload.sh (aws cli 없으면 점프 서버에서)"
mark_done "backup-$BACKUP_ID"
