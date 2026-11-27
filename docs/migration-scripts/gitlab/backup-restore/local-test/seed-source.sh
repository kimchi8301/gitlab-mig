#!/usr/bin/env bash
# 로컬 소스(mig-gbr-src) 시험 데이터 — 온프렘 구성 요소를 작게 흉내 냄
#  - 사용자 4(+LDAP identity 1)·SSH 키 1·그룹 2·프로젝트 2(커밋·브랜치·MR·댓글)·이슈 7·라벨 2·스니펫 1·CI 변수 3
#  - 보호 브랜치(기본 main + release/*), 웹훅(jenkinsdev 흉내) 2, 배포 키 2, LFS 객체 3(app)
#  - 온프렘 파일 구조: sshd 호스트 키, /etc/gitlab/ssh_host_*(다른 키), /etc/gitlab/ssl 자가서명 인증서,
#    /var/opt/gitlab/backups → /DATA/backups(없음) 끊어진 링크, /BACKUP 디스크
# 소스 컨테이너 안에서 root로 실행. 이미 mig-gbr 그룹이 있으면 데이터 생성은 건너뜀. VERIFY_PASS는 환경변수로 받음
set -Eeuo pipefail
: "${VERIFY_PASS:?}"
U=http://127.0.0.1:8880/api/v4
W=$(mktemp -d); chmod 700 "$W"; trap 'rm -rf "$W"' EXIT

# ---- 파일 구조 (재실행 안전) ----
[ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -A >/dev/null
for t in ed25519 ecdsa rsa; do
  [ -f /etc/gitlab/ssh_host_${t}_key ] || ssh-keygen -q -t $t -N '' -f /etc/gitlab/ssh_host_${t}_key
done
mkdir -p /etc/gitlab/ssl /etc/gitlab/trusted-certs
[ -f /etc/gitlab/ssl/gitlabtest.mig-gbr.local.crt ] || openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=gitlab.mig-gbr.local \
  -keyout /etc/gitlab/ssl/gitlabtest.mig-gbr.local.key -out /etc/gitlab/ssl/gitlabtest.mig-gbr.local.crt 2>/dev/null
chmod 600 /etc/gitlab/ssl/*.key
mkdir -p /BACKUP /DATA
if [ ! -L /var/opt/gitlab/backups ]; then
  rmdir /var/opt/gitlab/backups 2>/dev/null || mv /var/opt/gitlab/backups /var/opt/gitlab/backups_seed_old
  ln -s /DATA/backups /var/opt/gitlab/backups
fi
echo "backups 링크: $(readlink /var/opt/gitlab/backups), 대상 존재: $([ -e /var/opt/gitlab/backups ] && echo 예 || echo 아니오)"

tokf="$W/tok"
timeout 600 gitlab-rails runner '
t = User.find_by_username("root").personal_access_tokens.create!(name: "mig-gbr-seed", scopes: [:api, :sudo], expires_at: 1.day.from_now)
puts "TOKEN=#{t.token}"' | sed -n 's/^TOKEN=//p' > "$tokf"
[ -s "$tokf" ] || { echo "PAT 생성 실패"; exit 1; }
H="PRIVATE-TOKEN: $(cat "$tokf")"
api() { local m=$1 p=$2; shift 2; curl -fsS --max-time 60 -X "$m" -H "$H" "$U$p" "$@"; }
jid() { sed -E 's/^\{"id":([0-9]+).*/\1/'; }
cleanup_pat() { api DELETE /personal_access_tokens/self >/dev/null 2>&1 || true; }
trap 'cleanup_pat; rm -rf "$W" "${L:-}"' EXIT

if api GET "/groups/mig-gbr" >/dev/null 2>&1; then echo "이미 시드됨"; exit 0; fi

# 웹훅이 사설 IP를 쓸 수 있게(온프렘 jenkinsdev와 같은 사내망 대상)
api PUT /application/settings -d allow_local_requests_from_web_hooks_and_services=true >/dev/null

for u in alice bob carol; do
  api POST /users --data-urlencode "username=$u" --data-urlencode "email=$u@mig-gbr.local" --data-urlencode "name=$u" \
    --data-urlencode "password=$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')" -d skip_confirmation=true >/dev/null
done
vid=$(api POST /users --data-urlencode "username=mig-verify" --data-urlencode "email=mig-verify@mig-gbr.local" \
  --data-urlencode "name=mig-verify" --data-urlencode "password=$VERIFY_PASS" -d skip_confirmation=true | jid)
ssh-keygen -q -t ed25519 -N '' -C alice@mig-gbr -f "$W/alice"
aid=$(api GET "/users?username=alice" | sed -E 's/^\[\{"id":([0-9]+).*/\1/')
api POST "/users/$aid/keys" -d title=alice-laptop --data-urlencode "key=$(cat "$W/alice.pub")" >/dev/null

gid=$(api POST /groups -d name=mig-gbr -d path=mig-gbr -d visibility=private | jid)
sid=$(api POST /groups -d name=sub -d path=sub -d parent_id="$gid" -d visibility=private | jid)
api POST "/groups/$gid/members" -d user_id="$vid" -d access_level=30 >/dev/null
api POST "/groups/$gid/variables" -d key=GROUP_VAR -d value=group-value >/dev/null

app=$(api POST /projects -d name=app -d path=app -d namespace_id="$gid" -d initialize_with_readme=true | jid)
lib=$(api POST /projects -d name=lib -d path=lib -d namespace_id="$sid" -d initialize_with_readme=true | jid)
for i in 1 2 3; do
  api POST "/projects/$app/repository/commits" -H 'Content-Type: application/json' \
    --data "{\"branch\":\"main\",\"commit_message\":\"seed commit $i\",\"actions\":[{\"action\":\"create\",\"file_path\":\"src/file$i.txt\",\"content\":\"seed $i\"}]}" >/dev/null
done

# LFS 객체 3개: 저장소(LfsObject + 파일)에 넣고 포인터 파일을 커밋(온프렘 LFS 1,624개·21G의 축소판)
L=$(mktemp -d); chown git:git "$L"; chmod 700 "$L"   # CarrierWave가 파일을 옮기므로 git 소유 폴더
for n in 1 2 3; do head -c $((n * 300 * 1024)) /dev/urandom > "$L/blob$n.bin"; done
chown git:git "$L"/blob*.bin
timeout 600 gitlab-rails runner "
p = Project.find($app)
(1..3).each do |n|
  f = '$L/blob' + n.to_s + '.bin'
  oid = Digest::SHA256.file(f).hexdigest
  sz = File.size(f)
  o = LfsObject.find_by(oid: oid) || LfsObject.create!(oid: oid, size: sz, file: File.open(f))
  LfsObjectsProject.find_or_create_by!(project: p, lfs_object: o)
  puts [n, oid, sz].join(' ')
end" > "$W/lfs.txt"
acts='{"action":"create","file_path":".gitattributes","content":"*.bin filter=lfs diff=lfs merge=lfs -text\n"}'
while read -r n oid size; do
  acts="$acts,{\"action\":\"create\",\"file_path\":\"assets/blob$n.bin\",\"content\":\"version https://git-lfs.github.com/spec/v1\\noid sha256:$oid\\nsize $size\\n\"}"
done < "$W/lfs.txt"
api POST "/projects/$app/repository/commits" -H 'Content-Type: application/json' \
  --data "{\"branch\":\"main\",\"commit_message\":\"add lfs assets\",\"actions\":[$acts]}" >/dev/null

api POST "/projects/$app/repository/branches" -d branch=feature -d ref=main >/dev/null
api POST "/projects/$app/repository/branches" -d branch=release/1.0 -d ref=main >/dev/null
api POST "/projects/$app/protected_branches" --data-urlencode "name=release/*" -d push_access_level=40 -d merge_access_level=40 >/dev/null
api POST "/projects/$app/repository/commits" -H 'Content-Type: application/json' \
  --data '{"branch":"feature","commit_message":"feature work","actions":[{"action":"create","file_path":"feature.txt","content":"feature"}]}' >/dev/null
mr=$(api POST "/projects/$app/merge_requests" -d source_branch=feature -d target_branch=main -d title="Feature MR" | sed -E 's/.*"iid":([0-9]+).*/\1/')
for i in 1 2 3; do api POST "/projects/$app/merge_requests/$mr/notes" --data-urlencode "body=review comment $i" >/dev/null; done
api POST "/projects/$lib/repository/commits" -H 'Content-Type: application/json' \
  --data '{"branch":"main","commit_message":"lib code","actions":[{"action":"create","file_path":"lib.rb","content":"puts 1"}]}' >/dev/null
api POST "/projects/$app/labels" -d name=bug -d color=#d9534f >/dev/null
api POST "/projects/$app/labels" -d name=feature -d color=#5cb85c >/dev/null
for i in 1 2 3 4 5; do api POST "/projects/$app/issues" -d title="app issue $i" -d description="seed" -d labels=bug >/dev/null; done
for i in 1 2; do api POST "/projects/$lib/issues" -d title="lib issue $i" >/dev/null; done
api POST "/projects/$app/issues/1/notes" --data-urlencode "body=issue comment" >/dev/null
api POST /snippets -H 'Content-Type: application/json' \
  --data '{"title":"seed snippet","visibility":"private","files":[{"file_path":"a.sh","content":"echo hi"}]}' >/dev/null
api POST "/projects/$app/variables" -d key=APP_TOKEN -d value=secret-value-123 -d masked=true >/dev/null
api POST "/projects/$app/variables" -d key=APP_ENV -d value=dev >/dev/null
# 웹훅(온프렘: jenkinsdev 2개) — 사설 IP로 흉내
api POST "/projects/$app/hooks" --data-urlencode "url=http://192.0.2.10:8080/project/app" -d push_events=true -d merge_requests_events=true -d token=hook-token-dummy >/dev/null
api POST "/projects/$lib/hooks" --data-urlencode "url=http://192.0.2.10:8080/project/lib" -d push_events=true >/dev/null
# 배포 키 2
for p in $app $lib; do
  ssh-keygen -q -t ed25519 -N '' -C "deploy-$p" -f "$W/deploy$p"
  api POST "/projects/$p/deploy_keys" -d title="jenkins-deploy-$p" --data-urlencode "key=$(cat "$W/deploy$p.pub")" -d can_push=false >/dev/null
done
# LDAP 사용자 흉내(identity provider ldapmain). 실제 LDAP 로그인은 로컬 미검증
timeout 300 gitlab-rails runner 'u = User.find_by_username("carol"); u.identities.find_or_create_by!(provider: "ldapmain", extern_uid: "cn=carol,ou=employee,dc=mig,dc=local")' >/dev/null

echo "시드 완료: group=$gid sub=$sid app=$app lib=$lib verify_user=$vid mr=$mr lfs=$(wc -l < "$W/lfs.txt")"
