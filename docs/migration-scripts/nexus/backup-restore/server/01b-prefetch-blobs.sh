#!/usr/bin/env bash
# 01b. (MODE=s3sync, 선택) blob 미리 내려받기: s3://$S3_BUCKET/$S3_PREFIX/sync/blobs/ → $DATA_DIR/blobs
# - 소스 12-presync 뒤, 컷오버(13) 전에 돌림 → 02-restore 는 컷오버 뒤 차분만 받음(대상 쪽 시간 단축)
# - 여러 번 돌려도 됨(바뀐 파일만). 02-restore 가 끝난 뒤(대상 Nexus가 blobs 사용 중)에는 실행하지 않음
# - data dir 밖 blob 경로(EXTRA_DIRS)는 02-restore 에서 받음
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 01b-prefetch-blobs
require_root
require_vars S3_BUCKET
require_cmds aws
if [ -f "$STATE_DIR/restore.done" ]; then log "02-restore 완료 상태 → 대상 Nexus가 blobs 를 쓰는 중이라 미리 받기 안 함(건너뜀)"; exit 0; fi
mkdir -p "$DATA_DIR/blobs"
free=$(df -Pk "$DATA_DIR" | awk 'NR==2{print $4}')
log "대상 $DATA_DIR 여유 $((free/1024/1024))GiB"
t0=$(date +%s)
S3_TIMEOUT=${S3_TIMEOUT:-86400} s3 s3 sync "$(s3_uri sync/blobs)" "$DATA_DIR/blobs" --delete --no-progress --only-show-errors
chown -R "$NEXUS_USER:$NEXUS_USER" "$DATA_DIR"
log "미리 받기 완료: $(du -sh "$DATA_DIR/blobs" | cut -f1), $(find "$DATA_DIR/blobs" -type f | wc -l)개 파일 ($(( $(date +%s) - t0 ))s). 컷오버 뒤 ./02-restore.sh"
