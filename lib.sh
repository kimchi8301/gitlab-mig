#!/bin/bash
# 공통 함수: PAT 발급, API 호출
set -euo pipefail
export MSYS_NO_PATHCONV=1
SRC=http://localhost:8081; TGT=http://localhost:8082
mkpat() { # $1=container
  docker exec "$1" gitlab-rails runner "u=User.find_by_username('root'); t=u.personal_access_tokens.create!(name:'dx-'+Time.now.to_i.to_s, scopes:[:api], expires_at: 30.days.from_now); puts t.token" 2>/dev/null | tail -1
}
api() { # $1=base $2=token $3=method $4=path [curl args...]
  local b=$1 t=$2 m=$3 p=$4; shift 4
  curl -sS -X "$m" -H "PRIVATE-TOKEN: $t" "$b/api/v4$p" "$@"
}
