#!/usr/bin/env bash
# GitLab AS-IS 토큰·키 현황 조사 (이관 전 선행 실행, 읽기 전용)
#
# Direct Transfer는 PAT·배포 토큰·배포 키·SSH 키를 옮기지 않는다 → 이관 전에 누가 무엇을 쓰는지 목록을 만든다.
# 소스 GitLab에 쓰기를 하지 않는다(GET 요청만).
#
# 사용:
#   export GITLAB_URL=https://gitlab.example.com     # AS-IS GitLab 주소
#   export GITLAB_TOKEN=...                          # 관리자 계정 PAT, read_api 범위면 충분 (파일에 쓰지 말 것)
#   bash 00-token-inventory.sh
# 선택 변수:
#   OUT_DIR=./token-inventory-<시각>   결과 폴더
#   LOG_DIR=$OUT_DIR                   로그 위치
#   EXPIRY_WARN_DAYS=30                만료 임박 기준(일)
#   STALE_DAYS=90                      장기 미사용 기준(일)
#   INCLUDE_KEYS=1                     사용자별 SSH 키 수 조사(사용자 수만큼 요청)
#   CURL_EXTRA="-k"                    사설 인증서일 때 등 curl 추가 옵션
#
# 결과 (CSV, 토큰 값은 API가 돌려주지 않으므로 포함되지 않음):
#   per-user.csv        사용자별 활성/만료/폐기 PAT 수, 만료 임박, 장기 미사용, 마지막 사용, SSH 키 수
#   pats.csv            PAT 전체(이름·범위·상태·만료·마지막 사용). 프로젝트·그룹 액세스 토큰(봇 사용자)과 impersonation 토큰 포함(구분 표시는 없음)
#   deploy-tokens.csv   인스턴스 전체 배포 토큰
#   deploy-keys.csv     인스턴스 전체 배포 키(연결된 프로젝트 포함)
#   summary.txt         요약
set -Eeuo pipefail

: "${GITLAB_URL:?GITLAB_URL 필요 (예: https://gitlab.example.com)}"
: "${GITLAB_TOKEN:?GITLAB_TOKEN 필요 (관리자 PAT, read_api). 환경변수로만 전달}"
: "${EXPIRY_WARN_DAYS:=30}"
: "${STALE_DAYS:=90}"
: "${INCLUDE_KEYS:=1}"
: "${CURL_EXTRA:=}"
TS=$(date +%Y%m%d-%H%M%S)
: "${OUT_DIR:=./token-inventory-$TS}"
: "${LOG_DIR:=$OUT_DIR}"
API="${GITLAB_URL%/}/api/v4"

for c in curl jq; do command -v "$c" >/dev/null || { echo "필요한 명령 없음: $c → 점프 서버(AS-IS GitLab 서버 아님)에 설치 후 실행" >&2; exit 1; }; done
mkdir -p "$OUT_DIR" "$LOG_DIR"
chmod 700 "$OUT_DIR"
LOG="$LOG_DIR/token-inventory-$TS.log"
exec > >(tee -a "$LOG") 2>&1

T0=$(date +%s)
log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*"; }
trap 'log "RESULT FAIL (line $LINENO, $(( $(date +%s) - T0 ))s)"' ERR
log "START token-inventory  url=$GITLAB_URL out=$OUT_DIR"

# 인증 헤더는 curl 설정 파일로 넘겨 프로세스 목록·로그에 토큰이 남지 않게 함
HDR=$(mktemp); chmod 600 "$HDR"; trap 'rm -f "$HDR"' EXIT
printf 'header = "PRIVATE-TOKEN: %s"\n' "$GITLAB_TOKEN" > "$HDR"

# GET 한 번 (본문은 stdout, 다음 페이지 번호는 $NEXT_PAGE)
api_get() {
  local url=$1 hdrs body code
  hdrs=$(mktemp)
  body=$(timeout 60 curl -sS $CURL_EXTRA -K "$HDR" -D "$hdrs" -w '\n%{http_code}' "$url") || { rm -f "$hdrs"; log "요청 실패: $url"; return 1; }
  code=${body##*$'\n'}; body=${body%$'\n'*}
  NEXT_PAGE=$(tr -d '\r' < "$hdrs" | awk -F': ' 'tolower($1)=="x-next-page"{print $2}')
  rm -f "$hdrs"
  case "$code" in
    200) printf '%s' "$body" ;;
    401|403) log "권한 없음($code): $url → 관리자 계정의 read_api 토큰인지 확인"; return 1 ;;
    *) log "HTTP $code: $url"; return 1 ;;
  esac
}

# 모든 페이지를 모아 하나의 JSON 배열로 출력
api_all() {
  local base=$1 sep page=1 out='[]' chunk
  [[ "$base" == *\?* ]] && sep='&' || sep='?'
  while :; do
    chunk=$(api_get "${base}${sep}per_page=100&page=${page}") || return 1
    out=$(jq -s 'add' <(printf '%s' "$out") <(printf '%s' "$chunk"))
    [ -n "${NEXT_PAGE:-}" ] || break
    page=$NEXT_PAGE
  done
  printf '%s' "$out"
}

# ---- 0. 접속·권한 확인 ----
me=$(api_get "$API/user")
is_admin=$(jq -r '.is_admin // false' <<<"$me")
ver=$(api_get "$API/version" | jq -r '.version')
log "접속 계정=$(jq -r .username <<<"$me") 관리자=$is_admin GitLab=$ver"
[ "$is_admin" = true ] || { log "관리자 계정이 아니면 다른 사용자의 토큰을 볼 수 없음 → 중단"; exit 1; }

NOW=$(date -u +%s)
WARN_TS=$(( NOW + EXPIRY_WARN_DAYS*86400 ))
STALE_TS=$(( NOW - STALE_DAYS*86400 ))

# ---- 1. 사용자 ----
log "1. 사용자 목록"
users=$(api_all "$API/users")
log "  사용자 $(jq length <<<"$users")명 (봇 $(jq '[.[]|select(.bot==true)]|length' <<<"$users")명 포함)"

# ---- 2. PAT 전체 (관리자: 모든 사용자) ----
log "2. 개인 액세스 토큰(PAT) 전체"
pats=$(api_all "$API/personal_access_tokens")
log "  PAT $(jq length <<<"$pats")개"

# 사용자 정보 붙이고 상태 판정: active / expired / revoked
jq -r --argjson users "$users" --argjson now "$NOW" '
  ($users | map({key: (.id|tostring), value: .}) | from_entries) as $u
  | ["user_id","username","user_state","bot","token_id","token_name","status","scopes","created_at","expires_at","last_used_at"],
    (.[] | . as $t | ($u[(.user_id|tostring)] // {}) as $usr
      | [ .user_id, ($usr.username // "?"), ($usr.state // "?"), ($usr.bot // false),
          .id, .name,
          (if .revoked then "revoked"
           elif (.expires_at != null and ((.expires_at + "T23:59:59Z")|fromdateiso8601) < $now) then "expired"
           else "active" end),
          (.scopes | join(" ")), .created_at, (.expires_at // ""), (.last_used_at // "")])
  | @csv' <<<"$pats" > "$OUT_DIR/pats.csv"

# ---- 3. 사용자별 SSH 키 수 (선택) ----
declare -A sshcnt=()
if [ "$INCLUDE_KEYS" = 1 ]; then
  log "3. 사용자별 SSH 키 수 (사람 사용자만)"
  while read -r uid; do
    sshcnt[$uid]=$(api_all "$API/users/$uid/keys" | jq length)
  done < <(jq -r '.[] | select(.bot != true) | .id' <<<"$users")
else
  log "3. SSH 키 조사 건너뜀 (INCLUDE_KEYS=0)"
fi
ssh_json=$(for k in "${!sshcnt[@]}"; do printf '{"k":"%s","v":%s}\n' "$k" "${sshcnt[$k]}"; done | jq -s 'map({key:.k, value:.v}) | from_entries')
[ -n "$ssh_json" ] || ssh_json='{}'

# ---- 4. 사용자별 요약 ----
log "4. 사용자별 요약"
jq -r --argjson users "$users" --argjson now "$NOW" --argjson warn "$WARN_TS" --argjson stale "$STALE_TS" --argjson ssh "$ssh_json" '
  def st: if .revoked then "revoked"
          elif (.expires_at != null and ((.expires_at + "T23:59:59Z")|fromdateiso8601) < $now) then "expired"
          else "active" end;
  def ts(s): if s == null then null else (s | sub("\\.[0-9]+";"") | sub("\\+00:00$";"Z") | fromdateiso8601) end;
  (group_by(.user_id) | map({key: (.[0].user_id|tostring), value: .}) | from_entries) as $byu
  | ["user_id","username","name","state","bot","pat_active","pat_expired","pat_revoked",
     "active_expiring_in_warn_days","active_no_expiry","active_unused_or_stale","last_used_at","ssh_keys"],
    ($users | sort_by(.username)[] | . as $usr
      | ($byu[(.id|tostring)] // []) as $t
      | ($t | map(select(st=="active"))) as $act
      | [ .id, .username, .name, .state, (.bot // false),
          ($act|length), ($t|map(select(st=="expired"))|length), ($t|map(select(st=="revoked"))|length),
          ($act|map(select(.expires_at != null and ((.expires_at + "T23:59:59Z")|fromdateiso8601) <= $warn))|length),
          ($act|map(select(.expires_at == null))|length),
          ($act|map(select(.last_used_at == null or ts(.last_used_at) < $stale))|length),
          ($t|map(.last_used_at // empty)|max // ""),
          ($ssh[(.id|tostring)] // "") ])
  | @csv' <<<"$pats" > "$OUT_DIR/per-user.csv"

# ---- 5. 배포 토큰·배포 키 (인스턴스 전체) ----
log "5. 배포 토큰·배포 키"
if dts=$(api_all "$API/deploy_tokens"); then
  jq -r '["id","name","username","scopes","expires_at","revoked","expired"],
         (.[] | [.id, .name, .username, (.scopes|join(" ")), (.expires_at // ""), (.revoked // false), (.expired // false)]) | @csv' \
    <<<"$dts" > "$OUT_DIR/deploy-tokens.csv"
else dts='[]'; log "  배포 토큰 조회 실패 → 건너뜀"; fi
if dks=$(api_all "$API/deploy_keys"); then
  jq -r '["id","title","created_at","expires_at","projects_with_write_access","projects_with_readonly_access"],
         (.[] | [.id, .title, .created_at, (.expires_at // ""),
                 ([.projects_with_write_access[]?.path_with_namespace] | join(" ")),
                 ([.projects_with_readonly_access[]?.path_with_namespace] | join(" "))]) | @csv' \
    <<<"$dks" > "$OUT_DIR/deploy-keys.csv"
else dks='[]'; log "  배포 키 조회 실패 → 건너뜀"; fi

# ---- 6. 요약 ----
{
  echo "GitLab 토큰·키 현황 ($GITLAB_URL, GitLab $ver, $(date '+%F %T'))"
  echo "기준: 만료 임박 ${EXPIRY_WARN_DAYS}일 이내, 장기 미사용 ${STALE_DAYS}일 이상"
  echo
  jq -r --argjson now "$NOW" --argjson users "$users" '
    def st: if .revoked then "revoked"
            elif (.expires_at != null and ((.expires_at + "T23:59:59Z")|fromdateiso8601) < $now) then "expired"
            else "active" end;
    ($users | map({key:(.id|tostring), value:(.bot // false)}) | from_entries) as $bot
    | (map(select(st=="active"))) as $a
    | "PAT 전체 \(length)개: 활성 \($a|length), 만료 \(map(select(st=="expired"))|length), 폐기 \(map(select(st=="revoked"))|length)",
      "  활성 PAT 보유 사용자: 사람 \($a|map(select($bot[(.user_id|tostring)]!=true))|map(.user_id)|unique|length)명, 봇(프로젝트·그룹 토큰) \($a|map(select($bot[(.user_id|tostring)]==true))|map(.user_id)|unique|length)개",
      "  활성 PAT 범위별: \($a|map(.scopes[])|group_by(.)|map("\(.[0])=\(length)")|join(", "))"' <<<"$pats"
  echo "배포 토큰 $(jq length <<<"$dts")개 (활성 $(jq '[.[]|select((.revoked//false)==false and (.expired//false)==false)]|length' <<<"$dts")), 배포 키 $(jq length <<<"$dks")개"
  [ "$INCLUDE_KEYS" = 1 ] && echo "SSH 키 보유 사용자 $(jq '[to_entries[]|select(.value>0)]|length' <<<"$ssh_json")명, 키 합계 $(jq '[.[]]|add // 0' <<<"$ssh_json")개"
  echo
  echo "활성 PAT가 많은 사용자 상위 10:"
  awk -F, 'NR>1 && $6+0>0 {gsub(/"/,"",$2); print $6+0, $2}' "$OUT_DIR/per-user.csv" | sort -rn | head -10 | sed 's/^/  /'
  echo
  echo "이관 후 할 일: 활성 PAT·배포 토큰·배포 키·SSH 키는 Direct Transfer로 옮겨지지 않음"
  echo "  → 소유자에게 재발급 안내(per-user.csv), Jenkins 등 자동화가 쓰는 토큰은 사용처 확인 후 대상에서 재발급"
} | tee "$OUT_DIR/summary.txt"

chmod 600 "$OUT_DIR"/*.csv "$OUT_DIR"/summary.txt
log "RESULT OK ($(( $(date +%s) - T0 ))s) → $OUT_DIR"
