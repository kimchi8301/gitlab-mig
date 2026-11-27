#!/usr/bin/env bash
# 01r. (TRANSFER_MODE=rsync) 1차 사전 pull: 가동 중인 소스의 blobs/ → $RSYNC_DEST/blobs (SSH, rsync -aHAX --numeric-ids --partial-dir)
# - 여러 번 돌려도 됨(바뀐 파일만). 끊기면 다시 실행 → .rsync-partial 의 받다 만 파일부터 이어받음
# - 병렬: blob store 의 content/vol-* 디렉터리 단위로 RSYNC_PARALLEL 개 동시(기본 4) → 마지막에 blobs/ 전체 1회(나머지·삭제 반영)
# - 대역폭: RSYNC_BWLIMIT(KB/s, 프로세스당. 병렬이면 합계 = 값 × RSYNC_PARALLEL)
# - db 는 받지 않음(가동 중 사본은 정합성 보장 안 됨) → 01s(최종, 소스 중지)에서 받음
# - 02-restore 뒤(대상 Nexus가 data dir 사용 중)에는 실행하지 않음
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/rsync-lib.sh"
init_step 01r-rsync-presync
require_root
if [ -f "$STATE_DIR/restore.done" ] && [ "$(readlink -f "${RSYNC_DEST:-$DATA_DIR}")" = "$(readlink -f "$DATA_DIR")" ]; then
  log "02-restore 완료 상태 → data dir 사용 중이라 받지 않음(건너뜀)"; exit 0
fi
rsync_setup
log "소스 $SRC_SSH_USER@$SRC_SSH_HOST:$SRC_SSH_PORT (게이트 $SRC_SSH_GATE) → $RSYNC_DEST, 병렬 $RSYNC_PARALLEL, bwlimit ${RSYNC_BWLIMIT:-없음}"
[ "$SRC_SSH_GATE" = 1 ] && log "소스 상태: $(gate nexus-status)"
mkdir -p "$RSYNC_DEST/blobs"
t0=$(date +%s)
del=(); [ "$RSYNC_DELETE" = 1 ] && del=(--delete)
if [ "$RSYNC_PARALLEL" -gt 1 ]; then
  # 원격 목록(rsync --list-only 는 게이트·rrsync에서도 허용): blobs/<store>/content/vol-*
  jobs=$(mktemp "$WORK_DIR/jobs.XXXXXX")
  for st in $(timeout 300 rsync "${RSYNC_OPTS[@]}" --no-recursive --dirs --list-only "$(rpath blobs/)" | awk '$1 ~ /^d/ && $NF != "." {print $NF}'); do
    timeout 300 rsync "${RSYNC_OPTS[@]}" --no-recursive --dirs --list-only "$(rpath "blobs/$st/content/")" 2>/dev/null \
      | awk -v s="$st" '$1 ~ /^d/ && $NF ~ /^vol-/ {print "blobs/" s "/content/" $NF}' >> "$jobs" || true
  done
  log "병렬 대상 디렉터리 $(wc -l < "$jobs")개"
  export -f rsync_pull rpath log ts; export SRC_SSH_GATE SRC_SSH_USER SRC_SSH_HOST SRC_DATA_DIR WORK_DIR RSYNC_DEST RSYNC_TIMEOUT STEP_NAME
  # 배열은 export 안 됨 → 옵션을 파일로 넘김
  printf '%s\0' "${RSYNC_OPTS[@]}" "${del[@]}" > "$WORK_DIR/rsync-opts"
  set +e
  xargs -a "$jobs" -P "$RSYNC_PARALLEL" -I{} bash -c '
    mapfile -d "" -t RSYNC_OPTS < "$WORK_DIR/rsync-opts"
    mkdir -p "$RSYNC_DEST/{}" && rsync_pull "{}/" "$RSYNC_DEST/{}/"'
  prc=$?
  set -e
  rm -f "$jobs" "$WORK_DIR/rsync-opts"
  [ "$prc" = 0 ] || die "병렬 pull 일부 실패(rc=$prc) → 다시 실행하면 이어받음"
fi
rsync_pull blobs/ "$RSYNC_DEST/blobs/" "${del[@]}" --exclude='/*/content/tmp/' || die "pull 실패 → 다시 실행하면 이어받음(.rsync-partial)"
sec=$(( $(date +%s) - t0 ))
# 소유자는 --numeric-ids 로 소스 uid 그대로 둠(다음 pull 때 소유자 차이로 다시 쓰지 않게). 02-restore 가 nexus 로 바꿈
printf 'PRESYNC_AT=%s\nPRESYNC_SEC=%s\n' "$(date -Is)" "$sec" > "$STATE_DIR/rsync-presync.last"
log "사전 pull 완료 (${sec}s): $(du -sh "$RSYNC_DEST/blobs" | cut -f1), $(find "$RSYNC_DEST/blobs" -type f | wc -l)개 파일. 컷오버는 ./01s-rsync-final.sh"
