#!/usr/bin/env bash
# 로컬 검증 전용: 가짜 온프레미스(3.18.1, mig-nbr-src)에 시험 데이터 적재
# - mig-nbr-tools 컨테이너 안에서 실행 (curl, jq, skopeo)
# - 시험 소스 구성에는 3.18.1 Groovy Script API를 씀 (실제 온프레미스에는 쓰지 않음)
# - 핫 백업용 "Admin - Export databases for backup" 태스크도 여기서 미리 만듦
#   (운영에서는 운영팀이 UI로 1회 생성 → 소스 예외 변경으로 문서화)
# 필요 환경변수: SRC_INIT_PASS(최초 admin.password), SRC_ADMIN_PASS, SRC_PASS, USER_INITIAL_PASSWORD
set -Eeuo pipefail
S=http://mig-nbr-src:8081
REG=mig-nbr-src:8083
W=/work/seed
mkdir -p "$W"
c() { curl -sS --fail-with-body --max-time 120 -u "admin:$SRC_ADMIN_PASS" "$@"; }

# 1) admin 비밀번호 변경 (이미 바뀌었으면 건너뜀)
if [ "$(curl -s -o /dev/null -w '%{http_code}' -u "admin:$SRC_ADMIN_PASS" "$S/service/rest/beta/security/users")" = 200 ]; then
  echo "admin 비밀번호 이미 변경됨"
else
  curl -sS --fail -u "admin:$SRC_INIT_PASS" -X PUT -H 'Content-Type: text/plain' \
    --data "$SRC_ADMIN_PASS" "$S/service/rest/beta/security/users/admin/change-password"
  echo "admin 비밀번호 변경"
fi

# 2) 리포·역할·사용자·realm·백업 태스크 (Groovy, 시험 소스 전용)
groovy=$(cat <<'G'
import org.sonatype.nexus.security.realm.RealmManager
import org.sonatype.nexus.scheduling.TaskScheduler
def rm = repository.repositoryManager
if (!rm.get('raw-hosted'))    repository.createRawHosted('raw-hosted', 'default', false)
if (!rm.get('npm-hosted'))    repository.createNpmHosted('npm-hosted')
if (!rm.get('docker-hosted')) repository.createDockerHosted('docker-hosted', 8083, null, 'default', false, true)
def realms = container.lookup(RealmManager.class.getName())
realms.enableRealm('DockerToken'); realms.enableRealm('NpmToken')
security.setAnonymousAccess(false)
def am = security.securitySystem.getAuthorizationManager('default')
if (!am.listRoles().any { it.roleId == 'dev-deployer' })
  security.addRole('dev-deployer', 'dev-deployer', 'maven/raw 배포 권한',
    ['nx-repository-view-maven2-*-*', 'nx-repository-view-raw-raw-hosted-*'], [])
if (!am.listRoles().any { it.roleId == 'migration-reader' })
  security.addRole('migration-reader', 'migration-reader', '이관용 읽기 전용',
    ['nx-repository-view-*-*-read', 'nx-repository-view-*-*-browse', 'nx-repository-admin-*-*-read',
     'nx-roles-read', 'nx-users-read', 'nx-privileges-read', 'nx-blobstores-read'], [])
def p = args.split(',')
def users = security.securitySystem.searchUsers(new org.sonatype.nexus.security.user.UserSearchCriteria()).collect { it.userId }
if (!users.contains('dev1'))    security.addUser('dev1', 'Dev', 'One', 'dev1@example.com', true, p[0], ['dev-deployer'])
if (!users.contains('viewer1')) security.addUser('viewer1', 'View', 'One', 'viewer1@example.com', true, p[0], ['nx-anonymous'])
if (!users.contains('migration-reader')) security.addUser('migration-reader', 'Migration', 'Reader', 'mig@example.com', true, p[1], ['migration-reader'])
def ts = container.lookup(TaskScheduler.class.getName())
if (!ts.listsTasks().any { it.name == 'migration-db-export' }) {
  def cfg = ts.createTaskConfigurationInstance('db.backup')
  cfg.setName('migration-db-export')
  cfg.setString('location', '/nexus-data/backup-export')
  ts.scheduleTask(cfg, ts.scheduleFactory.manual())
}
return 'ok'
G
)
c -X DELETE "$S/service/rest/v1/script/seed" -o /dev/null 2>/dev/null || true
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

# 4) raw 파일 (PUT, 공백 포함 경로)
for f in docs/readme.txt docs/sub/guide.txt tools/setup.sh "space dir/file 1.txt"; do
  printf 'raw content of %s\n' "$f" > "$W/raw.tmp"
  enc=$(jq -rn --arg p "$f" '$p|split("/")|map(@uri)|join("/")')
  c -X PUT --upload-file "$W/raw.tmp" "$S/repository/raw-hosted/$enc" -o /dev/null
done
# 큰 파일 1개(5MB, 블롭 복원 확인용)
head -c 5242880 /dev/urandom > "$W/big.bin"
c -X PUT --upload-file "$W/big.bin" "$S/repository/raw-hosted/bin/big.bin" -o /dev/null

# 5) docker 이미지 (v2s2, 네임스페이스 포함)
if [ -f /work/images/curl.tar ]; then
  auth=$(printf 'admin:%s' "$SRC_ADMIN_PASS" | base64 -w0)
  printf '{"auths":{"%s":{"auth":"%s"}}}' "$REG" "$auth" > "$W/auth.json"
  sk() { timeout 300 skopeo copy --retry-times 3 --authfile "$W/auth.json" --dest-tls-verify=false "$@"; }
  sk --format v2s2 docker-archive:/work/images/curl.tar "docker://$REG/lib/curl:8.10.1"
  sk --format v2s2 docker-archive:/work/images/curl.tar "docker://$REG/lib/curl:latest"
  rm -f "$W/auth.json"
fi
rm -rf "$W"
echo "seed 완료"
