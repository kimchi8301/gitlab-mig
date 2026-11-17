#!/usr/bin/env bash
# 04. 설정 재생성(신규 Nexus REST API): realm, 익명 접근, blob store, 리포(hosted→proxy→group), 기본 리포 정리, 역할, 사용자
# 입력: $CONFIG_DIR/repos.json roles.json users.json (00이 만든 초안을 검토한 것)
# 재실행 안전: 있으면 PUT으로 갱신, 없으면 POST로 생성. 기존 사용자 비밀번호는 건드리지 않음
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 04-config
require_cmds curl jq
setup_tgt_auth
: "${BLOB_STORE_TYPE:=file}"
: "${ANONYMOUS_ACCESS:=false}"
: "${REALMS:=NexusAuthenticatingRealm,DockerToken,NpmToken}"
: "${DELETE_DEFAULT_REPOS:=1}"

R="$CONFIG_DIR/repos.json"; RO="$CONFIG_DIR/roles.json"; US="$CONFIG_DIR/users.json"
for f in "$R" "$RO" "$US"; do [ -f "$f" ] || die "설정 파일 없음: $f (00-preflight로 초안 생성)"; jq empty "$f" || die "JSON 오류: $f"; done
tgt_writable || die "대상 Nexus가 응답하지 않음: $TGT_URL"

# ---- realm ----
want=$(jq -cn --arg r "$REALMS" '$r|split(",")|map(gsub("^\\s+|\\s+$";""))')
have=$(tgt_api GET /v1/security/realms/active | jq -c .)
if [ "$want" = "$have" ]; then log "realm 변경 없음: $have"; else tgt_api PUT /v1/security/realms/active "$want" >/dev/null; log "realm 설정: $want"; fi

# ---- 익명 접근 ----
anon=$(tgt_api GET /v1/security/anonymous)
if [ "$(echo "$anon" | jq -r .enabled)" = "$ANONYMOUS_ACCESS" ]; then
  log "익명 접근 변경 없음: $ANONYMOUS_ACCESS"
else
  tgt_api PUT /v1/security/anonymous "$(echo "$anon" | jq -c --argjson e "$ANONYMOUS_ACCESS" '.enabled=$e')" >/dev/null
  log "익명 접근: $ANONYMOUS_ACCESS"
fi

# ---- blob store ----
existing_bs=$(tgt_api GET /v1/blobstores | jq -r '.[].name')
for bs in $(jq -r '[.[].payload.storage.blobStoreName // "default"]|unique|.[]' "$R"); do
  if grep -qx "$bs" <<<"$existing_bs"; then log "blob store 있음: $bs"; continue; fi
  case "$BLOB_STORE_TYPE" in
    file) tgt_api POST /v1/blobstores/file "$(jq -cn --arg n "$bs" '{name:$n, path:$n}')" >/dev/null ;;
    s3)   require_vars S3_BUCKET S3_REGION
          tgt_api POST /v1/blobstores/s3 "$(jq -cn --arg n "$bs" --arg b "$S3_BUCKET" --arg r "$S3_REGION" \
                 '{name:$n, bucketConfiguration:{bucket:{region:$r, name:$b, prefix:$n, expiration:3}}}')" >/dev/null ;;
    *) die "BLOB_STORE_TYPE는 file 또는 s3" ;;
  esac
  log "blob store 생성: $bs ($BLOB_STORE_TYPE)"
done

# ---- 리포 ----
cur=$(tgt_api GET /v1/repositories)
n_new=0; n_upd=0
while IFS= read -r ent; do
  name=$(jq -r .payload.name <<<"$ent"); fmt=$(jq -r .format <<<"$ent"); type=$(jq -r .type <<<"$ent")
  af=$(api_format "$fmt"); payload=$(jq -c .payload <<<"$ent")
  ex=$(jq -c --arg n "$name" '.[]|select(.name==$n)' <<<"$cur")
  if [ -n "$ex" ]; then
    exf=$(jq -r .format <<<"$ex"); ext=$(jq -r .type <<<"$ex")
    [ "$exf/$ext" = "$fmt/$type" ] || die "리포 $name 가 이미 $exf/$ext 로 있음(설정은 $fmt/$type) → 수동 정리 필요"
    tgt_api PUT "/v1/repositories/$af/$type/$(urlpath "$name")" "$payload" >/dev/null
    n_upd=$((n_upd+1)); log "리포 갱신: $name ($fmt/$type)"
  else
    tgt_api POST "/v1/repositories/$af/$type" "$payload" >/dev/null
    n_new=$((n_new+1)); log "리포 생성: $name ($fmt/$type)"
  fi
done < <(jq -c 'sort_by(if .type=="hosted" then 0 elif .type=="proxy" then 1 else 2 end)[]' "$R")
log "리포: 생성 $n_new, 갱신 $n_upd"

# ---- 신규 설치 기본 리포 정리 (repos.json에 없고 비어 있는 것만) ----
if [ "$DELETE_DEFAULT_REPOS" = 1 ]; then
  for d in nuget-group maven-public nuget-hosted nuget.org-proxy maven-releases maven-snapshots maven-central; do
    jq -e --arg n "$d" 'any(.[]; .payload.name==$n)' "$R" >/dev/null && continue
    tgt_api GET /v1/repositories | jq -e --arg n "$d" 'any(.[]; .name==$n)' >/dev/null || continue
    cnt=$(paginate tgt "/v1/components?repository=$d" | wc -l)
    if [ "$cnt" -gt 0 ]; then warn "기본 리포 $d 에 컴포넌트 ${cnt}개 → 삭제 안 함"; continue; fi
    tgt_api DELETE "/v1/repositories/$d" >/dev/null && log "기본 리포 삭제: $d"
  done
fi

# ---- 역할 ----
while IFS= read -r role; do
  id=$(jq -r .id <<<"$role")
  if [ "$(tgt_curl -o /dev/null -w '%{http_code}' "$TGT_URL/service/rest/v1/security/roles/$(urlpath "$id")")" = 200 ]; then
    tgt_api PUT "/v1/security/roles/$(urlpath "$id")" "$role" >/dev/null; log "역할 갱신: $id"
  else
    tgt_api POST /v1/security/roles "$role" >/dev/null; log "역할 생성: $id"
  fi
done < <(jq -c '.[] | {id, name, description: (.description // ""), privileges: (.privileges // []), roles: (.roles // [])}' "$RO")

# ---- 사용자 (로컬 사용자만. 비밀번호는 USER_INITIAL_PASSWORD로 신규 생성 시에만 지정) ----
n_cu=0
while IFS= read -r u; do
  id=$(jq -r .userId <<<"$u")
  ex=$(tgt_api GET "/v1/security/users?source=default&userId=$(urlpath "$id")" | jq -c --arg i "$id" '.[]|select(.userId==$i)')
  if [ -n "$ex" ]; then
    body=$(jq -c --argjson u "$u" '. + {firstName:$u.firstName, lastName:$u.lastName, emailAddress:$u.emailAddress, status:$u.status, roles:$u.roles}' <<<"$ex")
    tgt_api PUT "/v1/security/users/$(urlpath "$id")" "$body" >/dev/null; log "사용자 갱신(비밀번호 유지): $id"
  else
    require_vars USER_INITIAL_PASSWORD
    body=$(jq -c --arg p "$USER_INITIAL_PASSWORD" '{userId, firstName, lastName, emailAddress, status: (.status // "active"), roles, password:$p}' <<<"$u")
    tgt_api POST /v1/security/users "$body" >/dev/null; log "사용자 생성: $id"; n_cu=$((n_cu+1))
  fi
done < <(jq -c '.[]' "$US")
[ "$n_cu" -eq 0 ] || warn "신규 사용자 ${n_cu}명은 초기 비밀번호로 생성됨 → 사용자별 비밀번호 재설정 안내 필요"

log "수동 설정 남음: LDAP 연결, Base URL, 스케줄 태스크(백업·cleanup), cleanup 정책, HTTPS/리버스 프록시"
mark_done 04-config
