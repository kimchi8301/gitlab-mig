#!/usr/bin/env bash
# 07. 최종 검증(3.98.1): 수치·sha1 전수 비교, 로그인, raw 업로드/다운로드/삭제, maven 다운로드 sha1, CE 한도, 상태 점검
# 재실행 안전: 읽기 + 시험 파일 1개 올렸다 지움. 결과 $STATE_DIR/verify/final-checks.tsv
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 07-verify
require_root
require_vars NEXUS_ADMIN_PASS
setup_nx_auth
R="$STATE_DIR/verify/final-checks.tsv"; mkdir -p "$STATE_DIR/verify"; : > "$R"
rec() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" | tee -a "$R"; }

ver=$(nexus_running_version); rec version "$(case "$ver" in *"${FINAL_NEXUS_VERSION:-3.98.1-01}"*) echo OK;; *) echo FAIL;; esac)" "$ver"
pid=$(nexus_pid); rec java "$( [ -n "$pid" ] && echo OK || echo FAIL)" "$(readlink -f "/proc/$pid/exe" 2>/dev/null || echo '?')"
db=h2; grep -qE '^jdbcUrl=jdbc[\]?:postgresql' "$DATA_DIR/etc/fabric/nexus-store.properties" 2>/dev/null && db=postgres
rec db-mode "$( [ "$db" = "${DB_MODE:-h2}" ] && echo OK || echo FAIL)" "$db"

# 1) 수치·sha1
if VERIFY_STRICT=0 inventory_check verify >/dev/null 2>&1 && ! grep -q $'\tFAIL\t' "$STATE_DIR/verify/verify.tsv"; then
  rec inventory OK "$(tr '\n' ' ' < "$STATE_DIR/inventory/verify/summary.txt")"
else
  rec inventory FAIL "$(grep $'\tFAIL\t' "$STATE_DIR/verify/verify.tsv" | head -3 | tr '\n' ' ')"
fi

# 2) 로그인
rec login-admin "$( [ "$(nx_curl -o /dev/null -w '%{http_code}' "$NX_URL/service/rest/v1/status/check")" = 200 ] && echo OK || echo FAIL)" "$NEXUS_ADMIN_USER"
if [ -n "${LOGIN_CHECK_USERS:-}" ] && [ -n "${LOGIN_CHECK_PASS:-}" ]; then
  for u in ${LOGIN_CHECK_USERS//,/ }; do
    a=$(auth_file "$u" "$LOGIN_CHECK_PASS")
    c=$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 -K "$a" "$NX_URL/service/rest/v1/status/check")
    # 권한 없는 사용자는 403(인증은 성공) → 401만 실패
    rec "login-$u" "$( [ "$c" != 401 ] && [ "$c" != 000 ] && echo OK || echo FAIL)" "HTTP $c"
  done
fi

# 3) raw 업로드/다운로드/삭제
repo=${VERIFY_RAW_REPO:-$(awk -F'\t' '$2=="raw" && $3=="hosted"{print $1; exit}' "$STATE_DIR/inventory/verify/repos.tsv")}
if [ -n "$repo" ]; then
  f=$(mktemp_dir)/probe.txt; echo "migration probe $(date -Is)" > "$f"; p="_migration-check/probe-$(date +%s).txt"
  up=$(nx_curl -o /dev/null -w '%{http_code}' --upload-file "$f" "$NX_URL/repository/$repo/$p")
  down=$(nx_curl -o "$f.down" -w '%{http_code}' "$NX_URL/repository/$repo/$p")
  same=$(cmp -s "$f" "$f.down" && echo same || echo diff)
  del=$(nx_curl -o /dev/null -w '%{http_code}' -X DELETE "$NX_URL/repository/$repo/$p")
  rec upload-download "$( [[ "$up" = 20* && "$down" = 200 && "$same" = same ]] && echo OK || echo FAIL)" "$repo PUT $up GET $down($same) DELETE $del"
else rec upload-download SKIP "raw hosted 리포 없음"; fi

# 4) 복원 콘텐츠 다운로드 + sha1 (maven·raw·npm hosted에서 각 1개)
for fmt in maven2 raw npm; do
  # VERIFY_DOWNLOAD_MATCH(선택, 정규식): 이 경로가 있는 리포·asset만 확인(로컬 실제 db 검증처럼 blob이 일부만 있을 때)
  r=$(awk -F'\t' -v f="$fmt" '$2==f && $3=="hosted"{print $1}' "$STATE_DIR/expected/repos.tsv" | while read -r x; do
        [ -s "$STATE_DIR/expected/assets/$x.tsv" ] || continue
        [ -z "${VERIFY_DOWNLOAD_MATCH:-}" ] || grep -qE "$VERIFY_DOWNLOAD_MATCH" "$STATE_DIR/expected/assets/$x.tsv" || continue
        echo "$x"; break; done)
  [ -n "$r" ] || continue
  # 생성형 메타데이터(maven-metadata, 체크섬 파일, npm 패키지 루트)는 내용이 다시 만들어지므로 제외
  line=$(grep -vE $'maven-metadata|\\.(sha1|md5|sha256|sha512)\t|^_migration' "$STATE_DIR/expected/assets/$r.tsv" \
         | { if [ "$fmt" = npm ]; then grep -F '/-/'; else cat; fi; } \
         | { if [ -n "${VERIFY_DOWNLOAD_MATCH:-}" ]; then grep -E "$VERIFY_DOWNLOAD_MATCH"; else cat; fi; } | head -1 || true)
  path=${line%%$'\t'*}; want=${line##*$'\t'}
  o=$(mktemp_dir)/a; code=$(nx_curl -o "$o" -w '%{http_code}' "$NX_URL/repository/$r/$(urlp=$(jq -rn --arg p "$path" '$p|split("/")|map(@uri)|join("/")'); echo "$urlp")")
  have=$(sha1sum "$o" | awk '{print $1}')
  rec "download-$fmt" "$( [ "$code" = 200 ] && [ "$have" = "$want" ] && echo OK || echo FAIL)" "$r/$path HTTP $code sha1 $have"
done

# npm 패키지 루트 메타데이터(수치 비교에서 뺀 것): GET 200 + 버전 수가 tgz 수와 같은지
while IFS=$'\t' read -r r fmt type; do
  [ "$fmt" = npm ] && [ "$type" = hosted ] || continue
  grep -vF '/-/' "$STATE_DIR/expected/assets/$r.tsv" | cut -f1 | while read -r pkg; do
    o=$(mktemp_dir)/m; code=$(nx_curl -o "$o" -w '%{http_code}' "$NX_URL/repository/$r/$(jq -rn --arg p "$pkg" '$p|sub("/";"%2f")')")
    nv=$(jq -r '.versions|length' "$o" 2>/dev/null || echo 0); nt=$(grep -cF "$pkg/-/" "$STATE_DIR/expected/assets/$r.tsv" || true)
    rec "npm-metadata-$pkg" "$( [ "$code" = 200 ] && [ "$nv" = "$nt" ] && echo OK || echo FAIL)" "$r HTTP $code, versions $nv / tgz $nt"
  done
done < "$STATE_DIR/expected/repos.tsv"

# 5) CE 한도·상태 점검
# INV_MODE=full 이면 REST 수치, 아니면(proxy 미집계) 02-restore 의 DB 직접 집계(proxy 캐시 포함)를 씀
if [ "${INV_MODE:-full}" = full ]; then
  total=$(awk -F'\t' '{s+=$2} END{print s+0}' "$STATE_DIR/inventory/verify/components.tsv"); src="REST"
else
  total=$(awk -F'|' '/^\|[0-9]+ +\|/ && NF==5 {gsub(/ /,"",$4); s+=$4} END{print s+0}' "$STATE_DIR/db-counts.txt" 2>/dev/null || echo 0); src="02 DB 집계, proxy 포함"
fi
lim=WARN; [ "$total" -lt $((CE_COMPONENT_LIMIT * 9 / 10)) ] && lim=OK
rec ce-component-limit "$lim" "컴포넌트 $total / 한도 $CE_COMPONENT_LIMIT ($src. 90% 이상 WARN)"
bad=$(nx_api GET /v1/status/check | jq -r 'to_entries|map(select(.value.healthy==false)|.key)|join(", ")')
rec status-check "$( [ -z "$bad" ] && echo OK || echo WARN)" "${bad:-모두 정상}"
w=$(http_code "$NX_URL/service/rest/v1/status/writable"); rec writable "$( [ "$w" = 200 ] && echo OK || echo FAIL)" "HTTP $w"

log "결과: $R"
if grep -q $'\tFAIL\t' "$R"; then die "검증 실패 항목 있음"; fi
log "검증 통과 (WARN은 운영 판단)"
