#!/usr/bin/env bash
# 02. 복원: S3에서 백업 내려받기 + sha256 확인 → [승인] data dir 배치 → 같은 버전(3.18.1)으로 기동 → 수치 확인
# - 콜드(MODE=cold): nexus-data.tar 를 DATA_DIR에 그대로 풂 → 그대로 기동
# - 핫(MODE=hot): blobs·etc·keystores 를 풀고 .bak 을 DATA_DIR/restore-from-backup 에 둠 → 기동 시 Nexus가 DB 복원
# - S3 동기화(MODE=s3sync, source/12·13): nexus-meta.tar(db·etc·keystores 등) 해제 + S3 sync/blobs → DATA_DIR/blobs 차분 내려받기
#   → 소스 중지 상태 파일 목록(blobs-files.tsv, 경로·크기)과 비교. 01b-prefetch-blobs.sh 로 미리 받아 두면 차분만 받음
# 재실행 안전: 완료 표시가 있으면 건너뜀. 내려받은 파일은 sha256이 맞으면 다시 받지 않음
#   DATA_DIR에 이미 db가 있는데 다시 하려면 FORCE=1 (기존 data는 DATA_DIR.old-<시각>으로 옮김)
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 02-restore
require_root
: "${TRANSFER_MODE:=s3}"
require_vars NEXUS_ADMIN_PASS
if [ "$TRANSFER_MODE" = rsync ]; then require_cmds tar jq rsync; else require_vars S3_BUCKET; require_cmds aws tar sha256sum jq; fi
skip_if_done restore
setup_nx_auth
: "${RESTORE_WORK:=/data/nexus-restore}" "${RSYNC_WORK:=/data/nexus-rsync-work}"
if [ "$TRANSFER_MODE" = rsync ]; then
  # rsync(01r·01s): S3 없이 01s 가 받은 로컬 경로를 씀
  : "${BACKUP_ID:=$(cat "$STATE_DIR/rsync-id" 2>/dev/null || true)}"
else
  # BACKUP_ID: env → S3 LATEST(지금 값. 00 이후 13 최종 동기화로 바뀌었을 수 있음) → 00이 기록한 값
  : "${BACKUP_ID:=$(s3 s3 cp --only-show-errors "$(s3_uri LATEST)" - 2>/dev/null | tr -d '[:space:]' || true)}"
  : "${BACKUP_ID:=$(cat "$STATE_DIR/backup-id" 2>/dev/null || true)}"
fi
require_vars BACKUP_ID
[ -x "$NEXUS_HOME/bin/nexus" ] || die "설치본 없음 → 01-install.sh 먼저"
if [ "$TRANSFER_MODE" = rsync ]; then
  R="$RSYNC_WORK/$BACKUP_ID"
  [ -f "$R/MANIFEST" ] && [ -f "$STATE_DIR/rsync-final-$BACKUP_ID.done" ] || die "rsync 최종 pull 결과 없음: $R → 01s-rsync-final.sh 먼저"
  log "rsync 결과 사용(S3 다운로드 없음): $R"
else
R="$RESTORE_WORK/$BACKUP_ID"; mkdir -p "$R"; chmod 700 "$RESTORE_WORK"

# 1) 내려받기 + 체크섬
t0=$(date +%s)
s3 s3 cp --only-show-errors "$(s3_uri "$BACKUP_ID/SHA256SUMS")" "$R/SHA256SUMS"
s3 s3 cp --only-show-errors "$(s3_uri "$BACKUP_ID/MANIFEST")" "$R/MANIFEST.s3"
while read -r sum f; do
  if [ -f "$R/$f" ] && [ "$(sha256sum "$R/$f" | awk '{print $1}')" = "$sum" ]; then log "있음(sha256 일치): $f"; continue; fi
  log "내려받기: $f"
  mkdir -p "$(dirname "$R/$f")"
  s3 s3 cp --only-show-errors "$(s3_uri "$BACKUP_ID/$f")" "$R/$f"
done < "$R/SHA256SUMS"
(cd "$R" && timeout 7200 sha256sum -c --quiet SHA256SUMS) || die "sha256 불일치 → 다시 내려받기(FORCE 불필요, 파일 삭제 후 재실행)"
log "내려받기·sha256 확인 완료 ($(( $(date +%s) - t0 ))s, $(du -sh "$R" | cut -f1))"
fi
mf() { sed -n "s/^$1=//p" "$R/MANIFEST" | head -1; }   # MANIFEST는 실행하지 않고 값만 읽음
MODE=$(mf MODE); SOURCE_VERSION=$(mf SOURCE_VERSION); CREATED=$(mf CREATED); EXTRA_DIRS=$(mf EXTRA_DIRS)
log "백업: MODE=$MODE, 소스 $SOURCE_VERSION, 생성 $CREATED"
case "$SOURCE_VERSION" in *"${SRC_NEXUS_VERSION:-3.18.1-01}"*) ;; *) die "소스 버전($SOURCE_VERSION)과 설치본(${SRC_NEXUS_VERSION:-3.18.1-01})이 다름" ;; esac
[ "$(readlink -f "$NEXUS_HOME")" = "$INSTALL_BASE/nexus-${SRC_NEXUS_VERSION:-3.18.1-01}" ] || die "현재 설치본이 소스 버전이 아님: $(readlink -f "$NEXUS_HOME")"

# 2) 기대 수치(백업 시점 소스)
rm -rf "$STATE_DIR/expected"
if [ -f "$R/inventory.tar" ]; then
  d=$(mktemp_dir); tar -xf "$R/inventory.tar" -C "$d"; mv "$d/inventory" "$STATE_DIR/expected"
  log "기대 수치:"; sed 's/^/  /' "$STATE_DIR/expected/summary.txt"
else
  warn "백업에 inventory.tar 없음 → 수치 비교 불가"; VERIFY_STRICT=0
fi

# 3) 배치 (되돌리기 어려운 지점: data dir 덮어씀, 첫 기동 시 이 데이터로 서비스 시작)
confirm "백업 $BACKUP_ID($MODE)를 $DATA_DIR 에 풀고 3.18.1로 기동"
nexus_stop
if [ "$MODE" = rsync ]; then
  : # 01s 가 RSYNC_DEST 에 받아 둠. DATA_DIR 와 같으면 그대로 씀(덮어쓸 기존 데이터 없음)
elif [ "$MODE" = s3sync ]; then
  # 미리 받은 blobs 는 그대로 두고(차분만 받음) 나머지만 옮김
  if [ -d "$DATA_DIR/db" ]; then
    [ "$FORCE" = 1 ] || die "$DATA_DIR 에 이미 db 있음 → 다시 복원하려면 FORCE=1"
    old="$DATA_DIR.old-$(date +%Y%m%d-%H%M%S)"; mkdir -p "$old"
    find "$DATA_DIR" -mindepth 1 -maxdepth 1 ! -name blobs -exec mv {} "$old/" \;
    log "기존 data(blobs 제외) 이동: $old"
  fi
elif [ -d "$DATA_DIR/db" ] || [ -d "$DATA_DIR/blobs" ]; then
  [ "$FORCE" = 1 ] || die "$DATA_DIR 에 이미 데이터 있음 → 다시 복원하려면 FORCE=1"
  old="$DATA_DIR.old-$(date +%Y%m%d-%H%M%S)"; mv "$DATA_DIR" "$old"; log "기존 data dir 이동: $old"
  mkdir -p "$DATA_DIR"
fi
t1=$(date +%s)
# S3 → 로컬 차분 내려받기 후 소스 파일 목록(경로·크기)과 비교. $1=S3 키 $2=로컬 디렉터리 $3=목록 파일
blob_sync() {
  local key=$1 dst=$2 list=$3 t=$(date +%s) d
  mkdir -p "$dst"
  log "blob 내려받기(차분): $(s3_uri "$key") → $dst"
  S3_TIMEOUT=${S3_TIMEOUT:-86400} s3 s3 sync "$(s3_uri "$key")" "$dst" --delete --no-progress --only-show-errors
  d=$(mktemp_dir)
  (cd "$dst" && find . -type f ! -path '*/content/tmp/*' -printf '%P\t%s\n' | LC_ALL=C sort) > "$d/actual"
  if [ "${BLOB_SUBSET:-0}" = 1 ] && [ -z "$(LC_ALL=C comm -23 "$list" "$d/actual" | head -1)" ]; then
    log "blob 목록 포함 확인: 목록 $(wc -l < "$list")개 ⊆ 내려받은 $(wc -l < "$d/actual")개 ($(( $(date +%s) - t ))s)"
  elif cmp -s "$list" "$d/actual"; then log "blob 목록 일치: $(wc -l < "$list")개 파일 ($(( $(date +%s) - t ))s)"
  else diff "$list" "$d/actual" | grep '^[<>]' | head -5 | sed 's/^/  /'; die "blob 목록 불일치: $dst (소스 중지 상태 목록과 다름)"; fi
}
if [ "$MODE" = rsync ]; then
  src=$(mf RSYNC_DEST)
  if [ "$(readlink -f "$src")" != "$(readlink -f "$DATA_DIR")" ]; then
    log "로컬 복사: $src → $DATA_DIR (받은 사본은 그대로 보관)"
    timeout "${TAR_TIMEOUT:-21600}" rsync -aHAX --numeric-ids --delete "$src/" "$DATA_DIR/"
  fi
  [ -f "$R/target-files.tsv" ] && log "01s 비교 목록 $(wc -l < "$R/source-files.tsv")개 = 소스 중지 상태 목록"
elif [ "$MODE" = s3sync ]; then
  log "압축 해제: nexus-meta.tar → $DATA_DIR"
  timeout "${TAR_TIMEOUT:-21600}" tar -xf "$R/nexus-meta.tar" -C "$DATA_DIR"
  blob_sync "$(mf BLOBS_S3)" "$DATA_DIR/blobs" "$R/blobs-files.tsv"
  i=0
  for d in $EXTRA_DIRS; do i=$((i+1)); blob_sync "sync/extra-$i" "$d" "$R/extra-$i-files.tsv"; chown -R "$NEXUS_USER:$NEXUS_USER" "$d"; done
elif [ "$MODE" = cold ]; then
  f=$(ls "$R"/nexus-data.tar* | head -1)
  log "압축 해제: $(basename "$f") → $DATA_DIR"
  timeout "${TAR_TIMEOUT:-21600}" tar -xf "$f" -C "$DATA_DIR"
else
  f=$(ls "$R"/nexus-files.tar* | head -1)
  log "압축 해제: $(basename "$f") → $DATA_DIR"
  timeout "${TAR_TIMEOUT:-21600}" tar -xf "$f" -C "$DATA_DIR"
  rm -rf "$DATA_DIR/db"; mkdir -p "$DATA_DIR/restore-from-backup"
  cp "$R"/db/*.bak "$DATA_DIR/restore-from-backup/"
  log "DB 복원 파일: $(ls "$DATA_DIR/restore-from-backup" | tr '\n' ' ')"
  # HOT_BLOBS=s3sync 로 뜬 핫 백업: blob은 S3 sync/blobs 에서 받음. 가동 중 목록이라 "목록 ⊆ 내려받은 파일"로 확인
  if [ -n "$(mf BLOBS_S3)" ]; then BLOB_SUBSET=1 blob_sync "$(mf BLOBS_S3)" "$DATA_DIR/blobs" "$R/blobs-files.tsv"; fi
fi
for f in "$R"/extra-*.tar*; do
  [ -e "$f" ] || continue
  log "data dir 밖 blob 경로 복원: $(basename "$f") → / (경로: $EXTRA_DIRS)"
  timeout "${TAR_TIMEOUT:-21600}" tar -xf "$f" -C /
  for d in $EXTRA_DIRS; do chown -R "$NEXUS_USER:$NEXUS_USER" "$d"; done
done
mkdir -p "$DATA_DIR"/{log,tmp}
rm -f "$DATA_DIR/lock" "$DATA_DIR/port"
props="$DATA_DIR/etc/nexus.properties"
[ -f "$props" ] && { log "소스 nexus.properties:"; grep -vE '^\s*(#|$)' "$props" | grep -viE 'pass|secret' | sed 's/^/  /' || true; }
set_prop "$props" application-port "$NEXUS_PORT"
chown -R "$NEXUS_USER:$NEXUS_USER" "$DATA_DIR"; chmod 750 "$DATA_DIR"
log "배치 완료 ($(( $(date +%s) - t1 ))s, $(du -sh "$DATA_DIR" | cut -f1))"

# DB 직접 집계(기동 전, OrientDB 콘솔): 리포별 컴포넌트·asset 수 → CE 한도 사전 점검. REST 수치 수집(INV_MODE)보다 빠르고 proxy 포함
# 실측: 온프렘 db 사본 component 535MB 집계 5s
if [ -d "$DATA_DIR/db/component" ] && [ -f "$NEXUS_HOME/lib/support/nexus-orient-console.jar" ]; then
  jh=$(sed -n 's/^INSTALL4J_JAVA_HOME_OVERRIDE=//p' /etc/sysconfig/nexus 2>/dev/null | head -1)
  q="$DATA_DIR/tmp/db-count.osql"   # nexus 계정이 읽을 수 있는 곳
  printf 'CONNECT PLOCAL:%s/db/component admin admin;\nSELECT bucket.repository_name AS r, count(*) AS n FROM component GROUP BY bucket ORDER BY n DESC;\nSELECT bucket.repository_name AS r, count(*) AS n, sum(size) AS bytes FROM asset GROUP BY bucket ORDER BY n DESC;\nDISCONNECT;\n' "$DATA_DIR" > "$q"; chmod 644 "$q"
  if (cd "$NEXUS_HOME" && timeout 1800 runuser -u "$NEXUS_USER" -- "${jh:+$jh/bin/}java" -Xmx2g -jar lib/support/nexus-orient-console.jar "$q") > "$STATE_DIR/db-counts.txt" 2>&1; then
    comps=$(awk -F'|' '/^\|[0-9]+ +\|/ && NF==5 {gsub(/ /,"",$4); s+=$4} END{print s+0}' "$STATE_DIR/db-counts.txt")
    log "DB 집계: 컴포넌트 합계 $comps (proxy 캐시 포함, CE 한도 $CE_COMPONENT_LIMIT) → $STATE_DIR/db-counts.txt"
    [ "$comps" -lt $((CE_COMPONENT_LIMIT * 9 / 10)) ] || warn "컴포넌트 $comps 개 ≥ CE 한도의 90% → 3.98.1 CE에서 곧 새 컴포넌트 추가가 막힘. proxy cleanup 정책 또는 Pro 라이선스 필요"
  else
    warn "DB 집계 실패(계속 진행): $(tail -2 "$STATE_DIR/db-counts.txt" | tr '\n' ' ')"
  fi
  rm -f "$q"; chown -R "$NEXUS_USER:$NEXUS_USER" "$DATA_DIR/db"
fi

# 4) 기동 + 수치 비교
nexus_start_wait
case "$(nexus_running_version)" in *"${SRC_NEXUS_VERSION%-*}"*) ;; *) die "기동 버전이 다름: $(nexus_running_version)" ;; esac
[ "$(nx_curl -o /dev/null -w '%{http_code}' "$NX_URL/service/rest/v1/repositories")" = 200 ] || die "소스 admin 계정으로 로그인 실패 → NEXUS_ADMIN_PASS 확인"
inventory_check restore
# 핫: Nexus는 restore-from-backup 의 .bak 을 지우지 않음(로컬 확인) → 복원 확인 뒤 정리(원본은 RESTORE_WORK에 있음)
if [ "$MODE" = hot ] && [ -d "$DATA_DIR/restore-from-backup" ]; then rm -rf "$DATA_DIR/restore-from-backup"; log "restore-from-backup 정리"; fi
mark_done restore
log "복원 완료. 다음: ./03-upgrade-mid.sh (3.70.5)"
