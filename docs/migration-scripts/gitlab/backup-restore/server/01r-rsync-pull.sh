#!/usr/bin/env bash
# [대상] (TRANSFER_MODE=rsync) 백업 묶음 pull: 소스 <EXPORT_DIR>/<BACKUP_ID>/ → <STAGE_DIR>/.mig-<BACKUP_ID>/
#  - SSH로 소스 게이트(source/rsync-gate.sh, rrsync -ro) 경유 → 소스는 읽기만 함. 대상 → 소스 인바운드 SSH 1개만 필요
#  - 끊기면 다시 실행 → .rsync-partial 의 받다 만 파일 뒤부터 이어받음. 대역폭 제한: RSYNC_BWLIMIT(KB/s)
#  - 받은 뒤 SHA256SUMS 전체 확인. 불일치 파일은 지우고 실패(다시 실행하면 그 파일만 다시 받음)
#  - 받은 묶음에 gitlab-secrets.json·LDAP bind 비밀번호가 있으므로 디렉터리 700·파일 600·root 소유
#  - 재실행: 01r-rsync-pull-<BACKUP_ID>.done 이 있거나 02-restore 완료면 건너뜀. 다시 받으려면 FORCE=1
#  - 01-install 전에 돌려도 됨(설치와 병행 가능). 02-restore가 이 사본을 씀
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/rsync-lib.sh"
init_step 01r-rsync-pull
require_root
[ "$TRANSFER_MODE" = rsync ] || die "TRANSFER_MODE=$TRANSFER_MODE → rsync 모드 전용(s3 모드는 02-restore가 S3에서 내려받음)"
require_cmds sha256sum
if [ -f "$STATE_DIR/02-restore.done" ] && [ "$FORCE" != 1 ]; then log "건너뜀: 이미 복원 완료($(cat "$STATE_DIR/02-restore.done"))"; exit 0; fi
[ -n "${BACKUP_ID:-}" ] || BACKUP_ID=$(cat "$STATE_DIR/backup-id" 2>/dev/null || true)
[ -n "$BACKUP_ID" ] || die "BACKUP_ID 없음(00-preflight 먼저 실행)"
if is_done "01r-rsync-pull-$BACKUP_ID"; then log "건너뜀: $BACKUP_ID 이미 받음($(cat "$STATE_DIR/01r-rsync-pull-$BACKUP_ID.done"))"; exit 0; fi

rsync_setup
st=$(gate list | awk -F'\t' -v i="$BACKUP_ID" '$1==i{print $2 "\t" $3}')
[ "$(cut -f2 <<<"$st")" = complete ] || die "소스 묶음 $BACKUP_ID 상태: ${st:-없음} (10-backup.sh 완료 여부 확인)"
total=$(cut -f1 <<<"$st")
stage=$(stage_path "$BACKUP_ID")
mkdir -p "$stage"; chmod 700 "$stage"
log "pull: $SRC_SSH_USER@$SRC_SSH_HOST:$BACKUP_ID/ → $stage/ ($((total/1024/1024))MiB, bwlimit ${RSYNC_BWLIMIT:+${RSYNC_BWLIMIT}KB/s}${RSYNC_BWLIMIT:-없음})"
[ -d "$stage/.rsync-partial" ] && log "이전에 받다 만 파일 있음 → 이어받음: $(find "$stage/.rsync-partial" -type f -printf '%f %s bytes\n' | tr '\n' ' ')"

out=$(mktemp "$WORK_DIR/rsync.XXXXXX")
t0=$(date +%s); rc=0
timeout "${RSYNC_TIMEOUT:-86400}" rsync "${RSYNC_OPTS[@]}" --stats "$(rpath "$BACKUP_ID/")" "$stage/" > "$out" 2>&1 || rc=$?
sec=$(( $(date +%s) - t0 ))
grep -E '^(Number of regular files transferred|Total file size|Literal data|Matched data)' "$out" | sed 's/^/    /' || true
if [ "$rc" != 0 ]; then
  grep -vE '^(Number|Total|Literal|Matched|File list|sent|total size|$)' "$out" | tail -5 | sed 's/^/    /' || true
  rm -f "$out"; die "pull 실패(rc=$rc, ${sec}s) → 다시 실행하면 이어받음(.rsync-partial)"
fi
lit=$(awk -F': ' '/^Literal data/{gsub(/[^0-9]/,"",$2); print $2}' "$out"); rm -f "$out"
mbps=$(awk -v b="${lit:-0}" -v s="$sec" 'BEGIN{printf "%.1f", b/1048576/(s>0?s:1)}')
log "pull 완료: ${sec}s, 실제 전송 ${lit:-0} bytes, ${mbps} MiB/s"

# sha256 확인(10-backup.sh가 만든 SHA256SUMS). 불일치·누락 파일은 지워 다음 실행 때 다시 받게 함
t1=$(date +%s)
chk=$(cd "$stage" && timeout 7200 sha256sum -c SHA256SUMS 2>&1 || true)
bad=$(sed -n 's/: FAILED.*//p' <<<"$chk")
if [ -n "$bad" ]; then
  while IFS= read -r f; do [ -n "$f" ] && rm -f -- "$stage/$f"; done <<<"$bad"
  die "sha256 불일치·누락: $(echo $bad) → 해당 파일 지움. 다시 실행하면 그 파일만 다시 받음"
fi
log "sha256 OK: $(grep -c ': OK$' <<<"$chk")개 파일 ($(( $(date +%s) - t1 ))s)"
rm -rf "$stage/.rsync-partial"
find "$stage" -type f -exec chmod 600 {} +
printf 'BACKUP_ID=%s\nPULL_AT=%s\nPULL_SEC=%s\nPULL_BYTES=%s\nPULL_MIBPS=%s\n' "$BACKUP_ID" "$(date -Is)" "$sec" "${lit:-0}" "$mbps" > "$STATE_DIR/rsync-pull.last"
mark_done "01r-rsync-pull-$BACKUP_ID"
log "받은 묶음: $stage"; ls -l "$stage" | sed 's/^/    /'
log "다음: 02-restore.sh (복원 성공 뒤 STAGE_CLEANUP=1 이면 이 사본 삭제)"
