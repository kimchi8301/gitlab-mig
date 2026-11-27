#!/usr/bin/env bash
# 20. 백업 업로드: $BACKUP_DIR/<BACKUP_ID>/ → s3://$S3_BUCKET/$S3_PREFIX/<BACKUP_ID>/ (aws s3 cp)
# - 파일별로 S3 크기가 같으면 건너뜀(재실행 = 남은 파일만). 끝나면 크기 재확인 후 LATEST 갱신
# - 소스 서버에 aws cli가 없으면: 점프 서버로 백업 폴더를 옮겨(scp/rsync) 점프 서버에서 이 스크립트 실행
#   예) rsync -a --progress /backup/nexus-migration/<ID>/ jump:/backup/nexus-migration/<ID>/
#       jump$ BACKUP_ID=<ID> ./20-upload.sh   (SHA256SUMS로 전송 중 손상 확인 후 업로드)
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/src-layout.sh"
init_step 20-upload
require_vars S3_BUCKET BACKUP_DIR
aws_path
if ! command -v aws >/dev/null 2>&1; then
  die "aws cli 없음 → 점프 서버 경유: 백업 폴더를 점프 서버로 복사 후 거기서 BACKUP_ID=<ID> ./20-upload.sh (스크립트 주석 참고). 설치 시 공식 배포처 https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip"
fi
: "${BACKUP_ID:=$(cat "$STATE_DIR/last-backup-id" 2>/dev/null || true)}"
require_vars BACKUP_ID
B="$BACKUP_DIR/$BACKUP_ID"
[ -f "$B/SHA256SUMS" ] || die "백업 없음/미완료: $B"
log "체크섬 확인(전송 전 손상 여부)"
(cd "$B" && timeout 7200 sha256sum -c --quiet SHA256SUMS) || die "sha256 불일치 → 백업 다시"
s3 sts get-caller-identity --query Arn --output text 2>/dev/null | sed 's/^/  호출자: /' || true
n=0; up=0
while IFS= read -r f; do
  n=$((n+1)); local_size=$(stat -c %s "$B/$f")
  if [ "$(s3_size "$BACKUP_ID/$f")" = "$local_size" ]; then log "있음(크기 같음): $f"; continue; fi
  log "업로드: $f ($((local_size/1024/1024))MB)"
  s3 s3 cp --only-show-errors "$B/$f" "$(s3_uri "$BACKUP_ID/$f")"
  up=$((up+1))
done < <(cd "$B" && find . -type f ! -name SHA256SUMS | sed 's|^\./||' | sort; echo SHA256SUMS)
# 재확인: 모든 파일 크기
while IFS= read -r f; do
  [ "$(s3_size "$BACKUP_ID/$f")" = "$(stat -c %s "$B/$f")" ] || die "S3 크기 불일치: $f"
done < <(cd "$B" && find . -type f | sed 's|^\./||')
printf '%s\n' "$BACKUP_ID" > "$WORK_DIR/LATEST"
s3 s3 cp --only-show-errors "$WORK_DIR/LATEST" "$(s3_uri LATEST)"; rm -f "$WORK_DIR/LATEST"
log "업로드 완료: $n개 파일(새로 올림 $up) → $(s3_uri "$BACKUP_ID/"), LATEST=$BACKUP_ID"
