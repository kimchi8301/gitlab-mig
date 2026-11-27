#!/usr/bin/env bash
# Nexus 수치 수집(읽기 전용, GET만): 리포 목록, 리포별 컴포넌트 수, asset 경로+sha1, 사용자 목록
# - source/ 와 server/ 에 같은 파일이 있음(한쪽을 고치면 다른 쪽도 같게 유지. local-test가 cmp로 확인)
# - 3.18(OrientDB) ~ 3.98(H2/PostgreSQL) 공통으로 쓰는 REST만 사용
# 사용: INV_URL=http://localhost:8081 INV_USER=admin INV_PASS=... nexus-inventory.sh <출력 디렉터리>
# 출력: version.txt repos.tsv components.tsv assets/<리포>.tsv users.txt summary.txt
# 주의: asset 목록은 페이지당 10건이라 요청 수 = asset 수/10 정도. CE(3.77+)는 하루 요청 한도에 포함됨
# 범위(INV_MODE):
#  full   : hosted·proxy 모두 컴포넌트 수 + asset(경로·sha1) (소규모용, 기본값)
#  hosted : hosted만 컴포넌트 수 + asset. proxy(캐시, 원격에서 다시 받을 수 있음)는 리포 목록만 비교
#  count  : hosted 컴포넌트 수만(가장 빠름)
#  INV_ASSET_SKIP(정규식): hosted 모드에서 asset 목록 없이 컴포넌트 수만 볼 리포(예: '^docker-registry$')
#  실측(온프렘 db 사본, 3.18.1): asset 1페이지 약 0.4s → asset 135,701개 full = 약 1.6시간·요청 약 17,000건
set -Eeuo pipefail
OUT=${1:?출력 디렉터리}
: "${INV_URL:?}" "${INV_USER:?}" "${INV_PASS:?}"
: "${INV_TIMEOUT:=120}"
INV_URL=${INV_URL%/}
command -v jq >/dev/null || { echo "jq 필요" >&2; exit 1; }
mkdir -p "$OUT/assets"
AUTH=$(mktemp); chmod 600 "$AUTH"; trap 'rm -f "$AUTH" "$OUT/.page"' EXIT
printf 'user = "%s:%s"\n' "$INV_USER" "$(printf '%s' "$INV_PASS" | sed 's/\\/\\\\/g; s/"/\\"/g')" > "$AUTH"
c() { curl -sS --connect-timeout 10 --max-time "$INV_TIMEOUT" --retry 3 --retry-delay 2 -K "$AUTH" "$@"; }

get200() { # $1=경로 → 본문을 .page 에, 코드 반환
  c -o "$OUT/.page" -w '%{http_code}' "$INV_URL/service/rest$1"
}
paginate() { # $1=경로 → items 를 한 줄씩
  local p=$1 tok="" sep code
  [[ "$p" == *\?* ]] && sep='&' || sep='?'
  while :; do
    code=$(get200 "${p}${tok:+${sep}continuationToken=$tok}")
    [ "$code" = 200 ] || { echo "GET $p → HTTP $code: $(head -c 200 "$OUT/.page")" >&2; return 1; }
    jq -c '.items[]' "$OUT/.page"
    tok=$(jq -r '.continuationToken // empty' "$OUT/.page")
    [ -n "$tok" ] || break
  done
}
uri() { jq -rn --arg v "$1" '$v|@uri'; }

# 버전 (Server 헤더)
c -sI "$INV_URL/service/rest/v1/status" | tr -d '\r' | awk -F': ' 'tolower($1)=="server"{print $2}' > "$OUT/version.txt"

# 리포 목록
[ "$(get200 /v1/repositories)" = 200 ] || { echo "리포 목록 조회 실패" >&2; exit 1; }
jq -r '.[] | [.name, .format, .type] | @tsv' "$OUT/.page" | LC_ALL=C sort > "$OUT/repos.tsv"

# hosted·proxy 리포별 컴포넌트 수와 asset(경로, sha1). group은 실데이터가 없어 제외
: "${INV_MODE:=full}" "${INV_ASSET_SKIP:=}"
: > "$OUT/components.tsv"
rm -f "$OUT/assets/"*.tsv
while IFS=$'\t' read -r name fmt type; do
  [ "$type" = group ] && continue
  [ "$INV_MODE" != full ] && [ "$type" != hosted ] && continue
  n=$(paginate "/v1/components?repository=$(uri "$name")" | wc -l)
  printf '%s\t%s\n' "$name" "$n" >> "$OUT/components.tsv"
  [ "$INV_MODE" = count ] && continue
  if [ -n "$INV_ASSET_SKIP" ] && grep -qE "$INV_ASSET_SKIP" <<<"$name"; then continue; fi
  paginate "/v1/assets?repository=$(uri "$name")" \
    | jq -r '[(.path | ltrimstr("/")), (.checksum.sha1 // "-")] | @tsv' | LC_ALL=C sort > "$OUT/assets/$name.tsv"
done < "$OUT/repos.tsv"

# 사용자(로컬 realm). 3.18은 beta, 3.2x+는 v1
if [ "$(get200 /v1/security/users)" != 200 ]; then
  [ "$(get200 /beta/security/users)" = 200 ] || { echo "사용자 목록 조회 실패" >&2; exit 1; }
fi
jq -r '.[].userId' "$OUT/.page" | LC_ALL=C sort > "$OUT/users.txt"

{
  echo "version: $(cat "$OUT/version.txt")"
  echo "mode: $INV_MODE${INV_ASSET_SKIP:+ (asset 생략: $INV_ASSET_SKIP)}"
  echo "repos: $(wc -l < "$OUT/repos.tsv")"
  echo "components: $(awk -F'\t' '{s+=$2} END{print s+0}' "$OUT/components.tsv")"
  echo "assets: $(cat "$OUT/assets/"*.tsv 2>/dev/null | wc -l)"
  echo "users: $(wc -l < "$OUT/users.txt")"
} > "$OUT/summary.txt"
cat "$OUT/summary.txt"
