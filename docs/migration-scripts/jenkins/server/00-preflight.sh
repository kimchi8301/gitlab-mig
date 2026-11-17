#!/usr/bin/env bash
# 00 사전 확인 (가이드 1장): 소스 버전·플러그인·job·사용자·자격증명·노드 집계, 대상 디스크 확인
# 소스에는 읽기만 함 (ssh로 읽기 전용 셸 스크립트 실행). 결과: $REF_DIR/preflight/
. "$(dirname "$0")/lib.sh"
load_env; need_root
stage_begin 00-preflight
require_vars SRC_SSH_TARGET SRC_JENKINS_HOME

# 대상 쪽 기본 도구 (EC2 기본 이미지에 없을 수 있음)
miss=()
for c in ssh rsync unzip tar curl python3; do command -v "$c" >/dev/null || miss+=("$c"); done
if [ ${#miss[@]} -gt 0 ]; then
  log "도구 설치: ${miss[*]}"
  pk=(); for c in "${miss[@]}"; do case $c in ssh) pk+=(openssh-clients);; python3) pk+=(python3);; curl) pk+=(curl-minimal);; *) pk+=("$c");; esac; done
  timeout 600 dnf -y install "${pk[@]}"
fi

P="$REF_DIR/preflight"; install -d -m 700 "$P"
RAW="$P/source-raw.txt"

log "소스 접속 확인: $SRC_SSH_TARGET (run-as=${SRC_RUN_AS:-ssh 계정})"
# 원격 스크립트: 읽기 명령만 사용 (cat/grep/sed/find/du/ls)
REMOTE=$(cat <<'R'
set -u
H="$1"; cd "$H" || { echo "NO_HOME"; exit 3; }
sec() { echo "### $1"; }
kv() { printf '%s=%q\n' "$1" "$2"; }
sec meta
kv WHOAMI "$(id -un)"
kv VERSION "$(sed -n 's:.*<version>\(.*\)</version>.*:\1:p' config.xml | head -1)"
kv HOME_SIZE "$(du -sk --exclude=./workspace . 2>/dev/null | cut -f1)"
kv WORKSPACE_SIZE "$(du -sk workspace 2>/dev/null | cut -f1)"
kv BUILDS_SIZE "$(find jobs -type d -name builds -prune -print0 2>/dev/null | du -skc --files0-from=- 2>/dev/null | tail -1 | cut -f1)"
kv SECURITY_REALM "$(grep -o '<securityRealm class="[^"]*"' config.xml | head -1 | cut -d'"' -f2)"
kv AUTHZ "$(grep -o '<authorizationStrategy class="[^"]*"' config.xml | head -1 | cut -d'"' -f2)"
kv NUM_EXECUTORS "$(sed -n 's:.*<numExecutors>\(.*\)</numExecutors>.*:\1:p' config.xml | head -1)"
kv USERS "$(find users -mindepth 2 -maxdepth 2 -name config.xml 2>/dev/null | wc -l)"
kv CREDENTIALS "$(grep -cE '^ *<id>' credentials.xml 2>/dev/null || echo 0)"
kv NODES "$(find nodes -mindepth 2 -maxdepth 2 -name config.xml 2>/dev/null | wc -l)"
kv VIEWS "$(sed -n '/^  <views>/,/^  <\/views>/p' config.xml | grep -cE '^    <[^/]')"
kv INIT_GROOVY "$(ls init.groovy.d 2>/dev/null | tr '\n' ' ')"
kv GITLAB_SECRET_TOKEN_JOBS "$(find jobs -name config.xml -not -path '*/builds/*' -print0 2>/dev/null | xargs -0 -r grep -l '<secretToken>' | wc -l)"
kv MASTER_KEY "$(test -s secrets/master.key && echo yes || echo no)"
kv HUDSON_UTIL_SECRET "$(test -s secrets/hudson.util.Secret && echo yes || echo no)"
kv QUEUE_XML "$(test -e queue.xml && echo yes || echo no)"
sec jobs
# 상대경로<TAB>루트요소<TAB>nextBuildNumber<TAB>마지막 빌드 번호
find jobs -name config.xml -not -path '*/builds/*' -not -path '*/modules/*' 2>/dev/null | sort | while read -r f; do
  d=$(dirname "$f")
  root=$(sed -e 's/<?xml[^?]*?>//' "$f" | grep -m1 -o '<[A-Za-z][^ >/]*' | head -1 | tr -d '<')
  nb=$(cat "$d/nextBuildNumber" 2>/dev/null || echo -)
  lb=$(ls "$d/builds" 2>/dev/null | grep -E '^[0-9]+$' | sort -n | tail -1)
  printf '%s\t%s\t%s\t%s\n' "$d" "$root" "$nb" "${lb:--}"
done
sec plugins
# 이름<TAB>버전<TAB>disabled<TAB>pinned
for m in plugins/*/META-INF/MANIFEST.MF; do
  [ -e "$m" ] || continue
  n=$(grep -m1 '^Short-Name:' "$m" | cut -d' ' -f2 | tr -d '\r')
  v=$(grep -m1 '^Plugin-Version:' "$m" | cut -d' ' -f2 | tr -d '\r')
  dis=no; ls plugins/"$n".[jh]pi.disabled >/dev/null 2>&1 && dis=yes
  pin=no; ls plugins/"$n".[jh]pi.pinned >/dev/null 2>&1 && pin=yes
  printf '%s\t%s\t%s\t%s\n' "$n" "$v" "$dis" "$pin"
done
sec assigned
find jobs -name config.xml -not -path '*/builds/*' -print0 2>/dev/null | xargs -0 -r grep -ho '<assignedNode>[^<]*' | sed 's/<assignedNode>//' | sort | uniq -c
sec nodes
for c in nodes/*/config.xml; do
  [ -e "$c" ] || continue
  printf '%s\tlabel=%s\n' "$(sed -n 's:^  <name>\(.*\)</name>:\1:p' "$c" | head -1)" "$(sed -n 's:.*<label>\(.*\)</label>.*:\1:p' "$c" | head -1)"
done
sec tools
ls *.xml | grep -iE 'Maven|JDK|Gradle|Ant|Git' || true
sed -n '/<jdks>/,/<\/jdks>/p' config.xml | grep -E '<(name|home)>' || true
echo "### end"
R
)
src_ssh "$(src_run_prefix)bash -s -- '$SRC_JENKINS_HOME'" <<< "$REMOTE" > "$RAW" \
  || die "소스 읽기 실패 (ssh·권한·경로 확인)"
grep -q '^### end' "$RAW" || die "소스 출력이 불완전함: $RAW"

# 섹션 분리
awk -v d="$P" '/^### /{s=$2; next} s!="" && s!="end"{print > (d "/source-" s ".txt")}' "$RAW"
cp "$P/source-meta.txt" "$P/expected.env"

. "$P/expected.env"
JOBS_FILE="$P/source-jobs.txt"; touch "$JOBS_FILE" "$P/source-plugins.txt" "$P/source-assigned.txt" "$P/source-nodes.txt"
{
  echo "# 사전 확인 요약 ($ENV_NAME, $(ts))"
  echo "소스 계정=$WHOAMI 버전=$VERSION 홈=$((HOME_SIZE/1024))MB(workspace 제외) 빌드이력=$((BUILDS_SIZE/1024))MB workspace=$((${WORKSPACE_SIZE:-0}/1024))MB"
  echo "인증=$SECURITY_REALM 권한=$AUTHZ 내장실행기=$NUM_EXECUTORS"
  echo "사용자=$USERS 자격증명(전역)=$CREDENTIALS 노드=$NODES 뷰=$VIEWS"
  echo "item 수=$(wc -l < "$JOBS_FILE") / 유형별:"
  cut -f2 "$JOBS_FILE" | sort | uniq -c | sed 's/^/  /'
  echo "플러그인=$(wc -l < "$P/source-plugins.txt") (disabled $(awk -F'\t' '$3=="yes"' "$P/source-plugins.txt" | wc -l), pinned $(awk -F'\t' '$4=="yes"' "$P/source-plugins.txt" | wc -l))"
  echo "assignedNode 값 (8.2 매핑표 작성용):"; sed 's/^/  /' "$P/source-assigned.txt"
  echo "노드:"; sed 's/^/  /' "$P/source-nodes.txt"
  echo "init.groovy.d=${INIT_GROOVY:-없음}  GitLab secretToken job=$GITLAB_SECRET_TOKEN_JOBS  queue.xml=$QUEUE_XML"
  echo "secrets: master.key=$MASTER_KEY hudson.util.Secret=$HUDSON_UTIL_SECRET"
} > "$P/summary.txt"
cat "$P/summary.txt"

[ "$MASTER_KEY" = yes ] && [ "$HUDSON_UTIL_SECRET" = yes ] || die "소스 secrets 키 파일을 읽지 못함 → 자격증명 복호화 불가"
grep -q 'maven2-moduleset' "$JOBS_FILE" && warn "Maven 프로젝트 유형 job 있음 → JDK 8·11로 빌드하면 실패(가이드 2장). 빌드 JDK 확인 필요"
[ -n "${INIT_GROOVY:-}" ] && warn "소스 init.groovy.d 스크립트 있음 → 최신 코어에서 동작하는지 확인 필요(가이드 12장)"
[ "$NODES" -gt 0 ] && warn "노드 ${NODES}개는 이관하지 않음(참고용). NODE_LABEL_MAP_FILE 작성 필요"

# 대상 디스크 여유
install -d "$JENKINS_HOME"
avail=$(df -Pk "$JENKINS_HOME" | awk 'NR==2{print $4}')
log "대상 $JENKINS_HOME 여유 $((avail/1024))MB / 필요(추정) $((HOME_SIZE/1024))MB"
[ "$avail" -gt $((HOME_SIZE * 12 / 10)) ] || die "대상 디스크 여유 부족 (홈 크기의 1.2배 미만)"

# 선택: 소스 자격증명 해시 (Groovy 읽기 전용, SRC_URL·SRC_API_USER·SRC_API_TOKEN이 있을 때만)
if [ -n "${SRC_URL:-}" ] && [ -n "${SRC_API_USER:-}" ] && [ -n "${SRC_API_TOKEN:-}" ]; then
  jgroovy "$(cat "$SERVER_DIR/groovy/cred-hashes.groovy")" "$SRC_URL" "$SRC_API_USER" "$SRC_API_TOKEN" > "$P/source-cred-hashes.txt" \
    && log "소스 자격증명 해시 저장: $(wc -l < "$P/source-cred-hashes.txt")건" \
    || warn "소스 자격증명 해시 조회 실패 (05에서 비교 생략)"
fi
chmod -R go-rwx "$P"
mark_done 00-preflight
stage_end OK
