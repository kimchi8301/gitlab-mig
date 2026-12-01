#!/usr/bin/env bash
# [소스 또는 점프 서버] (TRANSFER_MODE=s3 전용) 업로드 묶음을 S3에 올림. rsync 모드는 이 스크립트를 쓰지 않음(대상이 server/01r-rsync-pull.sh로 pull)
#  - 소스에 aws cli가 있으면 소스에서 바로 실행
#  - 없으면 묶음 디렉터리를 점프 서버로 옮긴 뒤(rsync/scp, 권한 유지) 점프 서버에서 실행. 소스에는 aws cli를 설치하지 않음
#  - 업로드 전 sha256 재확인 → aws s3 cp(SSE) → 객체 크기 비교. 이미 같은 크기로 올라가 있으면 건너뜀
set -Eeuo pipefail
. "$(dirname "$0")/../server/lib.sh"
init_step src-20-upload
require_vars S3_BUCKET
require_cmds aws sha256sum

[ -n "${BACKUP_ID:-}" ] || BACKUP_ID=$(cat "$EXPORT_DIR/LATEST" 2>/dev/null || true)
[ -n "$BACKUP_ID" ] || die "BACKUP_ID 없음(EXPORT_DIR/LATEST도 없음)"
src="$EXPORT_DIR/$BACKUP_ID"
[ -f "$src/SHA256SUMS" ] || die "묶음 없음: $src/SHA256SUMS"
dest=$(s3_uri "$BACKUP_ID")
log "업로드: $src → $dest"

log "sha256 확인"
( cd "$src" && timeout 7200 sha256sum -c --quiet SHA256SUMS ) || die "sha256 불일치 — 묶음이 손상됨"

sse=(); [ -n "$S3_SSE" ] && sse=(--sse "$S3_SSE")
files=$(awk '{print $2}' "$src/SHA256SUMS"; echo SHA256SUMS)
for f in $files; do
  size=$(stat -c %s "$src/$f")
  remote=$(s3 ls "$dest/$f" 2>/dev/null | awk -v n="$f" '$4==n{print $3}' || true)
  if [ "$remote" = "$size" ]; then log "건너뜀(이미 있음): $f ($size B)"; continue; fi
  t0=$(date +%s)
  S3_TIMEOUT=86400 s3 cp --only-show-errors "${sse[@]}" "$src/$f" "$dest/$f"
  remote=$(s3 ls "$dest/$f" | awk -v n="$f" '$4==n{print $3}')
  [ "$remote" = "$size" ] || die "업로드 후 크기 불일치: $f (로컬 $size, S3 $remote)"
  log "업로드 OK: $f ($size B, $(( $(date +%s) - t0 ))s)"
done
log "S3 목록:"; s3 ls "$dest/" | sed 's/^/    /'
log "대상 EC2 env에 BACKUP_ID=$BACKUP_ID 지정 후 server/ 스크립트 실행"
