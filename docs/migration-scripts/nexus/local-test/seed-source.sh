#!/usr/bin/env bash
# 로컬 검증 전용: 가짜 온프레미스(3.18.1, mig-nexus-src)에 시험 데이터 적재
# - mig-nexus-tools 컨테이너 안에서 실행 (curl, jq, skopeo)
# - 시험용 소스 구성에는 3.18.1 Groovy Script API를 씀 (실제 온프레미스에는 쓰지 않음)
# 필요 환경변수: SRC_INIT_PASS(최초 admin.password), SRC_ADMIN_PASS, SRC_PASS, USER_INITIAL_PASSWORD
set -Eeuo pipefail
S=http://mig-nexus-src:8081
REG=mig-nexus-src:8083
W=/work/seed
mkdir -p "$W"
c() { curl -sS --fail-with-body --max-time 120 -u "admin:$SRC_ADMIN_PASS" "$@"; }

# 1) admin 비밀번호 변경 (이미 바뀌었으면 건너뜀)
if curl -s -o /dev/null -w '%{http_code}' -u "admin:$SRC_ADMIN_PASS" "$S/service/rest/beta/security/users" | grep -q 200; then
  echo "admin 비밀번호 이미 변경됨"
else
  curl -sS --fail -u "admin:$SRC_INIT_PASS" -X PUT -H 'Content-Type: text/plain' \
    --data "$SRC_ADMIN_PASS" "$S/service/rest/beta/security/users/admin/change-password"
  echo "admin 비밀번호 변경"
fi

# 2) 리포·역할·사용자·realm (Groovy, 시험 소스 전용)
groovy=$(cat <<'G'
import org.sonatype.nexus.security.realm.RealmManager
def rm = repository.repositoryManager
if (!rm.get('npm-hosted'))    repository.createNpmHosted('npm-hosted')
if (!rm.get('npm-proxy'))     repository.createNpmProxy('npm-proxy', 'https://registry.npmjs.org')
if (!rm.get('npm-group'))     repository.createNpmGroup('npm-group', ['npm-hosted','npm-proxy'])
if (!rm.get('raw-hosted'))    repository.createRawHosted('raw-hosted', 'default', false)
if (!rm.get('docker-hosted')) repository.createDockerHosted('docker-hosted', 8083, null, 'default', false, true)
def realms = container.lookup(RealmManager.class.getName())
realms.enableRealm('DockerToken'); realms.enableRealm('NpmToken')
security.setAnonymousAccess(false)
def am = security.securitySystem.getAuthorizationManager('default')
if (!am.listRoles().any { it.roleId == 'dev-deployer' })
  security.addRole('dev-deployer', 'dev-deployer', 'maven/raw 배포 권한',
    ['nx-repository-view-maven2-*-*', 'nx-repository-view-raw-raw-hosted-*', 'nx-repository-view-npm-*-read', 'nx-repository-view-npm-*-browse'], [])
if (!am.listRoles().any { it.roleId == 'migration-reader' })
  security.addRole('migration-reader', 'migration-reader', '이관용 읽기 전용',
    ['nx-repository-view-*-*-read', 'nx-repository-view-*-*-browse', 'nx-repository-admin-*-*-read',
     'nx-roles-read', 'nx-users-read', 'nx-privileges-read', 'nx-blobstores-read'], [])
def users = security.securitySystem.searchUsers(new org.sonatype.nexus.security.user.UserSearchCriteria()).collect { it.userId }
if (!users.contains('dev1'))    security.addUser('dev1', 'Dev', 'One', 'dev1@example.com', true, args.split(',')[0], ['dev-deployer'])
if (!users.contains('viewer1')) security.addUser('viewer1', 'View', 'One', 'viewer1@example.com', true, args.split(',')[0], ['nx-anonymous'])
if (!users.contains('migration-reader')) security.addUser('migration-reader', 'Migration', 'Reader', 'mig@example.com', true, args.split(',')[1], ['migration-reader'])
return 'ok'
G
)
c -X DELETE "$S/service/rest/v1/script/seed" -o /dev/null || true
jq -n --arg c "$groovy" '{name:"seed",type:"groovy",content:$c}' | c -X POST -H 'Content-Type: application/json' -d @- "$S/service/rest/v1/script"
c -X POST -H 'Content-Type: text/plain' --data "$USER_INITIAL_PASSWORD,$SRC_PASS" "$S/service/rest/v1/script/seed/run"; echo
c -X DELETE "$S/service/rest/v1/script/seed"

# 3) npm 패키지 (components API)
for v in 1.0.0 1.1.0; do
  d="$W/npm-$v/package"; mkdir -p "$d"
  printf '{"name":"@demo/hello","version":"%s","main":"index.js"}\n' "$v" > "$d/package.json"
  echo "module.exports='hello $v';" > "$d/index.js"
  tar czf "$W/hello-$v.tgz" -C "$W/npm-$v" package
  code=$(curl -s -o /dev/null -w '%{http_code}' -u "admin:$SRC_ADMIN_PASS" -I "$S/repository/npm-hosted/@demo/hello/-/hello-$v.tgz")
  [ "$code" = 200 ] || c -X POST -F "npm.asset=@$W/hello-$v.tgz" "$S/service/rest/v1/components?repository=npm-hosted"
done

# 4) raw 파일 (PUT)
for f in docs/readme.txt docs/sub/guide.txt tools/setup.sh "space dir/file 1.txt"; do
  printf 'raw content of %s\n' "$f" > "$W/raw.tmp"
  enc=$(jq -rn --arg p "$f" '$p|split("/")|map(@uri)|join("/")')
  c -X PUT --upload-file "$W/raw.tmp" "$S/repository/raw-hosted/$enc" -o /dev/null
done

# 5) docker 이미지 (docker v2 형식 2개 + 네임스페이스, OCI 1개)
auth=$(printf 'admin:%s' "$SRC_ADMIN_PASS" | base64 -w0)
printf '{"auths":{"%s":{"auth":"%s"}}}' "$REG" "$auth" > "$W/auth.json"
sk() { skopeo copy --retry-times 3 --authfile "$W/auth.json" --dest-tls-verify=false "$@"; }
sk --format v2s2 docker-archive:/work/images/curl.tar   "docker://$REG/lib/curl:8.10.1"
sk --format v2s2 docker-archive:/work/images/curl.tar   "docker://$REG/lib/curl:latest"
sk --format v2s2 docker-archive:/work/images/nginx.tar  "docker://$REG/base-nginx:1.27"
sk --format oci  docker-archive:/work/images/curl.tar   "docker://$REG/lib/oci-test:1.0"
rm -f "$W/auth.json"
echo "seed 완료"
