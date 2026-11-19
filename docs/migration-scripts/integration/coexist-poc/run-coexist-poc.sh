#!/usr/bin/env bash
# 공존 PoC: 구 Jenkins(2.346.3, mig-jenkins-src) 한 대에 GitLab 두 개(구 17.1.2 gitlab-source, 신 19.5.4 gitlab-target)를
#           각자 토큰으로 연결해 공존시키고, job별로 소스 GitLab을 바꿔 빌드할 수 있는지 시험
#   실행: bash run-coexist-poc.sh            (Windows Git Bash, Docker. 재실행 안전: 있는 것은 갱신)
#   결과: logs/run-<시각>.log, logs/results.tsv, logs/console-*.txt
#   비밀값: 파일·명령줄·로그에 남기지 않음. curl의 토큰·웹훅 secret은 표준입력 설정(-K -)으로, Groovy는 권한 600 임시 파일로 보내고 바로 지움
#           정리 때 실행 로그·콘솔·작업 파일에 실제 토큰 값이 있는지 검사(건수만 출력)
#   정리(EXIT trap): 발급 PAT 폐기, 웹훅 삭제, GitLab 아웃바운드 허용목록 원복, Jenkins 루트 URL 원복,
#                    추가한 네트워크 연결 분리, 원래 quietDown이었으면 다시 quietDown
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"
mkdir -p logs work/plugins
TS=$(date +%Y%m%d-%H%M%S)
LOG="$HERE/logs/run-$TS.log"
exec > >(tee -a "$LOG") 2>&1
RES="$HERE/logs/results.tsv"; : > "$RES"
T() { timeout "$@"; }
say() { echo "[$(date '+%F %T')] [coexist] $*"; }
res() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$RES"; say "RESULT $1 | $2 | $3"; }
die() { say "FAIL: $*"; res FAIL "중단" "$*"; exit 1; }
trap 'rc=$?; res FAIL "중단(명령 실패)" "line $LINENO rc=$rc: $BASH_COMMAND"' ERR
py() { python -X utf8 -c "$@"; }
DN=/dev/null; [ -n "${WINDIR:-}" ] && DN=NUL
wpath() { if command -v cygpath >/dev/null; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
rnd() { head -c 20 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

JC=mig-jenkins-src; JURL=http://localhost:18080/jenkins
JIN=http://$JC:8080/jenkins                      # GitLab → Jenkins (gitlab-dx_dx 네트워크 안 이름)
NET=gitlab-dx_dx
GROUP=mig-coexist; PROJECT=app; PENC="$GROUP%2F$PROJECT"
declare -A GC=([old]=gitlab-source [new]=gitlab-target)               # 컨테이너
declare -A GAPI=([old]=http://localhost:8081 [new]=http://localhost:8082)   # 호스트 → GitLab API
declare -A GIN=([old]=http://gitlab-source [new]=http://gitlab-target)      # Jenkins → GitLab (네트워크 안)
declare -A GVER=([old]=17.1.2 [new]=19.5.4)
TOKNAME=coexist-poc
# 플러그인: 코어 2.346.3에서 기존 플러그인 업그레이드 없이 설치되는 최신판 (README/RESULT.md 참조). sha256은 updates.jenkins.io 메타데이터 값
PLUGINS=("jersey2-api 2.36-2 B0gPEem6wp/4BAJ1t466De1G7kFngTz1iw14QJZS3zI="
         "gitlab-plugin 1.5.36 vS8zVk0B4hw5e2rZQwZT10cSj9LGu0d7tE3H9vs62yg=")
JA=coexist-job-a; JB=coexist-job-b; JM=coexist-mismatch; JMS=coexist-mismatch-shared; JW=coexist-wrongcred

# ---------- 공통 함수 ----------
JTOK=$(docker exec $JC cat /tmp/seed-admin-token)
[ -n "$JTOK" ] || die "Jenkins admin 토큰 없음"
jcurl() { printf 'user = "admin:%s"\n' "$JTOK" | T 120 curl -sS -K - "$@"; }
jgroovy() { # 표준입력 Groovy 실행. @@KEY@@ 자리는 환경변수 SUB_KEY 값으로 치환 (치환본은 600 임시 파일로만, 바로 삭제)
  local tmp; tmp=$(mktemp); chmod 600 "$tmp"
  py "
import os,sys,re
s=sys.stdin.read()
s=re.sub(r'@@([A-Z0-9_]+)@@', lambda m: os.environ['SUB_'+m.group(1)], s)
open(sys.argv[1],'w',encoding='utf-8').write(s)" "$(wpath "$tmp")"   # Windows python은 MSYS 경로(/tmp)를 못 씀 → 혼합 경로로
  local out rc=0; out=$(jcurl --data-urlencode "script@$(wpath "$tmp")" "$JURL/scriptText") || rc=$?
  rm -f "$tmp"; printf '%s\n' "$out"
  [ $rc = 0 ] || return $rc
  ! grep -qE '^(groovy\.|java\.|org\.codehaus|hudson\.|jenkins\.).*(Exception|Error)' <<<"$out" || return 7
}
declare -A WT AT RT   # GitLab별 작업용(api)·Jenkins 연결용(api)·checkout용(read_repository) 토큰 (메모리에만)
# 주의: Windows curl.exe는 명령줄 인자의 한글이 깨짐 → API 인자(-d/--data-urlencode)는 ASCII만 사용
gl() { local s=$1; shift; printf 'header = "PRIVATE-TOKEN: %s"\n' "${WT[$s]}" | T 60 curl -sS -K - "$@"; }
glj() { local s=$1 p=$2; shift 2; gl "$s" "${GAPI[$s]}/api/v4/$p" "$@"; }
jget() { jcurl "$JURL/$1"; }
jnum() { jget "job/$1/api/json?tree=lastBuild%5Bnumber%5D" | py "import json,sys;b=json.load(sys.stdin).get('lastBuild');print(b['number'] if b else 0)"; }
wait_build_done() { # job 번호 → 결과 출력
  local j=$1 n=$2 i r
  for i in $(seq 1 90); do
    r=$(jget "job/$j/$n/api/json?tree=result,building" 2>/dev/null | py "import json,sys
try: d=json.load(sys.stdin); print(d['result'] if not d['building'] and d['result'] else '')
except Exception: print('')")
    [ -n "$r" ] && { echo "$r"; return 0; }
    sleep 2
  done
  echo TIMEOUT
}
jbuild() { # 수동 빌드 → 번호 출력
  local j=$1 loc n i
  loc=$(jcurl -X POST -D - -o "$DN" "$JURL/job/$j/build" | tr -d '\r' | sed -n 's/^[Ll]ocation: //p')
  [ -n "$loc" ] || return 1
  for i in $(seq 1 60); do
    n=$(jcurl "${loc}api/json" | py "import json,sys;d=json.load(sys.stdin);e=d.get('executable');print(e['number'] if e else '')")
    [ -n "$n" ] && { echo "$n"; return 0; }
    sleep 2
  done
  return 1
}
console() { jget "job/$1/$2/consoleText" > "logs/console-$1-$2.txt"; grep -E '^POC_|gitlab commit status|Failed to update|ERROR|Started by|Finished:' "logs/console-$1-$2.txt" | sed 's/^/    /' || true; }
cval() { sed -n "s/^$3=//p" "logs/console-$1-$2.txt" | head -1 | tr -d '\r'; }
gstatus() { # GitLab의 커밋 상태(name 일치) → status 또는 none / commit-absent
  local s=$1 sha=$2 name=$3 code
  code=$(gl "$s" -o work/st.json -w '%{http_code}' "${GAPI[$s]}/api/v4/projects/$PENC/repository/commits/$sha/statuses?all=true")
  [ "$code" = 200 ] || { echo "commit-absent(http $code)"; return 0; }
  py "import json;l=[x for x in json.load(open('work/st.json',encoding='utf-8')) if x['name']=='$name'];print(','.join(sorted({x['status'] for x in l})) or 'none')"
}

# ---------- 정리 ----------
STATE=work/state.env    # 원래 값(비밀 아님). 중단 후 재실행에서도 원복할 수 있게 파일로 남김
[ -f $STATE ] || : > $STATE
st_get() { sed -n "s/^$1=//p" $STATE | tail -1; }
st_set() { grep -q "^$1=" $STATE 2>/dev/null || echo "$1=$2" >> $STATE; }   # 처음 기록한 원래 값만 유지
cleanup() {
  local rc=$?; set +e; trap - ERR
  say "정리 시작"
  for s in old new; do
    if [ -n "${WT[$s]:-}" ]; then
      for h in $(glj $s "projects/$PENC/hooks" | py "import json,sys
try: print(' '.join(str(h['id']) for h in json.load(sys.stdin) if '/jenkins/project/coexist-' in h['url']))
except Exception: pass"); do
        glj $s "projects/$PENC/hooks/$h" -X DELETE -o "$DN" -w "  [$s] hook $h deleted %{http_code}\n"; done
      local orig; orig=$(st_get "allowlist_$s")
      if [ -n "$orig" ]; then
        glj $s application/settings -X PUT --data-urlencode "outbound_local_requests_allowlist_raw=$(printf '%s' "$orig" | base64 -d)" -o "$DN" -w "  [$s] outbound allowlist restored %{http_code}\n"
        sed -i "/^allowlist_$s=/d" $STATE
      fi
    fi
  done
  # PAT 폐기: 이름으로 (중단된 이전 실행분 포함)
  for s in old new; do
    T 300 docker exec ${GC[$s]} gitlab-rails runner "n=0; User.find_by_username('root').personal_access_tokens.where(revoked: false).where('name LIKE ?', '$TOKNAME-%').each{|t| t.revoke!; n+=1}; puts \"revoked=#{n}\"" 2>&1 | grep -vE '^\s*$' | tail -3 | sed "s/^/  [$s] PAT /"
  done
  # 비밀값 누출 검사: 이번 실행 로그·콘솔·작업 파일에 실제 토큰/secret 값이 있는지 (값은 출력하지 않음)
  local v leak=0
  for v in "${WT[@]:-}" "${AT[@]:-}" "${RT[@]:-}" "${SECA:-}" "${SECB:-}" "$JTOK"; do
    [ -n "$v" ] && grep -rqF -- "$v" "$LOG" logs work 2>/dev/null && leak=$((leak+1))
  done
  say "  비밀값 누출 검사: 일치 $leak 건"
  [ "$leak" = 0 ] || res FAIL "비밀값 누출 검사" "로그/작업 파일에 토큰 값 $leak 종 발견"
  WT=(); AT=(); RT=(); SECA=; SECB=
  if [ "$(st_get rooturl_changed)" = 1 ]; then
    SUB_U="$(st_get rooturl_orig)" jgroovy <<'G' | sed 's/^/  /'
def c = jenkins.model.JenkinsLocationConfiguration.get(); c.url = ('@@U@@' == 'null' ? null : '@@U@@'); c.save(); println "rootUrl=" + c.url
G
    sed -i '/^rooturl_/d' $STATE
  fi
  if [ "$(st_get net_added)" = 1 ]; then
    T 60 docker network disconnect $NET $JC && say "  네트워크 연결 분리: $JC ↔ $NET"; sed -i '/^net_added=/d' $STATE
  fi
  if [ "$(st_get quiet_orig)" = true ]; then
    jcurl -X POST -o "$DN" -w "  quietDown restored %{http_code}\n" "$JURL/quietDown"; sed -i '/^quiet_orig=/d' $STATE
  fi
  [ "$rc" = 0 ] || grep -q '^FAIL' "$RES" || res FAIL "중단(종료 코드 $rc)" "로그 참조: $LOG"
  say "정리 끝"
}
trap cleanup EXIT

# ---------- 0. 전제·원래 상태 ----------
say "0. 전제 확인·원래 상태 기록"
for c in $JC ${GC[old]} ${GC[new]}; do [ "$(docker inspect -f '{{.State.Running}}' $c)" = true ] || die "$c 실행 중 아님"; done
Q=$(jget "api/json?tree=quietingDown" | py "import json,sys;print(str(json.load(sys.stdin)['quietingDown']).lower())")
st_set quiet_orig "$Q"; say "quietDown 원래 값: $(st_get quiet_orig)"
jget "queue/api/json?tree=items%5Btask%5Bname%5D%5D" | py "import json,sys;print('  대기열:',[i['task']['name'] for i in json.load(sys.stdin)['items']])"
jget "api/json?tree=jobs%5Bname,lastBuild%5Bnumber%5D%5D" | py "import json,sys;print('  기존 job 마지막 빌드:',{j['name']:(j.get('lastBuild') or {}).get('number') for j in json.load(sys.stdin)['jobs'] if not j['name'].startswith('coexist-')})" | tee work/jobs-before.txt

# ---------- 1. 네트워크 ----------
say "1. 네트워크: $JC 를 $NET 에 추가 연결 (양방향: Jenkins→GitLab API·clone, GitLab→Jenkins 웹훅)"
if docker inspect -f '{{json .NetworkSettings.Networks}}' $JC | grep -q "\"$NET\""; then say "  이미 연결됨"
else T 60 docker network connect $NET $JC; st_set net_added 1; fi
T 20 docker exec $JC getent hosts gitlab-source gitlab-target | sed 's/^/  /'

# ---------- 2. PAT 발급 (만료 1일) ----------
say "2. GitLab PAT 발급 (root, 만료 1일, 이름 $TOKNAME-*, 끝나면 폐기)"
for s in old new; do
  out=$(T 300 docker exec ${GC[$s]} gitlab-rails runner "
u = User.find_by_username('root')
u.personal_access_tokens.active.where('name LIKE ?', '$TOKNAME-%').each(&:revoke!)
{ 'WORK' => ['work', ['api']], 'API' => ['jenkins-api', ['api']], 'READ' => ['jenkins-checkout', ['read_repository']] }.each do |k, (n, sc)|
  t = u.personal_access_tokens.create!(name: '$TOKNAME-' + n, scopes: sc, expires_at: Date.current + 1)
  puts k + '=' + t.token
end" 2>/dev/null)
  WT[$s]=$(sed -n 's/^WORK=//p' <<<"$out"); AT[$s]=$(sed -n 's/^API=//p' <<<"$out"); RT[$s]=$(sed -n 's/^READ=//p' <<<"$out"); out=
  [ -n "${WT[$s]}" ] && [ -n "${AT[$s]}" ] && [ -n "${RT[$s]}" ] || die "[$s] PAT 발급 실패"
  v=$(glj $s version | py "import json,sys;print(json.load(sys.stdin)['version'])"); say "  [$s] ${GC[$s]} 버전 $v, PAT 3개 발급(work=api, jenkins-api=api, jenkins-checkout=read_repository)"
done

# ---------- 3. GitLab: 그룹·저장소·웹훅 허용 ----------
say "3. GitLab: 그룹 $GROUP / 저장소 $PROJECT (양쪽), 공통 기준 커밋 + 서로 다른 marker 커밋"
for s in old new; do
  gid=$(glj $s "groups/$GROUP" | py "import json,sys;print(json.load(sys.stdin).get('id',''))")
  [ -n "$gid" ] || gid=$(glj $s groups -X POST --data-urlencode "name=$GROUP" --data-urlencode "path=$GROUP" -d visibility=private \
      --data-urlencode "description=Jenkins coexist PoC only (coexist-poc)" | py "import json,sys;print(json.load(sys.stdin)['id'])")
  pid=$(glj $s "projects/$PENC" | py "import json,sys;print(json.load(sys.stdin).get('id',''))")
  [ -n "$pid" ] || pid=$(glj $s projects -X POST -d "namespace_id=$gid" --data-urlencode "name=$PROJECT" --data-urlencode "path=$PROJECT" \
      -d visibility=private -d initialize_with_readme=false -d default_branch=main | py "import json,sys;print(json.load(sys.stdin)['id'])")
  say "  [$s] group id=$gid project id=$pid"
  # 저장소가 비어 있을 때만 씨앗 커밋 push (재실행 시 웹훅 시험 커밋이 쌓여 있어도 그대로 둠)
  has=$(glj $s "projects/$PENC/repository/branches/shared" -o "$DN" -w '%{http_code}')
  if [ "$has" != 200 ]; then
    export GL_PUSH_TOKEN="${WT[$s]}"
    T 120 docker exec -i -e GL_PUSH_TOKEN -e SIDE="$s" -e VER="${GVER[$s]}" -e CN="${GC[$s]}" ${GC[$s]} bash -s <<'SH'
set -e
G=/opt/gitlab/embedded/bin/git; D=$(mktemp -d); A=$(mktemp); trap 'rm -rf "$D" "$A"' EXIT
printf '#!/bin/sh\nprintf "%%s" "$GL_PUSH_TOKEN"\n' > "$A"; chmod 700 "$A"
cd "$D"; $G init -q -b main .
export GIT_AUTHOR_NAME=coexist-poc GIT_AUTHOR_EMAIL=coexist-poc@example.invalid GIT_COMMITTER_NAME=coexist-poc GIT_COMMITTER_EMAIL=coexist-poc@example.invalid
export GIT_AUTHOR_DATE='2026-01-01T00:00:00+0000' GIT_COMMITTER_DATE='2026-01-01T00:00:00+0000'
printf 'mig-coexist/app - Jenkins coexist PoC (shared base commit, identical SHA on both GitLabs)\n' > README.md
$G add README.md; $G commit -q -m 'shared base'
$G branch shared
export GIT_AUTHOR_DATE='2026-01-01T00:01:00+0000' GIT_COMMITTER_DATE='2026-01-01T00:01:00+0000'
printf 'SOURCE=%s %s %s\n' "$SIDE" "$CN" "$VER" > marker.txt
$G add marker.txt; $G commit -q -m "marker: $SIDE ($CN $VER)"
GIT_ASKPASS="$A" GIT_TERMINAL_PROMPT=0 $G -c credential.helper= push -q "http://root@localhost/mig-coexist/app.git" main shared 2>&1 | grep -v '^remote:' || true
echo "  pushed main=$($G rev-parse main) shared=$($G rev-parse shared)"
SH
    unset GL_PUSH_TOKEN
  else say "  [$s] 저장소 이미 있음 (씨앗 push 생략)"; fi
  # GitLab → Jenkins 웹훅: 사설 주소 차단 기본값 → 인스턴스 '아웃바운드 허용목록'에 Jenkins 호스트만 추가 (원래 값은 정리 때 원복)
  cur=$(glj $s application/settings | py "import json,sys;d=json.load(sys.stdin);print(d['allow_local_requests_from_web_hooks_and_services'], ','.join(d.get('outbound_local_requests_allowlist') or []))")
  say "  [$s] allow_local_requests_from_web_hooks_and_services=${cur%% *}, allowlist='${cur#* }'"
  if [ "${cur%% *}" != True ] && ! grep -qw "$JC" <<<"${cur#* }"; then   # 이미 로컬 요청 허용이면 손대지 않음
    st_set "allowlist_$s" "$(printf '%s' "${cur#* }" | base64 -w0)"
    [ -n "$(st_get allowlist_$s)" ] || { sed -i "/^allowlist_$s=/d" $STATE; echo "allowlist_$s=$(printf ' ' | base64 -w0)" >> $STATE; }
    newlist="${cur#* }"; newlist="${newlist:+$newlist,}$JC"
    glj $s application/settings -X PUT --data-urlencode "outbound_local_requests_allowlist_raw=$newlist" -o "$DN" -w "  [$s] allowlist += $JC %{http_code}\n"
  fi
done
declare -A MAIN SHARED
for s in old new; do
  MAIN[$s]=$(glj $s "projects/$PENC/repository/branches/main" | py "import json,sys;print(json.load(sys.stdin)['commit']['id'])")
  SHARED[$s]=$(glj $s "projects/$PENC/repository/branches/shared" | py "import json,sys;print(json.load(sys.stdin)['commit']['id'])")
  m=$(glj $s "projects/$PENC/repository/files/marker.txt/raw?ref=main"); say "  [$s] main=${MAIN[$s]:0:12} shared=${SHARED[$s]:0:12} marker='$m'"
done
[ "${SHARED[old]}" = "${SHARED[new]}" ] && say "  공통 기준 커밋 SHA 동일: ${SHARED[old]:0:12}" || die "공통 기준 SHA 불일치"
[ "${MAIN[old]}" != "${MAIN[new]}" ] || die "main SHA가 같음 (marker 차이 없음)"

# ---------- 4. 시험 1: gitlab-plugin 설치 ----------
say "4. [시험1] gitlab-plugin 설치 (공식 hpi, sha256 검증, 업로드 → 동적 로드)"
for p in "${PLUGINS[@]}"; do
  read -r name ver sha <<<"$p"
  have=$(SUB_N=$name jgroovy <<'G' | tr -d '\r' | grep -v '^$' | tail -1
def p = Jenkins.instance.pluginManager.getPlugin('@@N@@'); println(p ? p.version + (p.active ? '' : ':inactive') : 'none')
G
)
  if [ "$have" = "$ver" ]; then say "  $name $ver 이미 설치·활성"; continue; fi
  f=work/plugins/$name-$ver.hpi
  [ -s $f ] || T 300 curl -sSfL --retry 3 --ssl-revoke-best-effort -o $f "https://updates.jenkins.io/download/plugins/$name/$ver/$name.hpi"
  got=$(openssl dgst -sha256 -binary $f | base64 -w0)
  [ "$got" = "$sha" ] || die "$name sha256 불일치 ($got)"
  say "  $name $ver 다운로드·sha256 일치 → 업로드 (현재: $have)"
  jcurl -X POST -F "file=@$(wpath "$HERE/$f")" --form-string pluginUrl= -o "$DN" -w "  uploadPlugin http %{http_code}\n" "$JURL/pluginManager/uploadPlugin"
  for i in $(seq 1 30); do
    have=$(SUB_N=$name jgroovy <<'G' | tr -d '\r' | grep -v '^$' | tail -1
def p = Jenkins.instance.pluginManager.getPlugin('@@N@@'); println(p ? p.version + (p.active ? '' : ':inactive') : 'none')
G
)
    [ "$have" = "$ver" ] && break; sleep 3
  done
  [ "$have" = "$ver" ] || die "$name 동적 로드 실패 (상태 $have) — 재시작 필요할 수 있음"
  say "  $name $ver 활성 (재시작 없음)"
done
jgroovy <<'G' | sed 's/^/  /'
def pm = Jenkins.instance.pluginManager
['gitlab-plugin','jersey2-api','git','git-client','credentials','plain-credentials'].each { println it + '=' + pm.getPlugin(it)?.version }
println 'core=' + Jenkins.VERSION
G

# ---------- 5. 시험 1·2: 자격증명(도메인)·GitLab connection·JGit·루트 URL ----------
say "5. [시험1·2] 자격증명 도메인 2개(호스트 제한) + API 토큰/checkout 자격증명 분리 + connection old/new"
RU=$(jgroovy <<'G' | tr -d '\r' | grep -v '^$' | tail -1
println(jenkins.model.JenkinsLocationConfiguration.get().url ?: 'null')
G
)
if [ "$RU" = null ]; then st_set rooturl_orig null; st_set rooturl_changed 1; fi
SUB_OLD_API_TOKEN="${AT[old]}" SUB_NEW_API_TOKEN="${AT[new]}" SUB_OLD_READ_TOKEN="${RT[old]}" SUB_NEW_READ_TOKEN="${RT[new]}" \
SUB_OLD_URL="${GIN[old]}" SUB_NEW_URL="${GIN[new]}" SUB_RU_NULL="$RU" jgroovy <<'G' | sed 's/^/  /'
import com.cloudbees.plugins.credentials.*
import com.cloudbees.plugins.credentials.domains.*
import com.cloudbees.plugins.credentials.impl.UsernamePasswordCredentialsImpl
import com.dabsquared.gitlabjenkins.connection.*
import hudson.util.Secret
def store = SystemCredentialsProvider.getInstance().getStore()
def G = CredentialsScope.GLOBAL
def sides = [
  old: [host: 'gitlab-source', url: '@@OLD_URL@@', api: '@@OLD_API_TOKEN@@', read: '@@OLD_READ_TOKEN@@', ver: '17.1.2'],
  new: [host: 'gitlab-target', url: '@@NEW_URL@@', api: '@@NEW_API_TOKEN@@', read: '@@NEW_READ_TOKEN@@', ver: '19.5.4'],
]
sides.each { s, v ->
  def d = new Domain("coexist-${s}-gitlab", "coexist PoC: ${v.host} (${v.ver}) 전용", [new HostnameSpecification(v.host, null)])
  def ex = store.domains.find { it.name == d.name }
  if (ex) { store.updateDomain(ex, d) } else { store.addDomain(d) }
  def creds = [
    new GitLabApiTokenImpl(G, "coexist-${s}-gitlab-api", "coexist PoC: ${v.host} API 토큰 (connection용, api)", Secret.fromString(v.api)),
    new UsernamePasswordCredentialsImpl(G, "coexist-${s}-gitlab-checkout", "coexist PoC: ${v.host} checkout (read_repository PAT)", 'root', v.read),
  ]
  creds.each { c ->
    def o = store.getCredentials(d).find { it.id == c.id }
    if (o) { store.updateCredentials(d, o, c) } else { store.addCredentials(d, c) }
    println "credential ${c.id} in domain ${d.name} (host=${v.host})"
  }
}
def cfg = Jenkins.instance.getDescriptorByType(GitLabConnectionConfig)
def keep = cfg.connections.findAll { !(it.name in ['old', 'new']) }
cfg.setConnections(keep + sides.collect { s, v -> new GitLabConnection(s, v.url, "coexist-${s}-gitlab-api", 'v4', false, 10, 10) })
cfg.save()
cfg.connections.each { println "connection ${it.name} -> ${it.url} token=${it.apiTokenId} builder=${it.clientBuilderId}" }
// JGit (컨테이너에 git CLI가 없어 컨테이너를 고치지 않고 JGit 사용)
def gd = Jenkins.instance.getDescriptorByType(hudson.plugins.git.GitTool.DescriptorImpl)
if (!gd.installations.find { it.name == 'jgit' }) { gd.setInstallations((gd.installations as List) + [new org.jenkinsci.plugins.gitclient.JGitTool([])] as hudson.plugins.git.GitTool[]); gd.save() }
println 'git tools=' + gd.installations.collect { it.name }
// 커밋 상태 target_url용 루트 URL (원래 null이면 임시 설정, 정리 때 원복)
def lc = jenkins.model.JenkinsLocationConfiguration.get()
if ('@@RU_NULL@@' == 'null') { lc.url = 'http://localhost:18080/jenkins/'; lc.save() }
println 'rootUrl=' + lc.url
G

say "  Test Connection (UI의 'Test Connection'과 같은 descriptor 메서드 호출)"
tc() { # 결과 문자열. 200이 아니면 "HTTP <코드>: <Jenkins 로그의 예외 메시지>"
  local code id; code=$(jcurl -X POST -o work/tc.html -w '%{http_code}' "$JURL/descriptorByName/com.dabsquared.gitlabjenkins.connection.GitLabConnection/testConnection" \
    --data-urlencode "url=$1" --data-urlencode "apiTokenId=$2" -d clientBuilderId=v4 -d ignoreCertificateErrors=false -d connectionTimeout=10 -d readTimeout=10)
  if [ "$code" = 200 ]; then py "import re,html;t=open('work/tc.html',encoding='utf-8').read();print(html.unescape(re.sub('<[^>]+>','',t)).strip()[:200])"
  else
    id=$(grep -o 'Logging ID=[0-9a-f-]*' work/tc.html | head -1 | cut -d= -f2 || true); id=${id:-none}
    echo "HTTP $code: $(T 30 docker logs --since 5m $JC 2>&1 | grep -A1 "ID $id" | grep -o 'Exception: .*' | head -1)"
  fi
  rm -f work/tc.html; }
for s in old new; do
  r=$(tc "${GIN[$s]}" "coexist-$s-gitlab-api"); say "  connection $s (${GIN[$s]}): $r"
  [ "$r" = Success ] && res PASS "1 connection $s Test Connection" "$r" || res FAIL "1 connection $s Test Connection" "$r"
done
r=$(tc "${GIN[new]}" coexist-old-gitlab-api); say "  (음성) new URL + old API 토큰: $r"
[ "$r" != Success ] && res PASS "2 도메인 제한(API 토큰)" "new URL에 old 토큰 → '$r'" || res FAIL "2 도메인 제한(API 토큰)" "$r"
SUB_X=1 jgroovy <<'G' | sed 's/^/  /'
import com.cloudbees.plugins.credentials.*
import com.cloudbees.plugins.credentials.common.StandardCredentials
import com.cloudbees.plugins.credentials.domains.URIRequirementBuilder
['http://gitlab-source/mig-coexist/app.git', 'http://gitlab-target/mig-coexist/app.git'].each { u ->
  def ids = CredentialsProvider.lookupCredentials(StandardCredentials, Jenkins.instance, hudson.security.ACL.SYSTEM, URIRequirementBuilder.fromUri(u).build()).collect { it.id }.findAll { it.startsWith('coexist-') }
  println "lookup ${u} -> ${ids}"
}
G

# ---------- 6. job 생성/갱신 (빌드 이력 유지: 있으면 정의·속성만 교체) ----------
say "6. job 생성/갱신"
upsert_job() { # name side(url/cred) conn branch
  SUB_NAME=$1 SUB_URL="${GIN[$2]}/$GROUP/$PROJECT.git" SUB_CRED="coexist-$2-gitlab-checkout" SUB_CONN=$3 SUB_BRANCH=$4 SUB_SECRET="${5:-}" jgroovy <<'G' | sed 's/^/  /'
import org.jenkinsci.plugins.workflow.job.WorkflowJob
import org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition
import org.jenkinsci.plugins.workflow.job.properties.PipelineTriggersJobProperty
import com.dabsquared.gitlabjenkins.connection.GitLabConnectionProperty
import com.dabsquared.gitlabjenkins.GitLabPushTrigger
import com.dabsquared.gitlabjenkins.trigger.filter.BranchFilterType
def name = '@@NAME@@'
def j = Jenkins.instance.getItem(name) ?: Jenkins.instance.createProject(WorkflowJob, name)
def script = '''// coexist PoC: 소스 GitLab = @@URL@@ / 자격증명 = @@CRED@@ / connection = @@CONN@@
node {
  def v = checkout([$class: 'GitSCM', branches: [[name: '*/@@BRANCH@@']], gitTool: 'jgit',
                    userRemoteConfigs: [[url: '@@URL@@', credentialsId: '@@CRED@@']]])
  gitlabCommitStatus(name: "jenkins/@@NAME@@#${env.BUILD_NUMBER}") {   // 빌드 번호를 넣어 재실행 때 이전 상태와 구별
    echo "POC_MARKER=${fileExists('marker.txt') ? readFile('marker.txt').trim() : 'NONE(shared base)'}"
    echo "POC_COMMIT=${v.GIT_COMMIT}"
    echo "POC_URL=${v.GIT_URL}"
    echo "POC_CONNECTION=@@CONN@@"
    echo "POC_HOOK_REPO=${env.gitlabSourceRepoHttpUrl ?: '-'}"
  }
}
'''
j.setDefinition(new CpsFlowDefinition(script, true))
j.removeProperty(GitLabConnectionProperty)
j.addProperty(new GitLabConnectionProperty('@@CONN@@'))
j.removeProperty(PipelineTriggersJobProperty)
if ('@@SECRET@@') {
  def t = new GitLabPushTrigger(); t.setTriggerOnPush(true); t.setBranchFilterType(BranchFilterType.All); t.setSecretToken('@@SECRET@@')
  j.addProperty(new PipelineTriggersJobProperty([t]))
}
j.description = 'coexist PoC job (url=@@URL@@, cred=@@CRED@@, connection=@@CONN@@)'
j.save()
println "${name}: url=@@URL@@ cred=@@CRED@@ connection=@@CONN@@ branch=@@BRANCH@@ trigger=${'@@SECRET@@' ? 'push+secret' : 'none'} lastBuild=${j.lastBuild?.number}"
G
}
SECA=$(rnd); SECB=$(rnd)   # job별 웹훅 secret token (메모리에만, 실행마다 새로)
upsert_job $JA old old main "$SECA"
upsert_job $JB new new main "$SECB"
upsert_job $JM new old main
upsert_job $JMS new old shared
upsert_job $JW new new main      # 자격증명은 아래에서 old로 바꿔 음성 시험
SUB_NAME=$JW jgroovy <<'G' | sed 's/^/  /'
def j = Jenkins.instance.getItem('@@NAME@@')
def d = j.definition
j.setDefinition(new org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition(d.script.replace('coexist-new-gitlab-checkout', 'coexist-old-gitlab-checkout'), true)); j.save()
println '@@NAME@@: credentialsId -> coexist-old-gitlab-checkout (URL은 new 그대로)'
G

# ---------- 7. quietDown 해제 ----------
if [ "$Q" = true ]; then
  jcurl -X POST -o "$DN" -w "  cancelQuietDown %{http_code}\n" "$JURL/cancelQuietDown"
  say "  주의: 대기 중이던 기존 job이 이 시간 동안 실행될 수 있음 (정리 때 quietDown 복원)"
fi

# ---------- 8. 시험 3: job A(old)·B(new) 수동 빌드 ----------
say "8. [시험3] job A(소스=old, connection=old)·job B(소스=new, connection=new) 빌드"
declare -A BN
for x in "$JA old" "$JB new"; do
  read -r j s <<<"$x"
  n=$(jbuild $j) || die "$j 빌드 시작 실패"; r=$(wait_build_done $j $n); BN[$j]=$n
  say "  $j #$n → $r"; console $j $n
  mk=$(cval $j $n POC_MARKER); sha=$(cval $j $n POC_COMMIT); o=old; [ $s = old ] && o=new
  stc=$(gstatus $s "$sha" "jenkins/$j#$n"); sto=$(gstatus $o "$sha" "jenkins/$j#$n")
  say "  커밋 상태: $s(${GC[$s]})=$stc / $o(${GC[$o]})=$sto"
  if [ "$r" = SUCCESS ] && grep -q "SOURCE=$s " <<<"$mk " && [ "$sha" = "${MAIN[$s]}" ]; then
    res PASS "3 $j checkout" "#$n marker='$mk' commit=${sha:0:12} (= ${GC[$s]} main)"
  else res FAIL "3 $j checkout" "#$n result=$r marker='$mk' commit=$sha"; fi
  [ "$stc" = success ] && res PASS "5b $j 커밋 상태(수동 빌드)" "${GC[$s]}=$stc, ${GC[$o]}=$sto" || res FAIL "5b $j 커밋 상태(수동 빌드)" "${GC[$s]}=$stc"
done

# ---------- 9. 시험 5: 웹훅 ----------
say "9. [시험5] 웹훅: old 저장소 → $JA, new 저장소 → $JB (job별 secret token)"
add_hook() { # side job secret
  printf 'header = "PRIVATE-TOKEN: %s"\ndata-urlencode = "token=%s"\n' "${WT[$1]}" "$3" | T 60 curl -sS -K - "${GAPI[$1]}/api/v4/projects/$PENC/hooks" \
    -X POST --data-urlencode "url=$JIN/project/$2" -d push_events=true -d enable_ssl_verification=false -o work/hook.json -w "  [$1] hook -> $JIN/project/$2 created %{http_code}\n"
}
for s in old new; do   # 재실행 대비: 이전 PoC 훅 제거
  for h in $(glj $s "projects/$PENC/hooks" | py "import json,sys;print(' '.join(str(h['id']) for h in json.load(sys.stdin) if '/jenkins/project/coexist-' in h['url']))"); do
    glj $s "projects/$PENC/hooks/$h" -X DELETE -o "$DN"; done
done
add_hook old $JA "$SECA"; add_hook new $JB "$SECB"
snap() { for j in $JA $JB $JM $JMS $JW; do printf '%s=%s ' $j "$(jnum $j)"; done; }
push_commit() { # side msg → 새 커밋 SHA
  glj $1 "projects/$PENC/repository/commits" -X POST -H 'Content-Type: application/json' \
    -d "{\"branch\":\"main\",\"commit_message\":\"$2\",\"actions\":[{\"action\":\"create\",\"file_path\":\"webhook/$(date +%s%N).txt\",\"content\":\"$2\"}]}" \
    | py "import json,sys;print(json.load(sys.stdin)['id'])"
}
wait_new_build() { # job 이전번호 → 새 번호 (최대 90초)
  local i n; for i in $(seq 1 45); do n=$(jnum $1); [ "$n" -gt "$2" ] && { echo $n; return 0; }; sleep 2; done; echo none
}
for x in "old $JA $JB" "new $JB $JA"; do
  read -r s j other <<<"$x"
  before=$(snap); bj=$(jnum $j); bo=$(jnum $other)
  sha=$(push_commit $s "coexist-poc webhook test from $s $TS"); say "  [$s] main에 커밋 push ${sha:0:12} (전: $before)"
  n=$(wait_new_build $j $bj)
  if [ "$n" = none ]; then res FAIL "5 웹훅 $s → $j" "90초 안에 빌드 없음"; continue; fi
  r=$(wait_build_done $j $n); sleep 5; after=$(snap)
  say "  $j #$n → $r (후: $after)"; console $j $n
  cause=$(jget "job/$j/$n/api/json?tree=actions%5Bcauses%5BshortDescription%5D%5D" | py "import json,sys;print(';'.join(c['shortDescription'] for a in json.load(sys.stdin)['actions'] if a and 'causes' in a for c in a['causes']))")
  hr=$(cval $j $n POC_HOOK_REPO); bsha=$(cval $j $n POC_COMMIT)
  stc=$(gstatus $s "$sha" "jenkins/$j#$n"); o=old; [ $s = old ] && o=new; sto=$(gstatus $o "$sha" "jenkins/$j#$n")
  say "  원인='$cause' hookRepo=$hr 빌드커밋=${bsha:0:12} 상태: ${GC[$s]}=$stc ${GC[$o]}=$sto"
  if [ "$(jnum $other)" = "$bo" ] && [ "$bsha" = "$sha" ] && grep -q 'GitLab push' <<<"$cause"; then
    res PASS "5 웹훅 $s → $j 만 트리거" "#$n 원인='$cause', $other 번호 변화 없음($bo), 빌드 커밋=push 커밋"
  else res FAIL "5 웹훅 $s → $j 만 트리거" "#$n cause=$cause other=$(jnum $other)/$bo bsha=$bsha sha=$sha"; fi
  [ "$stc" = success ] && res PASS "5 커밋 상태 $j → ${GC[$s]}" "${GC[$s]}=$stc, ${GC[$o]}=$sto" || res FAIL "5 커밋 상태 $j → ${GC[$s]}" "${GC[$s]}=$stc ${GC[$o]}=$sto"
done
say "  (음성) secret token 검증: Jenkins로 직접 Push Hook 요청"
body='{"object_kind":"push","ref":"refs/heads/main","before":"0000000000000000000000000000000000000000","after":"'"${MAIN[old]}"'","user_name":"poc","project":{"id":1,"name":"app","path_with_namespace":"mig-coexist/app","http_url":"http://gitlab-source/mig-coexist/app.git","git_http_url":"http://gitlab-source/mig-coexist/app.git"},"repository":{"name":"app","url":"http://gitlab-source/mig-coexist/app.git","git_http_url":"http://gitlab-source/mig-coexist/app.git","homepage":"http://gitlab-source/mig-coexist/app"},"commits":[],"total_commits_count":0}'
ba=$(jnum $JA)
for x in "다른job(B)토큰 $SECB" "토큰없음 -" "틀린토큰 $(rnd)"; do
  read -r label tok <<<"$x"
  code=$({ [ "$tok" != - ] && printf 'header = "X-Gitlab-Token: %s"\n' "$tok"; true; } | T 30 curl -sS -K - -o "$DN" -w '%{http_code}' -X POST "$JURL/project/$JA" -H 'Content-Type: application/json' -H 'X-Gitlab-Event: Push Hook' -d "$body")
  say "  $JA 에 $label → http $code"
  [ "$code" = 401 ] && res PASS "5 secret 거부($label)" "http $code" || res FAIL "5 secret 거부($label)" "http $code"
done
sleep 8; [ "$(jnum $JA)" = "$ba" ] && res PASS "5 거부된 요청은 빌드 없음" "$JA 번호 $ba 유지" || res FAIL "5 거부된 요청은 빌드 없음" "$(jnum $JA)"

# ---------- 10. 시험 6: 잘못된 조합 ----------
say "10. [시험6] 잘못된 조합"
n=$(jbuild $JM); r=$(wait_build_done $JM $n); say "  $JM #$n (new 저장소 main + connection old) → $r"; console $JM $n
sha=$(cval $JM $n POC_COMMIT); so=$(gstatus old "$sha" "jenkins/$JM#$n"); sn=$(gstatus new "$sha" "jenkins/$JM#$n")
res INFO "6a new 저장소+old connection (new에만 있는 SHA)" "빌드 $r, 상태 old=$so new=$sn → 상태가 어디에도 안 남음(오류 메시지 없음)"
n=$(jbuild $JMS); r=$(wait_build_done $JMS $n); say "  $JMS #$n (new 저장소 shared + connection old) → $r"; console $JMS $n
sha=$(cval $JMS $n POC_COMMIT); so=$(gstatus old "$sha" "jenkins/$JMS#$n"); sn=$(gstatus new "$sha" "jenkins/$JMS#$n")
res INFO "6b new 저장소+old connection (양쪽에 있는 SHA)" "빌드 $r, commit=${sha:0:12} 상태 old=$so new=$sn → 상태가 엉뚱한 GitLab(old)에 기록"
n=$(jbuild $JW); r=$(wait_build_done $JW $n); say "  $JW #$n (new 저장소 + old checkout 자격증명) → $r"; console $JW $n
if [ "$r" = FAILURE ] && grep -qiE 'not authorized|Authentication|could not be found|401|not found' logs/console-$JW-$n.txt; then
  res PASS "2/6c 도메인 제한(checkout 자격증명)" "#$n FAILURE: $(grep -E 'could not be found|^hudson.plugins.git.GitException' logs/console-$JW-$n.txt | head -2 | sed 's/^hudson.plugins.git.GitException: //' | tr '\n' ' ' | cut -c1-260)"
else res FAIL "2/6c 도메인 제한(checkout 자격증명)" "#$n $r"; fi

# ---------- 11. 시험 4: 웹훅 전환(wave) ----------
say "11. [시험4] 웨이브 전환 흉내: $JA 의 URL·자격증명·connection만 new로 교체 (+ 웹훅을 new 저장소로 이동)"
before_builds=$(jget "job/$JA/api/json?tree=builds%5Bnumber%5D" | py "import json,sys;print(sorted(b['number'] for b in json.load(sys.stdin)['builds']))")
bnum=$(jnum $JA)
upsert_job $JA new new main "$SECA"
for h in $(glj old "projects/$PENC/hooks" | py "import json,sys;print(' '.join(str(h['id']) for h in json.load(sys.stdin) if h['url'].endswith('/project/$JA')))"); do
  glj old "projects/$PENC/hooks/$h" -X DELETE -o "$DN" -w "  [old] hook $h($JA) deleted %{http_code}\n"; done
add_hook new $JA "$SECA"
n=$(jbuild $JA); r=$(wait_build_done $JA $n); say "  $JA #$n → $r"; console $JA $n
mk=$(cval $JA $n POC_MARKER); sha=$(cval $JA $n POC_COMMIT); st=$(gstatus new "$sha" "jenkins/$JA#$n")
after_builds=$(jget "job/$JA/api/json?tree=builds%5Bnumber%5D" | py "import json,sys;print(sorted(b['number'] for b in json.load(sys.stdin)['builds']))")
oldmk=$(jget "job/$JA/${BN[$JA]}/consoleText" | sed -n 's/^POC_MARKER=//p' | tr -d '\r')
say "  이력 전: $before_builds / 후: $after_builds / 전환 전 #${BN[$JA]} marker='$oldmk'"
if [ "$r" = SUCCESS ] && grep -q 'SOURCE=new ' <<<"$mk " && [ "$n" = $((bnum+1)) ] && grep -q 'SOURCE=old' <<<"$oldmk"; then
  res PASS "4 웨이브 전환 후 빌드" "#$n marker='$mk' (#$bnum 다음 번호), 전환 전 #${BN[$JA]} 기록('$oldmk') 유지, new 상태=$st"
else res FAIL "4 웨이브 전환 후 빌드" "#$n r=$r mk=$mk bnum=$bnum"; fi
ba=$(jnum $JA); bb=$(jnum $JB)
sha=$(push_commit new "coexist-poc post-wave webhook $TS"); say "  [new] 전환 후 push ${sha:0:12} → $JA·$JB 둘 다 기대"
na=$(wait_new_build $JA $ba); nb=$(wait_new_build $JB $bb)
[ "$na" != none ] && wait_build_done $JA $na >/dev/null; [ "$nb" != none ] && wait_build_done $JB $nb >/dev/null
sa=$(gstatus new "$sha" "jenkins/$JA#$na"); sb=$(gstatus new "$sha" "jenkins/$JB#$nb")
[ "$na" != none ] && [ "$nb" != none ] && res PASS "4 전환 후 new 웹훅" "$JA #$na, $JB #$nb, 상태 new: A=$sa B=$sb" || res FAIL "4 전환 후 new 웹훅" "A=$na B=$nb"

# ---------- 12. 기존 job 영향 ----------
jget "api/json?tree=jobs%5Bname,lastBuild%5Bnumber%5D%5D" | py "import json,sys;print('  기존 job 마지막 빌드(후):',{j['name']:(j.get('lastBuild') or {}).get('number') for j in json.load(sys.stdin)['jobs'] if not j['name'].startswith('coexist-')})" | tee work/jobs-after.txt
say "결과 요약"; column -t -s $'\t' "$RES" || cat "$RES"
! grep -q '^FAIL' "$RES"
