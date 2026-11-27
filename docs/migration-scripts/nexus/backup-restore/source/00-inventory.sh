#!/usr/bin/env bash
# 00. 소스 사전 확인(읽기 전용): 배치(설치·data dir·실행 계정·중지 방법)·디스크·백업 방식 추천 + REST 수치 수집
# - 10/11/13 백업이 수치 수집을 자동으로 부름. 단독 실행은 사전 확인용(규모·디스크·방식 결정)
# - 수치 범위는 INV_MODE(full|hosted|count), INV_ASSET_SKIP (nexus-inventory.sh 주석 참고)
# 사용: ./00-inventory.sh [출력 디렉터리(기본 $BACKUP_DIR/inventory-<시각>)]
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/src-layout.sh"
init_step 00-inventory
require_cmds curl jq
require_vars SRC_URL SRC_USER SRC_PASS BACKUP_DIR
src_layout
mkdir -p "$BACKUP_DIR"
log "설치: $SRC_INSTALL_DIR ($(sed -n 's/^-Xmx//p' "$SRC_INSTALL_DIR/bin/nexus.vmoptions" 2>/dev/null | head -1) heap)"
log "data dir: $SRC_DATA_DIR_LINK → 실제 $SRC_DATA_DIR"
log "실행 계정: $SRC_RUN_AS_USER (프로세스 소유자: ${SRC_PROC_USER:-미기동}), 중지: $NEXUS_STOP_CMD"
for d in db blobs elasticsearch keystores etc orient; do
  [ -e "$SRC_DATA_DIR/$d" ] && log "  $d: $(du -sh "$SRC_DATA_DIR/$d" 2>/dev/null | cut -f1)"
done
data_k=$(du -sk "$SRC_DATA_DIR" | cut -f1); meta_k=$(du -sk --exclude=blobs "$SRC_DATA_DIR" | cut -f1)
free_k=$(df -Pk "$BACKUP_DIR" | awk 'NR==2{print $4}')
log "data dir $((data_k/1024/1024))GiB (blob 제외 $((meta_k/1024))MiB), $BACKUP_DIR 여유 $((free_k/1024/1024))GiB"
if [ "$free_k" -gt $((data_k * 11 / 10)) ]; then log "추천 방식: tar(10-cold-backup) 가능. 대용량이면 s3sync(12·13)가 중단 시간이 짧음"
else log "추천 방식: s3sync(12-presync → 13-final-sync). 로컬 tar 불가(여유 < data dir)"; fi
# data dir 밖 blob store(절대경로)는 DB에만 있어 REST로 확인
if bs=$(curl "${_CURL_OPTS[@]}" --max-time 60 -K "$(auth_file "$SRC_USER" "$SRC_PASS")" "$SRC_URL/service/rest/beta/blobstores" 2>/dev/null) && jq -e 'type=="array"' >/dev/null 2>&1 <<<"$bs"; then
  jq -r '.[] | "  blob store \(.name): \(.type) \(.path // "")"' <<<"$bs" | while read -r l; do log "$l"; done
fi
if command -v aws >/dev/null 2>&1; then log "aws cli: $(aws --version 2>&1 | head -1)"
else warn "aws cli 없음 → 12-presync.sh 주석의 사용자 경로 설치(/BACKUP/aws-cli) 또는 README '점프 서버 경유'"; fi

out=${1:-$BACKUP_DIR/inventory-$(date +%Y%m%d-%H%M%S)}
mkdir -p "$out"
t0=$(date +%s)
INV_URL=$SRC_URL INV_USER=$SRC_USER INV_PASS=$SRC_PASS timeout 7200 bash "$SCRIPT_DIR/nexus-inventory.sh" "$out" | sed 's/^/  /'
log "수치 수집 $(( $(date +%s) - t0 ))s (INV_MODE=${INV_MODE:-full})"
total=$(awk -F'\t' '{s+=$2} END{print s+0}' "$out/components.tsv")
[ "$total" -lt "$CE_COMPONENT_LIMIT" ] || warn "컴포넌트 $total 개 ≥ CE 한도 $CE_COMPONENT_LIMIT → 3.98.1 CE에서 새 컴포넌트 추가가 막힘(Pro 라이선스 필요)"
[ "${INV_MODE:-full}" = full ] || log "INV_MODE=${INV_MODE} → proxy 컴포넌트는 세지 않음. CE 한도는 proxy 캐시 포함 → 대상 02-restore 의 DB 집계로 확인"
log "수치: $out"
