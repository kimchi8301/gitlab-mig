#!/bin/bash
# source 그룹(하위그룹·프로젝트 포함)의 CI/CD 변수를 target 동일 경로로 복사 (멱등: 있으면 PUT, 없으면 POST)
# 사용법: SRC_TOKEN=... TGT_TOKEN=... ./sync-variables.sh [source_group_path]
source "$(dirname "$0")/lib.sh"
ROOT=${1:-dx-demo}
: "${SRC_TOKEN:?SRC_TOKEN 필요}" "${TGT_TOKEN:?TGT_TOKEN 필요}"
PY=$(command -v python || command -v python3); export PYTHONUTF8=1
py() { "$PY" "$@" | tr -d '\r'; }
enc() { py -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1],safe=""))' "$1"; }
s() { api $SRC "$SRC_TOKEN" "$@" --max-time 60; }
t() { api $TGT "$TGT_TOKEN" "$@" --max-time 60; }

# 변수 JSON 배열 → 탭 구분 행 (value 는 base64 로 전달해 개행·특수문자 보존)
rows() { py -c '
import sys,json,base64
for v in json.load(sys.stdin):
    if v.get("hidden"): print("HIDDEN\t"+v["key"]); continue
    print("\t".join([v["key"],v["variable_type"],str(v["protected"]).lower(),str(v["masked"]).lower(),
      str(v.get("raw",False)).lower(),v["environment_scope"],base64.b64encode((v["value"] or "").encode()).decode(),v.get("description") or ""]))'; }

sync_scope() { # $1=groups|projects $2=full_path
  local kind=$1 p; p=$(enc "$2")
  local data; data=$(s GET "/$kind/$p/variables?per_page=100")
  echo "$data" | rows | while IFS=$'\t' read -r key typ prot mask raw scope b64 desc; do
    if [ "$key" = HIDDEN ]; then echo "  SKIP $typ (hidden: 값 읽기 불가)"; continue; fi
    local val; val=$(printf %s "$b64" | base64 -d)
    local args=(--data-urlencode "key=$key" --data-urlencode "value=$val" -d "variable_type=$typ" -d "protected=$prot"
      -d "masked=$mask" -d "raw=$raw" --data-urlencode "environment_scope=$scope" --data-urlencode "description=$desc")
    local q="filter%5Benvironment_scope%5D=$(enc "$scope")" code op
    code=$(t GET "/$kind/$p/variables/$key?$q" -w '%{http_code}' 2>/dev/null | tail -c 3)
    if [ "$code" = 200 ]; then op=PUT; t PUT "/$kind/$p/variables/$key?$q" "${args[@]}" -w '%{http_code}' >"$TMPF" 2>&1
    else op=POST; t POST "/$kind/$p/variables" "${args[@]}" -w '%{http_code}' >"$TMPF" 2>&1; fi
    code=$(tail -c 3 "$TMPF")
    echo "  $op $key [$scope] -> $code $([[ $code == 2* ]] || head -c 200 "$TMPF")"
  done
}

TMPF=$(mktemp); trap 'rm -f "$TMPF"' EXIT
GID=$(s GET "/groups/$(enc "$ROOT")" | py -c 'import sys,json;print(json.load(sys.stdin)["id"])')
GROUPS_=$( { echo "$ROOT"; s GET "/groups/$GID/descendant_groups?per_page=100" | py -c 'import sys,json;[print(g["full_path"]) for g in json.load(sys.stdin)]'; } )
PROJS=$(s GET "/groups/$GID/projects?include_subgroups=true&per_page=100" | py -c 'import sys,json;[print(p["path_with_namespace"]) for p in json.load(sys.stdin)]')
for g in $GROUPS_; do echo "group $g"; sync_scope groups "$g"; done
for p in $PROJS; do echo "project $p"; sync_scope projects "$p"; done
