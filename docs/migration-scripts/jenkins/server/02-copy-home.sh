#!/usr/bin/env bash
# 02 홈 복사 (가이드 5장): 온프레미스 JENKINS_HOME → 새 홈. plugins/·nodes/는 참고용 폴더로만.
# 제외: plugins nodes workspace war cache tools logs updates queue.xml (lib.sh HOME_EXCLUDES)
# [승인] 대량 복사 시작 전. 재실행하면 rsync로 차이만 다시 맞춤(리허설 재동기화).
. "$(dirname "$0")/lib.sh"
load_env; need_root
stage_begin 02-copy-home
require_vars SRC_SSH_TARGET SRC_JENKINS_HOME
[ -f "$STATE_DIR/01-install.done" ] || die "01-install 먼저 실행"
[ -f "$REF_DIR/preflight/expected.env" ] || die "00-preflight 먼저 실행"
check_home_mount

# 이미 기동한 홈을 다시 덮어쓰는 경우(리허설 재동기화) → 안내 후 정지
if jenkins_active; then
  warn "jenkins 실행 중. 복사 전에 정지함 (승인 후)"
fi

# 접속·읽기 권한 사전 확인 (읽기 전용 명령만)
src_ssh "$(src_run_prefix)test -r '$SRC_JENKINS_HOME/secrets/master.key' -a -r '$SRC_JENKINS_HOME/credentials.xml'" < /dev/null \
  || die "소스 홈의 secrets/credentials.xml을 읽을 수 없음 → Jenkins 실행 계정으로 접속하거나 SRC_RUN_AS 지정"
src_ssh "command -v rsync" < /dev/null >/dev/null || die "소스에 rsync 없음"

. "$REF_DIR/preflight/expected.env"
first=yes; [ -f "$JENKINS_HOME/config.xml" ] && first=no
excl=$(printf '%s ' "${HOME_EXCLUDES[@]}" | sed 's/--exclude //g')
confirm "홈 복사 시작: $SRC_SSH_TARGET:$SRC_JENKINS_HOME (Jenkins $VERSION, 약 $((HOME_SIZE/1024))MB) → $JENKINS_HOME
  - 제외: $excl
  - --delete: 대상에만 있는 파일은 지움(제외 대상은 보존). 첫 복사=$first
  - 소스 빌드가 없는 시간인지 확인 (빌드 중 복사하면 Pipeline이 재개될 수 있음)"

stop_jenkins
t0=$(date +%s)
sync_home
log "복사 소요 $(( $(date +%s) - t0 ))초"

# 기본 점검
test -s "$JENKINS_HOME/secrets/master.key" && test -s "$JENKINS_HOME/secrets/hudson.util.Secret" \
  || die "secrets 키 파일 누락"
test -s "$JENKINS_HOME/credentials.xml" || warn "credentials.xml 없음(자격증명이 없으면 정상)"
if [ "$first" = yes ]; then
  for d in nodes workspace; do [ -e "$JENKINS_HOME/$d" ] && warn "$JENKINS_HOME/$d 가 있음 (제외 대상)"; done
fi
n=$(find "$JENKINS_HOME/jobs" -name config.xml -not -path '*/builds/*' -not -path '*/modules/*' 2>/dev/null | wc -l)
exp=$(wc -l < "$REF_DIR/preflight/source-jobs.txt")
log "job config.xml: 대상 $n / 소스 $exp"
[ "$n" -eq "$exp" ] || warn "job 수 차이 → 사전 확인 이후 소스가 바뀌었을 수 있음 (00 재실행)"
mark_done 02-copy-home
stage_end OK
