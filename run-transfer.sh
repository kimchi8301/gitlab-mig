#!/bin/bash
# target(EE 최신)에서 direct transfer 시작
source "$(dirname "$0")/lib.sh"
T=$(mkpat gitlab-target); echo "$T" > .tgt_token
S=$(cat .src_token)
api $TGT "$T" PUT "/application/settings?bulk_import_enabled=true&allow_local_requests_from_web_hooks_and_services=true" >/dev/null
# 기여 매핑 확인용: alice 만 target 에 동일 이메일로 미리 생성
api $TGT "$T" POST /users --data-urlencode "username=alice" --data-urlencode "name=Alice" --data-urlencode "email=alice@dx.example.com" \
  --data-urlencode "password=Pw-$(openssl rand -hex 8)" --data-urlencode "skip_confirmation=true" | cut -c1-80; echo
api $TGT "$T" POST /bulk_imports -H "Content-Type: application/json" -d "{
 \"configuration\": {\"url\": \"http://gitlab-source\", \"access_token\": \"$S\"},
 \"entities\": [{\"source_type\": \"group_entity\", \"source_full_path\": \"dx-demo\", \"destination_slug\": \"dx-demo\", \"destination_namespace\": \"\", \"migrate_projects\": true}]
}"; echo
