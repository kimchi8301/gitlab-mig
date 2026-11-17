#!/usr/bin/env bash
# 공통 함수: 설정 로드, 로그(tee), 단계 기록, 승인, REST 호출
# 각 단계 스크립트가 `. "$(dirname "$0")/lib.sh"; init_step <이름>` 으로 사용함

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STEP_NAME=""
STEP_T0=0

# ---- 설정 로드 ----------------------------------------------------------
# ENV_FILE(기본 server/env)을 읽음. 비밀값은 이 파일(권한 600) 또는 환경변수로만 받음
load_env() {
  local f="${ENV_FILE:-$SCRIPT_DIR/env}"
  if [ -f "$f" ]; then
    local perm; perm=$(stat -c '%a' "$f" 2>/dev/null || echo 600)
    [ "$perm" = 600 ] || [ "$perm" = 400 ] || echo "WARN: $f 권한이 $perm 임 → chmod 600 권장" >&2
    set -a; . "$f"; set +a
  fi
  : "${NEXUS_VERSION:=3.98.1-01}"
  : "${INSTALL_BASE:=/opt/sonatype}"
  : "${NEXUS_HOME:=$INSTALL_BASE/nexus}"
  : "${DATA_DIR:=/data/nexus}"
  : "${NEXUS_USER:=nexus}"
  : "${NEXUS_PORT:=8081}"
  : "${TGT_URL:=http://localhost:$NEXUS_PORT}"
  : "${DB_MODE:=h2}"
  : "${LOG_DIR:=/var/log/nexus-migration}"
  : "${STATE_DIR:=/var/lib/nexus-migration}"
  : "${CONFIG_DIR:=$STATE_DIR/config}"
  : "${WORK_DIR:=$STATE_DIR/work}"
  : "${AUTO_APPROVE:=0}"
  : "${CE_COMPONENT_LIMIT:=40000}"
  : "${HTTP_TIMEOUT:=600}"
  SRC_URL="${SRC_URL%/}"; TGT_URL="${TGT_URL%/}"
  export NEXUS_VERSION INSTALL_BASE NEXUS_HOME DATA_DIR NEXUS_USER NEXUS_PORT TGT_URL DB_MODE \
         LOG_DIR STATE_DIR CONFIG_DIR WORK_DIR AUTO_APPROVE CE_COMPONENT_LIMIT HTTP_TIMEOUT SRC_URL
}

require_vars() {
  local v miss=()
  for v in "$@"; do [ -n "${!v:-}" ] || miss+=("$v"); done
  [ ${#miss[@]} -eq 0 ] || die "필수 변수 없음: ${miss[*]} (env 파일 또는 환경변수로 지정)"
}

require_cmds() {
  local c; for c in "$@"; do command -v "$c" >/dev/null 2>&1 || die "명령 없음: $c"; done
}

require_root() { [ "$(id -u)" -eq 0 ] || die "root로 실행해야 함"; }

# ---- 로그 ---------------------------------------------------------------
ts() { date '+%Y-%m-%d %H:%M:%S'; }
log()  { echo "[$(ts)] [$STEP_NAME] $*"; }
warn() { echo "[$(ts)] [$STEP_NAME] WARN: $*"; }
die()  { echo "[$(ts)] [$STEP_NAME] ERROR: $*" >&2; exit 1; }

# 단계 시작: 로그 파일 생성 + tee, 종료 시 결과(OK/FAIL)와 소요 시간 기록
init_step() {
  STEP_NAME="$1"
  load_env
  mkdir -p "$LOG_DIR" "$STATE_DIR" "$WORK_DIR"
  chmod 700 "$STATE_DIR" 2>/dev/null || true
  LOG_FILE="$LOG_DIR/$(date '+%Y%m%d-%H%M%S')-$STEP_NAME.log"
  exec > >(tee -a "$LOG_FILE") 2>&1
  STEP_T0=$(date +%s)
  echo "[$(ts)] [$STEP_NAME] === START (log: $LOG_FILE) ==="
  trap '_on_err $LINENO "$BASH_COMMAND"' ERR
  trap '_on_exit $?' EXIT
}

_on_err() { echo "[$(ts)] [$STEP_NAME] ERROR: line $1: $2" >&2; }

_on_exit() {
  local rc=$1 f
  if [ -f "$WORK_DIR/.cleanup.$$" ]; then
    while IFS= read -r f; do [ -n "$f" ] && rm -rf -- "$f"; done < "$WORK_DIR/.cleanup.$$"
    rm -f -- "$WORK_DIR/.cleanup.$$"
  fi
  local dur=$(( $(date +%s) - STEP_T0 ))
  if [ "$rc" -eq 0 ]; then
    echo "[$(ts)] [$STEP_NAME] === END result=OK duration=${dur}s ==="
    echo "$(ts) $STEP_NAME OK ${dur}s" >> "$STATE_DIR/steps.log"
  else
    echo "[$(ts)] [$STEP_NAME] === END result=FAIL rc=$rc duration=${dur}s ==="
    echo "$(ts) $STEP_NAME FAIL ${dur}s" >> "$STATE_DIR/steps.log"
  fi
  sleep 0.2   # tee가 마지막 줄을 쓸 시간
}

# 비밀값이 든 임시 파일(권한 600). 종료 시 삭제 ($(...) 안에서 불러도 되게 목록 파일에 기록)
mktemp_secret() {
  local f; f=$(mktemp "$WORK_DIR/.sec.XXXXXX"); chmod 600 "$f"; echo "$f" >> "$WORK_DIR/.cleanup.$$"; echo "$f"
}
mktemp_dir() { local d; d=$(mktemp -d "$WORK_DIR/tmp.XXXXXX"); echo "$d" >> "$WORK_DIR/.cleanup.$$"; echo "$d"; }

# ---- 단계 기록(재실행 시 건너뛰기) -------------------------------------
mark_done() { echo "$(ts)" > "$STATE_DIR/$1.done"; }
is_done()   { [ -f "$STATE_DIR/$1.done" ]; }

# ---- 승인 ---------------------------------------------------------------
# /dev/tty에서 y 입력을 받음. AUTO_APPROVE=1이면 자동 승인 후 AUTO_APPROVED 기록
confirm() {
  local msg="$1" ans=""
  if [ "$AUTO_APPROVE" = 1 ]; then
    log "AUTO_APPROVED: $msg"
    echo "$(ts) $STEP_NAME AUTO_APPROVED: $msg" >> "$STATE_DIR/approvals.log"
    return 0
  fi
  [ -r /dev/tty ] || die "승인 필요하나 /dev/tty 없음: $msg (무인 실행이면 AUTO_APPROVE=1)"
  printf '\n[%s] [%s] 승인 필요: %s\n계속하려면 y 입력: ' "$(ts)" "$STEP_NAME" "$msg" > /dev/tty
  read -r ans < /dev/tty || true
  if [ "$ans" = y ] || [ "$ans" = Y ]; then
    log "APPROVED: $msg"
    echo "$(ts) $STEP_NAME APPROVED: $msg" >> "$STATE_DIR/approvals.log"
  else
    log "REJECTED: $msg"
    echo "$(ts) $STEP_NAME REJECTED: $msg" >> "$STATE_DIR/approvals.log"
    exit 2
  fi
}

# ---- REST 호출 ----------------------------------------------------------
# 자격증명은 curl 설정 파일(-K, 권한 600)로 넘겨 프로세스 목록에 남지 않게 함
_curl_auth_file() { # $1=user $2=pass
  local f; f=$(mktemp_secret)
  printf 'user = "%s:%s"\n' "$1" "$(printf '%s' "$2" | sed 's/\\/\\\\/g; s/"/\\"/g')" > "$f"
  echo "$f"
}
setup_src_auth() { require_vars SRC_URL SRC_USER SRC_PASS; SRC_AUTH_FILE=$(_curl_auth_file "$SRC_USER" "$SRC_PASS"); }
setup_tgt_auth() { require_vars TGT_ADMIN_PASS; TGT_AUTH_FILE=$(_curl_auth_file admin "$TGT_ADMIN_PASS"); }

_CURL_OPTS=(-sS --connect-timeout 10 --retry 3 --retry-delay 2 --retry-connrefused)
# src_curl/tgt_curl <curl 인자...> : 본문은 stdout. 실패 판정은 호출자가 -w/--fail 등으로 함
src_curl() { curl "${_CURL_OPTS[@]}" --max-time "$HTTP_TIMEOUT" -K "$SRC_AUTH_FILE" "$@"; }
tgt_curl() { curl "${_CURL_OPTS[@]}" --max-time "$HTTP_TIMEOUT" -K "$TGT_AUTH_FILE" "$@"; }

# tgt_api METHOD PATH [JSON본문] : 2xx가 아니면 본문을 로그에 남기고 실패
tgt_api() {
  local m=$1 p=$2 body=${3:-} out code
  out=$(mktemp "$WORK_DIR/api.XXXXXX")
  if [ -n "$body" ]; then
    code=$(tgt_curl -X "$m" -H 'Content-Type: application/json' -o "$out" -w '%{http_code}' --data-binary "$body" "$TGT_URL/service/rest$p")
  else
    code=$(tgt_curl -X "$m" -o "$out" -w '%{http_code}' "$TGT_URL/service/rest$p")
  fi
  if [[ "$code" != 2* ]]; then
    echo "[$(ts)] [$STEP_NAME] API $m $p → HTTP $code: $(head -c 500 "$out")" >&2
    rm -f "$out"; return 1
  fi
  cat "$out"; rm -f "$out"
}

# paginate src|tgt "<경로?쿼리>" : continuationToken이 null이 될 때까지 items를 한 줄씩 JSON으로 출력
paginate() {
  local side=$1 path=$2 token="" sep url page
  [[ "$path" == *\?* ]] && sep='&' || sep='?'
  page=$(mktemp "$WORK_DIR/page.XXXXXX")
  while :; do
    url="${path}"; [ -n "$token" ] && url="${path}${sep}continuationToken=${token}"
    local base; [ "$side" = src ] && base=$SRC_URL || base=$TGT_URL
    local code
    code=$("${side}_curl" -o "$page" -w '%{http_code}' "$base/service/rest$url")
    [ "$code" = 200 ] || { echo "paginate $side $url → HTTP $code: $(head -c 300 "$page")" >&2; rm -f "$page"; return 1; }
    jq -c '.items[]' "$page"
    token=$(jq -r '.continuationToken // empty' "$page")
    [ -n "$token" ] || break
  done
  rm -f "$page"
}

# URL 경로 인코딩(세그먼트별)
urlpath() { jq -rn --arg p "$1" '$p|split("/")|map(@uri)|join("/")'; }

# 대상 Nexus 상태: writable이면 200
tgt_writable() { [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$TGT_URL/service/rest/v1/status/writable")" = 200 ]; }

# 3.18.1 UI 내부 RPC(extdirect)로 읽기 전용 조회 (설정 초안 생성용). $1=action $2=method $3=data(JSON)
src_extdirect() {
  src_curl -X POST -H 'Content-Type: application/json' -H 'X-Nexus-UI: true' \
    --data-binary "{\"action\":\"$1\",\"method\":\"$2\",\"data\":$3,\"type\":\"rpc\",\"tid\":1}" \
    "$SRC_URL/service/extdirect"
}

# 리포 포맷명 → 신규 REST 경로명 (maven2 → maven)
api_format() { [ "$1" = maven2 ] && echo maven || echo "$1"; }

# docker 레지스트리 인증 파일(skopeo --authfile용, 권한 600)
make_registry_authfile() { # 출력: 파일 경로
  local f; f=$(mktemp_secret)
  jq -n --arg s "${SRC_DOCKER_REGISTRY:-}" --arg sa "$(printf '%s:%s' "$SRC_USER" "$SRC_PASS" | base64 -w0)" \
        --arg t "${TGT_DOCKER_REGISTRY:-}" --arg ta "$(printf 'admin:%s' "$TGT_ADMIN_PASS" | base64 -w0)" \
     '{auths: ({} + (if $s != "" then {($s): {auth: $sa}} else {} end) + (if $t != "" then {($t): {auth: $ta}} else {} end))}' > "$f"
  echo "$f"
}
