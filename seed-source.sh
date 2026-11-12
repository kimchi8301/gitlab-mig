#!/bin/bash
# source(CE 17.1.2)에 샘플 사용자·그룹·프로젝트·CI/CD 변수 생성
source "$(dirname "$0")/lib.sh"
T=$(mkpat gitlab-source); echo "$T" > .src_token
a() { api $SRC "$T" "$@"; echo; }
a PUT "/application/settings?bulk_import_enabled=true" >/dev/null
for u in alice bob; do
  a POST /users --data-urlencode "username=$u" --data-urlencode "name=${u^}" --data-urlencode "email=$u@dx.example.com" \
    --data-urlencode "password=Pw-$(openssl rand -hex 8)" --data-urlencode "skip_confirmation=true" --data-urlencode "public_email=$u@dx.example.com"
done
UA=$(api $SRC "$T" GET "/users?username=alice" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
UB=$(api $SRC "$T" GET "/users?username=bob" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
# public_email 은 사용자 본인 설정이라 rails 로 보정
docker exec gitlab-source gitlab-rails runner "%w[alice bob].each{|n| u=User.find_by_username(n); u.update!(public_email: u.email)}" >/dev/null 2>&1
G=$(api $SRC "$T" POST /groups -d "name=dx-demo&path=dx-demo&visibility=private" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
SG=$(api $SRC "$T" POST /groups -d "name=backend&path=backend&parent_id=$G" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
a POST /groups/$G/members -d "user_id=$UA&access_level=30"
a POST /groups/$G/members -d "user_id=$UB&access_level=40"
a POST /groups/$G/variables -d "key=GROUP_VAR&value=group-value-123"
a POST /groups/$G/labels -d "name=bug&color=#ff0000"
P=$(api $SRC "$T" POST /projects -d "name=sample-app&path=sample-app&namespace_id=$SG&initialize_with_readme=true" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
a POST "/projects/$P/repository/files/.gitlab-ci.yml" --data-urlencode "branch=main" --data-urlencode "commit_message=add ci" \
  --data-urlencode 'content=test:
  script:
    - echo "PROJ_VAR=$PROJ_VAR GROUP_VAR=$GROUP_VAR"'
a POST "/projects/$P/repository/files/app.py" --data-urlencode "branch=main" --data-urlencode "commit_message=add app" --data-urlencode 'content=print("hello direct transfer")'
a POST /projects/$P/repository/branches -d "branch=feature-x&ref=main"
a POST "/projects/$P/repository/files/feature.txt" --data-urlencode "branch=feature-x" --data-urlencode "commit_message=feature" --data-urlencode "content=feature"
a POST /projects/$P/merge_requests -d "source_branch=feature-x&target_branch=main&title=Feature X&assignee_id=$UA"
a POST /projects/$P/issues -d "title=Sample bug&labels=bug&assignee_ids[]=$UB"
a POST /projects/$P/milestones -d "title=v1.0"
a POST /projects/$P/variables -d "key=PROJ_VAR&value=proj-secret-456&masked=true"
a POST /projects/$P/variables -d "key=PROJ_PLAIN&value=plain-value"
a POST /projects/$P/members -d "user_id=$UA&access_level=40"
echo "SRC group=$G subgroup=$SG project=$P"
