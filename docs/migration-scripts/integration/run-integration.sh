#!/usr/bin/env bash
# 통합 시나리오 (BRIEF 3단계 변경 기준): 이관된 대상끼리 연결해 "GitLab 소스 → Jenkins(JDK 8) 빌드 → Nexus 배포 → 서비스 서버 실행"을 확인
#   전제: 2단계 완료 (mig-nexus-tgt, mig-jenkins-tgt, mig-jenkins-src 실행 중), gitlab-target 실행 중
#   실행: bash run-integration.sh   (Windows Git Bash 기준, Docker 필요. 재실행 안전: 있는 것은 갱신)
#   결과: logs/run-integration-<시각>.log, logs/results-integration.tsv, logs/jenkins-*.txt
#   승인: confirm 1곳(gitlab-target 변경 전). 무인 실행은 AUTO_APPROVE=1 → logs/approvals.log에 AUTO_APPROVED
# 비밀값: 파일·명령줄에 남기지 않음. curl 인증은 표준입력(-K -), Groovy는 권한 600 임시 파일로 보내고 바로 지움
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"
mkdir -p logs work
TS=$(date +%Y%m%d-%H%M%S)
LOG="$HERE/logs/run-integration-$TS.log"
exec > >(tee -a "$LOG") 2>&1
RES="$HERE/logs/results-integration.tsv"; : > "$RES"
T() { timeout "$@"; }
say() { echo "[$(date '+%F %T')] [integ] $*"; }
res() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$RES"; say "RESULT $1 | $2 | $3"; }
die() { say "FAIL: $*"; res FAIL "중단" "$*"; exit 1; }
# 예상 못 한 명령 실패도 결과 표에 FAIL로 남김 (set -e로 끝나기 전)
trap 'rc=$?; res FAIL "중단(명령 실패)" "line $LINENO rc=$rc: $BASH_COMMAND"' ERR
# 미정의 변수(set -u) 등 ERR로 안 잡히는 종료도 표에 남김
on_exit() { local rc=$?; [ "$rc" = 0 ] || grep -q '^FAIL' "$RES" || res FAIL "중단(종료 코드 $rc)" "로그 참조: $LOG"; [ "$(type -t revoke_gl)" = function ] && revoke_gl; return 0; }
trap on_exit EXIT
confirm() {
  local msg="$1" a
  if [ "${AUTO_APPROVE:-0}" = 1 ]; then
    say "AUTO_APPROVED: $msg"; printf '%s\tAUTO_APPROVED\t%s\n' "$(date '+%F %T')" "$msg" >> logs/approvals.log; return 0
  fi
  read -r -p "[승인] $msg 진행할까요? (y/N) " a < /dev/tty
  printf '%s\t%s\t%s\n' "$(date '+%F %T')" "$( [ "$a" = y ] && echo APPROVED || echo REJECTED)" "$msg" >> logs/approvals.log
  [ "$a" = y ] || { say "거부됨: $msg"; exit 3; }
}
py() { python -X utf8 -c "$@"; }
# Windows curl.exe는 MSYS_NO_PATHCONV=1에서 /dev/null을 못 엶 → NUL 사용
DN=/dev/null; [ -n "${WINDIR:-}" ] && DN=NUL
wpath() { if command -v cygpath >/dev/null; then cygpath -m "$1"; else printf '%s' "$1"; fi; }   # curl.exe용 파일 경로

NET=mig-integ-net
AGENT=mig-integ-agent; APP=mig-integ-app
JT=mig-jenkins-tgt; NT=mig-nexus-tgt; GL=gitlab-target
JURL=http://127.0.0.1:18090; NURL=http://127.0.0.1:18082; GURL=http://127.0.0.1:8082
GROUP=mig-integ; PROJECT=sample-app

# ---------- 0. 전제·비밀값 ----------
for c in $JT $NT $GL mig-jenkins-src; do
  [ "$(docker inspect -f '{{.State.Running}}' $c 2>/dev/null)" = true ] || die "컨테이너 $c 실행 중 아님 (2단계 먼저)"
done
TGT_ADMIN_PASS=$(sed -n 's/^TGT_ADMIN_PASS=//p' ../nexus/local-test/.secrets.env)
JTOK=$(docker exec mig-jenkins-src cat /tmp/seed-admin-token)   # 홈 복사로 대상에도 같은 admin API 토큰
[ -n "$TGT_ADMIN_PASS" ] && [ -n "$JTOK" ] || die "Nexus admin 비밀번호 또는 Jenkins 토큰 없음"
if [ ! -f work/.integ-secrets.env ]; then
  rnd() { head -c 15 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
  (umask 077; printf 'DEPLOYER_PASS=D%s\nREADER_PASS=R%s\n' "$(rnd)" "$(rnd)" > work/.integ-secrets.env)
fi
. work/.integ-secrets.env
for k in agent app; do [ -f work/${k}_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -C "mig-integ-$k" -f work/${k}_ed25519; done

ncurl() { # Nexus admin REST: ncurl METHOD path [curl 인자...]
  local m=$1 p=$2; shift 2
  printf 'user = "admin:%s"\n' "$TGT_ADMIN_PASS" | T 60 curl -sS -K - -X "$m" "$NURL/service/rest/v1/$p" "$@"
}
jcurl() { printf 'user = "admin:%s"\n' "$JTOK" | T 120 curl -sS -K - "$@"; }
jgroovy() { # Groovy 파일 실행 (자리표시자 치환본은 600 임시 파일로만)
  local tmp; tmp=$(mktemp "$HERE/work/tmp-XXXXXX.groovy"); chmod 600 "$tmp"
  cat > "$tmp"
  jcurl --data-urlencode "script@$(wpath "$tmp")" "$JURL/scriptText"; local rc=$?
  rm -f "$tmp"; return $rc
}
gcurl() { printf 'header = "PRIVATE-TOKEN: %s"\n' "$GL_TOKEN" | T 60 curl -sS -K - "$@"; }
b64() { base64 -w0 "$@"; }

# ---------- 1. 컨테이너·네트워크 ----------
say "1. 이미지·컨테이너·네트워크"
docker image inspect $AGENT:rocky9.5 >/dev/null 2>&1 || T 1200 docker build -t $AGENT:rocky9.5 agent-image
docker image inspect $APP:rocky9.5   >/dev/null 2>&1 || T 1200 docker build -t $APP:rocky9.5 app-image
docker network inspect $NET >/dev/null 2>&1 || docker network create $NET >/dev/null
for c in $AGENT $APP; do
  docker inspect $c >/dev/null 2>&1 || docker run -d --name $c --hostname $c --network $NET $c:rocky9.5 >/dev/null
  docker start $c >/dev/null
done
docker cp work/agent_ed25519.pub $AGENT:/home/jenkins/.ssh/authorized_keys
docker exec $AGENT sh -c 'chown jenkins:jenkins /home/jenkins/.ssh/authorized_keys && chmod 600 /home/jenkins/.ssh/authorized_keys'
docker cp work/app_ed25519.pub $APP:/home/deploy/.ssh/authorized_keys
docker exec $APP sh -c 'chown deploy:deploy /home/deploy/.ssh/authorized_keys && chmod 600 /home/deploy/.ssh/authorized_keys'
for c in $GL $JT $NT; do   # 기존 연결은 유지하고 추가만
  docker inspect -f '{{json .NetworkSettings.Networks}}' $c | grep -q "\"$NET\"" || docker network connect $NET $c
done
res PASS "네트워크 $NET 연결" "$(docker network inspect -f '{{range .Containers}}{{.Name}} {{end}}' $NET)"
v=$(docker exec $AGENT sh -c '/usr/lib/jvm/jre-21/bin/java -version 2>&1 | head -1; /usr/lib/jvm/java-1.8.0-openjdk/bin/javac -version 2>&1; mvn -v 2>&1 | head -1; git --version' | tr '\n' ';')
res PASS "에이전트 이미지(Java 21 실행·JDK 8·Maven·Git)" "$v"
res PASS "서비스 서버 이미지(Java 8 JRE)" "$(docker exec $APP java -version 2>&1 | head -1)"

# ---------- 2. Nexus: 배포 전용 역할·계정 ----------
say "2. Nexus 역할·사용자"
role_json() { py "import json;print(json.dumps({'id':'$1','name':'$1','description':'$2','privileges':'$3'.split(','),'roles':[]}))"; }
put_role() { # id 설명 권한,...
  local body; body=$(role_json "$1" "$2" "$3")
  if [ "$(ncurl GET "security/roles/$1" -o "$DN" -w '%{http_code}')" = 200 ]; then
    ncurl PUT "security/roles/$1" -H 'Content-Type: application/json' -d "$body" -o "$DN" -w "role $1 updated %{http_code}\n"
  else ncurl POST security/roles -H 'Content-Type: application/json' -d "$body" -o "$DN" -w "role $1 created %{http_code}\n"; fi
}
P=nx-repository-view-maven2
put_role mig-integ-deployer "mig-integ 배포 전용 (maven-releases/snapshots 쓰기, maven-public 읽기)" \
  "$P-maven-releases-read,$P-maven-releases-browse,$P-maven-releases-add,$P-maven-releases-edit,$P-maven-snapshots-read,$P-maven-snapshots-browse,$P-maven-snapshots-add,$P-maven-snapshots-edit,$P-maven-public-read,$P-maven-public-browse"
put_role mig-integ-reader "mig-integ 읽기 전용 (maven-releases)" "$P-maven-releases-read,$P-maven-releases-browse"
put_user() { # id 역할 비밀번호변수명
  local id=$1 role=$2 pw=${!3} body
  if ncurl GET "security/users?userId=$id" | py "import json,sys;sys.exit(0 if any(u['userId']=='$id' for u in json.load(sys.stdin)) else 1)"; then
    body=$(py "import json;print(json.dumps({'userId':'$id','firstName':'mig','lastName':'integ','emailAddress':'$id@example.com','source':'default','status':'active','roles':['$role']}))")
    ncurl PUT "security/users/$id" -H 'Content-Type: application/json' -d "$body" -o "$DN" -w "user $id updated %{http_code}\n"
  else
    body=$(py "import json;print(json.dumps({'userId':'$id','firstName':'mig','lastName':'integ','emailAddress':'$id@example.com','password':'@PW@','status':'active','roles':['$role']}))")
    # 표준입력은 인증(-K -)에 쓰므로 비밀번호가 든 본문은 600 임시 파일로 보내고 바로 지움
    sfile "${body/@PW@/$pw}"
    ncurl POST security/users -H 'Content-Type: application/json' --data-binary "@$SF" -o "$DN" -w "user $id created %{http_code}\n"; rm -f "$SF"
  fi
  # 비밀번호는 항상 맞춰 둠
  sfile "$pw"
  ncurl PUT "security/users/$id/change-password" -H 'Content-Type: text/plain' --data-binary "@$SF" -o "$DN" -w "user $id password %{http_code}\n"; rm -f "$SF"
}
sfile() { SF=$(mktemp "$HERE/work/tmp-XXXXXX.body"); chmod 600 "$SF"; printf '%s' "$1" > "$SF"; SF=$(wpath "$SF"); }
put_user mig-integ-deployer mig-integ-deployer DEPLOYER_PASS
put_user mig-integ-reader mig-integ-reader READER_PASS
ucurl() { local u=$1 pw=$2; shift 2; printf 'user = "%s:%s"\n' "$u" "$pw" | T 60 curl -sS -K - -o "$DN" -w '%{http_code}' "$@"; }
c_admin=$(ucurl mig-integ-deployer "$DEPLOYER_PASS" "$NURL/service/rest/v1/security/users")
c_raw=$(ucurl mig-integ-deployer "$DEPLOYER_PASS" -X PUT --data-binary probe "$NURL/repository/raw-hosted/mig-integ-probe.txt")
c_pub=$(ucurl mig-integ-deployer "$DEPLOYER_PASS" "$NURL/repository/maven-public/com/example/demo-lib/1.1.0/demo-lib-1.1.0.pom")
[ "$c_admin" = 403 ] && [ "$c_raw" = 403 ] && [ "$c_pub" = 200 ] && r=PASS || r=FAIL
res $r "Nexus 배포 계정 권한 제한(관리자 아님)" "사용자API=$c_admin raw-hosted PUT=$c_raw maven-public GET=$c_pub"

# 이관된 컴포넌트 확인: 대상 maven-releases의 demo-lib 1.1.0 jar sha1 = 소스 sha1
MIG_PATH=com/example/demo-lib/1.1.0/demo-lib-1.1.0.jar
tsha=$(ncurl GET "search/assets?repository=maven-releases&group=com.example&name=demo-lib&version=1.1.0&maven.extension=jar&maven.classifier=" | py "import json,sys;print(json.load(sys.stdin)['items'][0]['checksum']['sha1'])")
SRC_ADMIN_PASS=$(sed -n 's/^SRC_ADMIN_PASS=//p' ../nexus/local-test/.secrets.env)
ssha=$(printf 'user = "admin:%s"\n' "$SRC_ADMIN_PASS" | T 60 curl -sS -K - "http://127.0.0.1:18081/repository/maven-releases/$MIG_PATH.sha1")
[ -n "$tsha" ] && [ "$tsha" = "$ssha" ] && r=PASS || r=FAIL
res $r "이관된 컴포넌트 존재(demo-lib 1.1.0)" "maven-releases/$MIG_PATH sha1 대상=$tsha 소스=$ssha"
cl_before=$(ncurl GET "search/assets?repository=maven-central&group=org.apache.commons&name=commons-lang3&version=3.14.0" | py "import json,sys;print(len(json.load(sys.stdin)['items']))")
REQ_START=$(docker exec $NT sh -c 'wc -l < /data/nexus/log/request.log')

# ---------- 3. GitLab: mig-integ/sample-app (소스 저장소만) ----------
confirm "gitlab-target에 그룹 $GROUP·프로젝트 $PROJECT 생성/갱신, 작업용 토큰(1일 만료) 발급"
say "3. GitLab 작업 토큰 발급 (root, 만료 1일, 끝나면 폐기)"
GL_TOKEN=$(T 300 docker exec $GL gitlab-rails runner '
u = User.find_by_username("root")
u.personal_access_tokens.active.where(name: "mig-integ-work").each(&:revoke!)   # 중단된 이전 실행이 남긴 토큰 폐기
t = u.personal_access_tokens.create!(name: "mig-integ-work", scopes: ["api"], expires_at: Date.current + 1)
puts "TOKEN=" + t.token' 2>/dev/null | sed -n 's/^TOKEN=//p')
[ -n "$GL_TOKEN" ] || die "GitLab 작업 토큰 발급 실패"
revoke_gl() { [ -n "${GL_TOKEN:-}" ] && gcurl -X DELETE -o "$DN" -w "GitLab work token revoked %{http_code}\n" "$GURL/api/v4/personal_access_tokens/self" || true; GL_TOKEN=; }
# 실패로 끝나도 on_exit가 revoke_gl을 부름
gid=$(gcurl "$GURL/api/v4/groups/$GROUP" | py "import json,sys;print(json.load(sys.stdin).get('id',''))")
if [ -z "$gid" ]; then
  gid=$(gcurl -X POST "$GURL/api/v4/groups" --data-urlencode "name=$GROUP" --data-urlencode "path=$GROUP" -d visibility=private \
    --data-urlencode "description=migration integration test only" | py "import json,sys;print(json.load(sys.stdin)['id'])")
fi
pid=$(gcurl "$GURL/api/v4/projects/$GROUP%2F$PROJECT" | py "import json,sys;print(json.load(sys.stdin).get('id',''))")
if [ -z "$pid" ]; then
  pid=$(gcurl -X POST "$GURL/api/v4/projects" -d "namespace_id=$gid" --data-urlencode "name=$PROJECT" --data-urlencode "path=$PROJECT" \
    -d visibility=private -d initialize_with_readme=false -d default_branch=main | py "import json,sys;print(json.load(sys.stdin)['id'])")
fi
say "group id=$gid project id=$pid"
# push는 에이전트 컨테이너 안 git으로 함 (호스트 Windows git은 credential manager가 HTTP 원격을 거부하고 askpass 경로를 못 찾음)
# 토큰은 docker exec -e GL_PUSH_TOKEN(값 없이 → 호스트 환경변수에서 전달)으로 넘기고 GIT_ASKPASS가 읽음. URL·명령줄에 없음
export GL_PUSH_TOKEN="$GL_TOKEN"
docker exec $AGENT rm -rf /root/integ-src
docker cp sample-app/. $AGENT:/root/integ-src
COMMIT=$(T 300 docker exec -i -e GL_PUSH_TOKEN -e TS="$TS" $AGENT bash -s <<'SH'
set -Eeuo pipefail
printf '#!/bin/sh\nprintf "%%s" "$GL_PUSH_TOKEN"\n' > /root/askpass.sh; chmod 700 /root/askpass.sh
export GIT_ASKPASS=/root/askpass.sh GIT_TERMINAL_PROMPT=0
R=/root/integ-repo; U=http://oauth2@gitlab-target/mig-integ/sample-app.git
rm -rf "$R"; timeout 120 git -c credential.helper= clone -q "$U" "$R" 2>&1 | grep -v 'empty repository' >&2 || true
[ -d "$R/.git" ] || { echo "clone 실패" >&2; exit 1; }
cd "$R"; git config user.name mig-integ; git config user.email mig-integ@example.com; git config credential.helper ''
git rev-parse -q --verify HEAD >/dev/null || git symbolic-ref HEAD refs/heads/main
find "$R" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
cp -r /root/integ-src/. "$R/"
git add -A
git diff --cached --quiet || git commit -q -m "sample-app: integration test ($TS)"
timeout 120 git push -q origin HEAD:main >&2
rm -f /root/askpass.sh
git rev-parse --short HEAD
SH
)
unset GL_PUSH_TOKEN
[ -n "$COMMIT" ] || die "GitLab push 실패"
res PASS "GitLab $GROUP/$PROJECT 저장소 push" "project id=$pid commit=$COMMIT"
# Jenkins checkout용 deploy token (read_repository, 3일 만료). 이전 것은 폐기
old=$(gcurl "$GURL/api/v4/projects/$pid/deploy_tokens" | py "import json,sys;print(' '.join(str(t['id']) for t in json.load(sys.stdin) if t['name']=='mig-integ-jenkins'))")
for t in $old; do gcurl -X DELETE -o "$DN" "$GURL/api/v4/projects/$pid/deploy_tokens/$t"; done
DT_JSON=$(gcurl -X POST "$GURL/api/v4/projects/$pid/deploy_tokens" -d name=mig-integ-jenkins -d "scopes[]=read_repository" \
  -d "expires_at=$(date -d '+3 days' +%F)" -d username=mig-integ-jenkins)
DT_USER=$(py "import json,sys;print(json.loads(sys.argv[1])['username'])" "$DT_JSON" 2>/dev/null || true)
DT_TOKEN_B64=$(printf '%s' "$DT_JSON" | py "import json,sys,base64;print(base64.b64encode(json.load(sys.stdin)['token'].encode()).decode())")
unset DT_JSON
[ -n "$DT_USER" ] && [ -n "$DT_TOKEN_B64" ] || die "deploy token 발급 실패"
revoke_gl
res PASS "GitLab 작업 토큰 폐기" "deploy token(read_repository, 3일 만료)만 Jenkins 자격증명으로 남김"

# ---------- 4. Jenkins: 자격증명·JDK 8 도구·에이전트·job ----------
say "4. Jenkins 설정"
tmpl() { # 파일 자리표시자 치환 → 표준출력
  local s; s=$(cat "$1"); shift
  while [ $# -gt 0 ]; do s=${s//@@$1@@/$2}; shift 2; done
  printf '%s\n' "$s"
}
tmpl groovy/10-credentials.groovy AGENT_KEY_B64 "$(b64 work/agent_ed25519)" APP_KEY_B64 "$(b64 work/app_ed25519)" \
  GITLAB_DEPLOY_USER "$DT_USER" GITLAB_DEPLOY_TOKEN_B64 "$DT_TOKEN_B64" \
  DEPLOYER_PASS_B64 "$(printf '%s' "$DEPLOYER_PASS" | b64)" READER_PASS_B64 "$(printf '%s' "$READER_PASS" | b64)" \
  SETTINGS_B64 "$(b64 sample-app/settings.xml)" | jgroovy
unset DT_TOKEN_B64
HOSTKEY=$(docker exec $AGENT cat /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $1" "$2}')
tmpl groovy/20-tool-node.groovy AGENT_HOSTKEY "$HOSTKEY" | jgroovy
tmpl groovy/30-jobs.groovy JENKINSFILE_B64 "$(b64 sample-app/Jenkinsfile)" JENKINSFILE_DEPLOY_B64 "$(b64 sample-app/Jenkinsfile.deploy)" | jgroovy
say "에이전트 연결 대기"
on=false
for i in $(seq 1 40); do
  on=$(printf 'println jenkins.model.Jenkins.get().getComputer("mig-integ-agent")?.isOnline(); null' | jgroovy | tr -d '\r\n ')
  [ "$on" = true ] && break; sleep 5
done
info=$(printf '%s\n' 'def c = jenkins.model.Jenkins.get().getComputer("mig-integ-agent")' \
  'def p = c.getSystemProperties()' \
  'def rv = c.getLog().readLines().find { it.contains("Remoting version") } ?: ""' \
  'println "java.version=" + p["java.version"] + " java.home=" + p["java.home"] + " " + rv.trim() + " executors(controller)=" + jenkins.model.Jenkins.get().numExecutors; null' | jgroovy | tr -d '\r')
echo "$info"
[ "$on" = true ] && echo "$info" | grep -q 'java.version=21' && r=PASS || r=FAIL
res $r "빌드 에이전트 SSH 연결(Java 21, 라벨 build)" "$info"

# ---------- 5. 빌드 실행 ----------
run_job() { # job경로(job/a/job/b) [쿼리] → 전역 JOB_NUM(빌드 번호), BUILD_RESULT (서브셸 없이 호출할 것)
  local path=$1 loc n=; JOB_NUM=; BUILD_RESULT=
  loc=$(jcurl -X POST -D - -o "$DN" "$JURL/$path/build${2:-}" | tr -d '\r' | sed -n 's/^[Ll]ocation: //p')
  [ -n "$loc" ] || { echo "queue 실패" >&2; return 1; }
  for i in $(seq 1 60); do
    n=$(jcurl "${loc}api/json" | py "import json,sys;d=json.load(sys.stdin);print((d.get('executable') or {}).get('number',''))" 2>/dev/null || true)
    [ -n "$n" ] && break; sleep 3
  done
  [ -n "$n" ] || { echo "빌드 시작 안 됨" >&2; return 1; }
  for i in $(seq 1 300); do
    BUILD_RESULT=$(jcurl "$JURL/$path/$n/api/json?tree=result,building" | py "import json,sys;d=json.load(sys.stdin);print('' if d['building'] else d['result'])" 2>/dev/null || true)
    [ -n "$BUILD_RESULT" ] && break; sleep 5
  done
  JOB_NUM=$n
  [ -n "$BUILD_RESULT" ] || { echo "빌드 결과 대기 시간 초과 ($path #$n)" >&2; return 1; }
}
say "5-1. 결함 재현: Pipeline script from SCM (scm-probe)"
run_job job/mig-integ/job/scm-probe || true; pn=$JOB_NUM
jcurl "$JURL/job/mig-integ/job/scm-probe/$pn/consoleText" > logs/jenkins-scm-probe-$pn.txt || true
res INFO "scm-probe #$pn (Pipeline script from SCM)" "result=${BUILD_RESULT:-?} $(grep -m1 -iE 'git|error|exception' logs/jenkins-scm-probe-$pn.txt | cut -c1-160)"

say "5-2. sample-app 빌드 (수동 트리거 = API 호출)"
run_job job/mig-integ/job/sample-app || die "sample-app 빌드 실행 실패 (#${JOB_NUM:-?})"
bn=$JOB_NUM; BR=$BUILD_RESULT
jcurl "$JURL/job/mig-integ/job/sample-app/$bn/consoleText" > logs/jenkins-sample-app-$bn.txt
CON=logs/jenkins-sample-app-$bn.txt
VER=1.0.$bn
dn=$(sed -n 's/.*Starting building: .*sample-app-deploy #\([0-9]*\).*/\1/p' $CON | head -1)
[ -n "$dn" ] && jcurl "$JURL/job/mig-integ/job/sample-app-deploy/$dn/consoleText" > logs/jenkins-sample-app-deploy-$dn.txt
DCON=logs/jenkins-sample-app-deploy-${dn:-none}.txt; [ -f "$DCON" ] || : > "$DCON"
say "sample-app #$bn result=$BR, deploy #${dn:-?}"

# ---------- 6. 판정 ----------
g() { grep -m1 -E "$1" "$2" | tr -d '\r' | sed 's/^ *//' | cut -c1-200 || true; }
grep -q "Checking out Revision\|git checkout\|Fetching upstream changes from http://gitlab-target/$GROUP/$PROJECT.git" $CON && r=PASS || r=FAIL
res $r "1 GitLab checkout (sample-app #$bn)" "$(g 'Checking out Revision' $CON)"
jv=$(g 'java\.version = ' $CON)
echo "$jv" | grep -q '1\.8' && grep -q 'Build-Jdk-Spec: 1.8' $CON && grep -q 'major version: 52' $CON && r=PASS || r=FAIL
res $r "2 JDK 8 빌드 (tools jdk8)" "$jv / $(g 'BUILD_JDK_SPEC=' $CON) / $(g 'CLASS_MAJOR=' $CON)"
grep -q 'org.apache.commons:commons-lang3:jar:3.14.0:compile' $CON && grep -q 'com.example:demo-lib:jar:1.1.0:compile' $CON && grep -q 'BUILD SUCCESS' $CON && r=PASS || r=FAIL
res $r "3 Nexus 의존성으로 컴파일" "$(g 'Downloaded from nexus-public: .*commons-lang3-3.14.0.jar' $CON) / $(g 'Downloaded from nexus-public: .*demo-lib-1.1.0.jar' $CON)"
reqs=$(docker exec $NT sh -c "tail -n +$((REQ_START+1)) /data/nexus/log/request.log" | grep 'mig-integ-deployer' || true)
r1=$(echo "$reqs" | grep -c 'GET /repository/maven-public/org/apache/commons/commons-lang3/3.14.0/commons-lang3-3.14.0.jar' || true)
r2=$(echo "$reqs" | grep -c 'GET /repository/maven-public/com/example/demo-lib/1.1.0/demo-lib-1.1.0.jar' || true)
cl_after=$(ncurl GET "search/assets?repository=maven-central&group=org.apache.commons&name=commons-lang3&version=3.14.0" | py "import json,sys;print(len(json.load(sys.stdin)['items']))")
[ "$r1" -ge 1 ] && [ "$r2" -ge 1 ] && [ "$cl_after" -ge 1 ] && r=PASS || r=FAIL
res $r "3 Nexus 기록(request.log·proxy 캐시)" "request.log(mig-integ-deployer) commons-lang3 GET=$r1 demo-lib GET=$r2, maven-central 캐시 asset ${cl_before}→${cl_after}"
echo "$reqs" | grep -E 'commons-lang3-3.14.0.jar|demo-lib-1.1.0.jar|sample-app' | head -6 > logs/nexus-request-sample.txt || true
sline=$(g 'SHA1 local=' $CON)
nsha=$(ncurl GET "search/assets?repository=maven-releases&group=com.example.integ&name=sample-app&version=$VER&maven.extension=jar" | py "import json,sys;print(json.load(sys.stdin)['items'][0]['checksum']['sha1'])" 2>/dev/null || true)
echo "$sline" | grep -q "local=$nsha downloaded=$nsha nexus=$nsha" && [ -n "$nsha" ] && r=PASS || r=FAIL
res $r "4 mvn deploy → Nexus 재다운로드 sha1 비교" "maven-releases/com/example/integ/sample-app/$VER/sample-app-$VER.jar sha1=$nsha (${sline})"
up=$(echo "$reqs" | grep -c "PUT /repository/maven-releases/com/example/integ/sample-app/$VER/sample-app-$VER.jar" || true)
[ "$up" -ge 1 ] && r=PASS || r=FAIL
res $r "5 배포 전용 계정으로 업로드" "request.log: mig-integ-deployer PUT sample-app-$VER.jar ${up}건"
resp=$(g 'APP_RESPONSE=' $DCON)
host_resp=$(docker exec $APP sh -c 'curl -sS -m 5 http://127.0.0.1:8080/' 2>/dev/null || true)
grep -q 'Finished: SUCCESS' $DCON && echo "$host_resp" | grep -q "sample-app $VER |" && echo "$host_resp" | grep -q 'java=1.8' && r=PASS || r=FAIL
res $r "6 배포 job → $APP 실행·응답" "deploy #${dn:-?} $(g 'SERVER_SHA1=' $DCON) / 응답: $host_resp"
[ "$BR" = SUCCESS ] && r=PASS || r=FAIL
res $r "빌드 job 최종 결과" "sample-app #$bn $BR, sample-app-deploy #${dn:-?} $(g '^Finished:' $DCON)"

# ---------- 7. 정리 ----------
docker network disconnect $NET $GL && res PASS "gitlab-target을 $NET에서 분리" "기존 네트워크 유지: $(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' $GL)"
find "$HERE/work" -maxdepth 1 \( -name 'tmp-*.groovy' -o -name 'tmp-*.body' \) -delete
say "결과: $RES"
cat "$RES"
say "PASS $(grep -c '^PASS' "$RES" || true) / FAIL $(grep -c '^FAIL' "$RES" || true)  log: $LOG"
