#!/bin/bash
# source 의 사람 사용자(봇·root 제외)를 target 에 없으면 생성 (이메일 기준 존재 확인, 비밀번호 랜덤+첫 로그인 시 변경 강제)
# SSH 키는 신규·기존 사용자 모두 동기화(이미 있으면 SKIP). 재실행해도 멱등.
# 사용법: SRC_TOKEN=... TGT_TOKEN=... ./sync-users.sh
source "$(dirname "$0")/lib.sh"
: "${SRC_TOKEN:?SRC_TOKEN 필요}" "${TGT_TOKEN:?TGT_TOKEN 필요}"
PY=$(command -v python || command -v python3); export PYTHONUTF8=1
py() { "$PY" "$@" | tr -d '\r'; }
enc() { py -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1],safe=""))' "$1"; }
s() { api $SRC "$SRC_TOKEN" "$@" --max-time 60 </dev/null; }
t() { api $TGT "$TGT_TOKEN" "$@" --max-time 60 </dev/null; }
jcount() { py -c 'import sys,json;print(len(json.load(sys.stdin)))'; }

sync_keys() { # $1=source user id $2=target user id
  s GET "/users/$1/keys" | py -c '
import sys,json
for k in json.load(sys.stdin): print(k["title"]+"\t"+k["key"]+"\t"+(k.get("expires_at") or ""))' |
  while IFS=$'\t' read -r title key exp; do
    body=$(t POST "/users/$2/keys" --data-urlencode "title=$title" --data-urlencode "key=$key" \
      ${exp:+--data-urlencode "expires_at=$exp"} -w ' HTTP%{http_code}')
    code=${body##* HTTP}
    if [[ $code == 2* ]]; then echo "  ssh key '$title' -> $code"
    elif [[ $body == *"already been taken"* ]]; then echo "  ssh key '$title' -> SKIP(exists)"
    else echo "  ssh key '$title' -> $code ${body:0:200}"; fi
  done
}

page=1
while :; do
  data=$(s GET "/users?per_page=100&page=$page&exclude_internal=true&without_project_bots=true")
  [ "$(echo "$data" | jcount)" = 0 ] && break
  echo "$data" | py -c '
import sys,json
for u in json.load(sys.stdin):
    if u["username"]=="root" or u.get("bot"): continue
    print("\t".join([str(u["id"]),u["username"],u["name"],u.get("email") or "",u["state"]]))' |
  while IFS=$'\t' read -r sid uname name email state; do
    [ -z "$email" ] && { echo "SKIP $uname (email 미노출: admin 토큰 필요)"; continue; }
    found=$(t GET "/users?search=$(enc "$email")" | py -c '
import sys,json
print(next((str(u["id"]) for u in json.load(sys.stdin) if (u.get("email") or "").lower()==sys.argv[1].lower()),""))' "$email")
    if [ -n "$found" ]; then echo "EXISTS $uname <$email> id=$found"; sync_keys "$sid" "$found"; continue; fi
    tu=$uname; [ "$(t GET "/users?username=$(enc "$uname")" | jcount)" != 0 ] && tu="${uname}_src"  # username 충돌 시 접미사
    pw="Tmp-$(openssl rand -hex 12)!"   # 출력·저장하지 않음. 사용자는 '비밀번호 찾기'로 재설정
    res=$(t POST /users --data-urlencode "username=$tu" --data-urlencode "name=$name" --data-urlencode "email=$email" \
      --data-urlencode "password=$pw" -d "skip_confirmation=true")
    tid=$(echo "$res" | py -c 'import sys,json;print(json.load(sys.stdin).get("id",""))' 2>/dev/null)
    [ -z "$tid" ] && { echo "FAIL $uname: ${res:0:200}"; continue; }
    # 첫 로그인 시 비밀번호 변경 강제 (REST 파라미터 없음 → rails)
    timeout 240 docker exec gitlab-target gitlab-rails runner "User.find($tid).update_columns(password_expires_at: Time.now)" </dev/null >/dev/null 2>&1
    [ "$state" = blocked ] && t POST "/users/$tid/block" >/dev/null
    echo "CREATED $tu <$email> id=$tid state_src=$state"
    sync_keys "$sid" "$tid"
  done
  page=$((page+1))
done
