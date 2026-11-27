#!/usr/bin/env bash
# 12. 1차 사전 동기화(서비스 가동 중, 무중단): blob store → s3://$S3_BUCKET/$S3_PREFIX/sync/blobs/ (aws s3 sync --delete)
# - 대용량(온프렘 /DATA/UNEXS 261G)용. /BACKUP 여유(199G) < 데이터라 로컬 tar 없이 S3로 바로 올림
# - 여러 번 돌려도 됨: 매번 바뀐 파일만 올라감(크기·수정 시각 비교). 컷오버 직전에 한 번 더 돌리면 13의 중단 시간이 줄어듦
# - db 는 올리지 않음(가동 중 사본은 정합성 보장 안 됨) → 13(최종)에서 중지 상태로 뜸
# - 소스는 읽기만 함. 부하 조절: S3_MAX_BANDWIDTH(예 50MB/s), S3_MAX_CONCURRENCY, nice/ionice 로 낮은 우선순위
# 결과: S3 sync/blobs/<blob store>/..., sync/extra-<n>/..., $STATE_DIR/presync.last
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/src-layout.sh"
init_step 12-presync
require_vars S3_BUCKET
src_layout
command -v aws >/dev/null 2>&1 || die "aws cli 없음 → root 없이 사용자 경로 설치(소스 설정 무변경): unzip awscli-exe-linux-x86_64.zip && ./aws/install -i /BACKUP/aws-cli -b /BACKUP/aws-cli/bin (공식 https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip). 설치도 불가하면 README '점프 서버 경유' 참고"
s3_tuning
: "${S3_TIMEOUT:=86400}"; export S3_TIMEOUT   # 261G 첫 동기화는 수 시간 걸릴 수 있음
[ -d "$SRC_DATA_DIR/blobs" ] || die "$SRC_DATA_DIR/blobs 없음"
log "data dir: $SRC_DATA_DIR_LINK → $SRC_DATA_DIR, blobs $(du -sh "$SRC_DATA_DIR/blobs" | cut -f1), 실행 계정 $SRC_RUN_AS_USER"
s3 sts get-caller-identity --query Arn --output text 2>/dev/null | sed 's/^/  호출자: /' || true
t0=$(date +%s)
NICE=(nice -n 10); command -v ionice >/dev/null 2>&1 && NICE+=(ionice -c2 -n7)
S3_NICE_CMD="${NICE[*]}"; export S3_NICE_CMD
sync_up "$SRC_DATA_DIR/blobs" sync/blobs
i=0
for d in ${SRC_EXTRA_DIRS:-}; do i=$((i+1)); sync_up "$d" "sync/extra-$i"; done
sec=$(( $(date +%s) - t0 ))
printf 'PRESYNC_AT=%s\nPRESYNC_SEC=%s\n' "$(date -Is)" "$sec" > "$STATE_DIR/presync.last"
log "사전 동기화 완료 (${sec}s). 컷오버 전 다시 돌려 차분을 줄이고, 컷오버는 ./13-final-sync.sh"
