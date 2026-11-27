#!/usr/bin/env bash
# 11. 핫 백업(무중단 리허설용, 선택): 수치 수집 → [승인] "Admin - Export databases for backup" 태스크 실행
#     → .bak(component·config·security) 수집 → blob store·etc·keystores tar(DB 내보내기 뒤) + sha256
# - 태스크는 UI에서 미리 만든 것(HOT_TASK_NAME)을 REST로 실행만 함. 태스크 생성 = 소스 예외 변경(문서화)
# - 내보내기 중에는 DB가 잠시 쓰기 동결됨. 내보내기 뒤 blob 복사 사이의 쓰기는 백업에 DB 기록이 없음
#   → 컷오버에는 10(콜드)을 씀. 핫 백업은 리허설·소요 시간 측정용
# - HOT_BLOBS=s3sync: blob을 tar에 넣지 않고 내보내기 뒤 S3 sync/blobs 로 동기화(12와 같은 위치). 온프렘처럼 /BACKUP < blob 일 때
# 결과: $BACKUP_DIR/<BACKUP_ID>/{db/*.bak, nexus-files.tar[.gz], extra-*.tar, inventory.tar, MANIFEST, SHA256SUMS}
#       (s3sync면 + blobs-files.tsv, S3 sync/blobs/)
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/src-layout.sh"
init_step 11-hot-backup
require_cmds curl jq tar sha256sum
require_vars SRC_URL BACKUP_DIR TASK_USER TASK_PASS HOT_TASK_NAME HOT_EXPORT_DIR
src_layout   # SRC_DATA_DIR 비우면 vmoptions 에서 찾음
: "${BACKUP_ID:=$(date +%Y%m%d-%H%M%S)-hot}" "${BACKUP_COMPRESS:=none}" "${HOT_TASK_TIMEOUT:=7200}" "${HOT_BLOBS:=tar}"
if [ "$HOT_BLOBS" = s3sync ]; then
  require_vars S3_BUCKET; s3_tuning
  command -v aws >/dev/null 2>&1 || die "HOT_BLOBS=s3sync 인데 aws cli 없음 → 12-presync.sh 주석 참고"
  : "${S3_TIMEOUT:=86400}"; export S3_TIMEOUT
fi
skip_if_done "backup-$BACKUP_ID"
B="$BACKUP_DIR/$BACKUP_ID"; mkdir -p "$B/db"; chmod 700 "$B"
echo "$BACKUP_ID" > "$STATE_DIR/last-backup-id"
TA=$(auth_file "$TASK_USER" "$TASK_PASS")
tc() { curl "${_CURL_OPTS[@]}" --max-time 60 -K "$TA" "$@"; }

if [ "${SKIP_INVENTORY:-0}" != 1 ]; then
  require_vars SRC_USER SRC_PASS
  INV_URL=$SRC_URL INV_USER=$SRC_USER INV_PASS=$SRC_PASS timeout 7200 bash "$SCRIPT_DIR/nexus-inventory.sh" "$B/inventory" | sed 's/^/  /'
fi
src_ver=$(cat "$B/inventory/version.txt" 2>/dev/null || echo unknown)

# 1) 태스크 찾기 (type db.backup = Admin - Export databases for backup)
tasks=$(tc --fail "$SRC_URL/service/rest/v1/tasks?type=db.backup") || die "태스크 목록 조회 실패 (TASK_USER 권한: nx-tasks-read)"
id=$(jq -r --arg n "$HOT_TASK_NAME" '.items[]|select(.name==$n)|.id' <<<"$tasks" | head -1)
[ -n "$id" ] || die "태스크 '$HOT_TASK_NAME'(Admin - Export databases for backup) 없음 → UI에서 생성(Backup location=$HOT_EXPORT_DIR, 수동 실행)"
before=$(jq -r --arg i "$id" '.items[]|select(.id==$i)|.lastRun // ""' <<<"$tasks")

confirm "소스에서 DB 내보내기 태스크 실행 ($HOT_TASK_NAME). 실행 중 DB 쓰기가 잠시 동결됨"
mark=$(mktemp "$WORK_DIR/mark.XXXXXX"); echo "$mark" >> "$WORK_DIR/.cleanup.$$"
sleep 1
code=$(tc -o /dev/null -w '%{http_code}' -X POST "$SRC_URL/service/rest/v1/tasks/$id/run")
[ "$code" = 204 ] || [ "$code" = 200 ] || die "태스크 실행 실패 HTTP $code (권한 nx-tasks-run)"
t0=$(date +%s); log "태스크 실행: $HOT_TASK_NAME ($id)"
while :; do
  sleep 3
  st=$(tc --fail "$SRC_URL/service/rest/v1/tasks/$id")
  [ "$(jq -r .currentState <<<"$st")" != RUNNING ] && [ "$(jq -r '.lastRun // ""' <<<"$st")" != "$before" ] && break
  [ $(( $(date +%s) - t0 )) -lt "$HOT_TASK_TIMEOUT" ] || die "태스크 ${HOT_TASK_TIMEOUT}s 초과"
done
res=$(jq -r .lastRunResult <<<"$st"); log "태스크 결과: $res ($(( $(date +%s) - t0 ))s)"
[ "$res" = OK ] || die "DB 내보내기 실패 → 소스 nexus.log 확인"

# 2) 이번 실행으로 생긴 .bak만 복사 (component·config·security 3종)
find "$HOT_EXPORT_DIR" -maxdepth 1 -name '*.bak' -newer "$mark" -exec cp -p {} "$B/db/" \;
for k in component config security; do
  ls "$B/db/$k"-*.bak >/dev/null 2>&1 || die "$k-*.bak 없음 ($HOT_EXPORT_DIR)"
done
ls -l "$B/db" | sed 's/^/  /'

# 3) blob store·etc·keystores (DB 내보내기 뒤에 복사해야 DB가 가리키는 blob이 모두 있음)
z=""; ext=tar; [ "$BACKUP_COMPRESS" = gzip ] && { z=z; ext=tar.gz; }
items=(); for d in blobs etc keystores; do
  [ "$d" = blobs ] && [ "$HOT_BLOBS" = s3sync ] && continue
  [ -e "$SRC_DATA_DIR/$d" ] && items+=("$d")
done
log "tar: ${items[*]} → nexus-files.$ext"
timeout "${TAR_TIMEOUT:-21600}" tar -C "$SRC_DATA_DIR" --numeric-owner -c${z}f "$B/nexus-files.$ext" "${items[@]}"
i=0
for d in ${SRC_EXTRA_DIRS:-}; do
  i=$((i+1)); timeout "${TAR_TIMEOUT:-21600}" tar -C / --numeric-owner -c${z}f "$B/extra-$i.$ext" "${d#/}"
done

if [ "$HOT_BLOBS" = s3sync ]; then
  # 가동 중 목록: 동기화 중 새로 생긴 blob은 목록에 없을 수 있음 → 대상은 목록 ⊆ 내려받은 파일 로 확인(HOT_BLOBS_SUBSET)
  file_list "$SRC_DATA_DIR/blobs" > "$B/blobs-files.tsv"
  sync_up "$SRC_DATA_DIR/blobs" sync/blobs
fi
[ -d "$B/inventory" ] && { tar -C "$B" -cf "$B/inventory.tar" inventory; rm -rf "$B/inventory"; }
{
  echo "BACKUP_ID=$BACKUP_ID"; echo "MODE=hot"; echo "SOURCE_VERSION=$src_ver"
  echo "SOURCE_DATA_DIR=$SRC_DATA_DIR"; echo "EXTRA_DIRS=${SRC_EXTRA_DIRS:-}"; echo "CREATED=$(date -Is)"
  [ "$HOT_BLOBS" = s3sync ] && echo "BLOBS_S3=sync/blobs"
} > "$B/MANIFEST"
(cd "$B" && timeout 7200 sha256sum MANIFEST $(ls | grep -vE '^(SHA256SUMS|MANIFEST|db)$') db/*.bak > SHA256SUMS)
sed 's/^/  /' "$B/SHA256SUMS"
log "핫 백업 완료: $B ($(du -sh "$B" | cut -f1)). 내보낸 .bak은 $HOT_EXPORT_DIR 에도 남음(소스 디스크 확인)"
mark_done "backup-$BACKUP_ID"
