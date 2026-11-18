#!/usr/bin/env bash
# 로컬 검증 전체 실행: 대상 컨테이너를 새로 만든 뒤 server/ 00~06을 순서대로 실행하고 기대 결과와 비교
#   전제: mig-jenkins-src 실행 중(시드 완료), 이미지 mig-jenkins-tgt:rocky9.5 있음
#   결과: work/run-all-<시각>.log, 마지막에 RESULT 표
set -Euo pipefail
export MSYS_NO_PATHCONV=1
HERE="$(cd "$(dirname "$0")" && pwd)"
# 동시 실행 금지: 이전 실행이 남아 있으면 새로 만든 컨테이너에 격리(nft)를 걸어 설치가 막힘 (실제로 겪음)
LOCK="$HERE/work/run-all.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  echo "다른 run-all 실행 중 (pid $(cat "$LOCK/pid" 2>/dev/null)). 끝났으면 $LOCK 삭제 후 재실행" >&2; exit 9
fi
echo $$ > "$LOCK/pid"
trap 'rm -f "$LOCK/pid"; rmdir "$LOCK" 2>/dev/null' EXIT
LOG="$HERE/work/run-all-$(date +%Y%m%d-%H%M%S).log"
exec > >(tee -a "$LOG") 2>&1
T=mig-jenkins-tgt
TOK=$(docker exec mig-jenkins-src cat /tmp/seed-admin-token)
RES=()
res() { RES+=("$(printf '%-4s | %-44s | %s' "$1" "$2" "$3")"); echo ">>> $1 $2 ($3)"; }
expect_rc() { # 설명 기대rc 명령...
  local d="$1" want="$2"; shift 2
  echo "=== $d"; "$@"; local rc=$?
  [ "$rc" = "$want" ] && res PASS "$d" "rc=$rc" || res FAIL "$d" "rc=$rc 기대=$want"
}
stage() { bash "$HERE/run-stage.sh" "$@"; }
tg() { docker exec "$T" curl -s -m 60 -u "admin:$TOK" --data-urlencode "script=$1" http://127.0.0.1:8080/scriptText; }
sg() { docker exec "$T" curl -s -m 60 -u "admin:$TOK" --data-urlencode "script=$1" http://mig-jenkins-src:8080/jenkins/scriptText; }
lastlog() { docker exec "$T" sh -c "ls -t /var/log/jenkins-migration/*-$1.log | head -1 | xargs cat"; }

echo "=== 대상 컨테이너 새로 만들기"
docker rm -f "$T" >/dev/null 2>&1 || true
docker run -d --name "$T" --hostname "$T" --network mig-jenkins-net -p 18090:8080 \
  --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw mig-jenkins-tgt:rocky9.5 >/dev/null
for i in $(seq 1 30); do docker exec "$T" systemctl is-system-running 2>/dev/null | grep -qE 'running|degraded' && break; sleep 2; done
res "$( [ "$(docker exec "$T" ps -p 1 -o comm=)" = systemd ] && echo PASS || echo FAIL)" "systemd PID 1 (Rocky 9.5 컨테이너)" "$(docker exec "$T" systemctl is-system-running)"
# 격리 순서: 00~03은 아웃바운드 필요(dnf·pkg.jenkins.io·UC·GitHub) → 03 뒤 on → 06 뒤 off(운영 기준 개방)
bash "$HERE/isolate-target.sh" off
o=$(docker exec "$T" curl -s -o /dev/null -m 20 -w '%{http_code}' https://pkg.jenkins.io/rpm-stable/jenkins.repo)
[ "$o" = 200 ] && res PASS "시작 시 대상 아웃바운드 열림(설치용)" "pkg.jenkins.io $o" || { res FAIL "시작 시 대상 아웃바운드" "HTTP $o"; printf '%s\n' "${RES[@]}"; exit 1; }
# 소스가 이전 실행의 컷오버로 quietDown 상태면 풀어 둠 (시험 반복용)
sg 'jenkins.model.Jenkins.get().doCancelQuietDown(); null' >/dev/null

expect_rc "00-preflight" 0 stage 00-preflight.sh
expect_rc "01-install" 0 stage 01-install.sh
expect_rc "01-install 재실행(건너뜀)" 0 stage 01-install.sh
lastlog 01-install | grep -q '이미 설치됨' && res PASS "01 재실행 시 설치 건너뜀" "-" || res FAIL "01 재실행 시 설치 건너뜀" "-"
res "$(docker exec "$T" sh -c 'test "$(id -u jenkins)" = 1500 && rpm -q jenkins | grep -q 2.580.2 && test "$(systemctl is-enabled jenkins)" = disabled' && echo PASS || echo FAIL)" "uid 1500·jenkins-2.580.2·disabled" "$(docker exec "$T" sh -c 'id jenkins; rpm -q jenkins')"
expect_rc "02 승인 거부(n) → 중단" 3 env STAGE_TIMEOUT=300 AUTO_APPROVE=0 APPROVE_INPUT=n bash "$HERE/run-stage.sh" 02-copy-home.sh
expect_rc "02 승인(y) → 홈 복사" 0 env STAGE_TIMEOUT=300 AUTO_APPROVE=0 APPROVE_INPUT=y bash "$HERE/run-stage.sh" 02-copy-home.sh
res "$(docker exec "$T" sh -c 'test ! -e /var/lib/jenkins/plugins && test ! -e /var/lib/jenkins/nodes && test ! -e /var/lib/jenkins/workspace && test -s /var/lib/jenkins/secrets/master.key' && echo PASS || echo FAIL)" "02 제외(plugins·nodes·workspace)·secrets 복사" "$(docker exec "$T" sh -c 'ls /data/jenkins-migration/ref/plugins | wc -l') ref files"
expect_rc "03-plugins" 0 stage 03-plugins.sh
expect_rc "03-plugins 재실행(같은 목록 → 건너뜀)" 0 stage 03-plugins.sh
expect_rc "04 아웃바운드 열린 상태 → 중단" 1 stage 04-first-start.sh
bash "$HERE/isolate-target.sh" on
expect_rc "04-first-start (격리 후)" 0 stage 04-first-start.sh
expect_rc "04 재실행(건너뜀)" 0 stage 04-first-start.sh

echo "=== 기동 직후 타이머 빌드 차단 확인 (pipeline-timer H/2 → 3분 대기)"
before=$(tg 'println jenkins.model.Jenkins.get().getItem("pipeline-timer").nextBuildNumber; null' | tr -d '\r\n ')
sleep 180
after=$(tg 'println jenkins.model.Jenkins.get().getItem("pipeline-timer").nextBuildNumber; null' | tr -d '\r\n ')
q=$(tg 'println jenkins.model.Jenkins.get().queue.items.collect{ it.task.name }; null' | tr -d '\r\n')
[ "$before" = "$after" ] && res PASS "quiet down 중 타이머 빌드 미시작" "next $before→$after, queue=$q" || res FAIL "quiet down 중 타이머 빌드 미시작" "next $before→$after"

echo "=== 시험 빌드 중 다른 job 차단(QueueTaskDispatcher) 확인"
# pipeline-timer를 큐에 넣은 상태에서 05 실행 → 05가 큐를 비우므로, 05 실행 중 끼어드는지 대신 직접 확인
DT=$(cat <<'G'
import hudson.model.Queue
import hudson.model.queue.*
class OnlyX extends QueueTaskDispatcher {
  CauseOfBlockage canRun(Queue.Item i) { new CauseOfBlockage() { String getShortDescription() { 'blocked-by-test' } } }
}
def j = jenkins.model.Jenkins.get(); def d = new OnlyX(); def ext = j.getExtensionList(QueueTaskDispatcher); ext.add(d)
def before = j.getItem('pipeline-timer').nextBuildNumber
try { j.doCancelQuietDown(); j.getItem('pipeline-timer').scheduleBuild2(0); sleep(8000)
  println "WHY=" + j.queue.items.find { it.task.name == 'pipeline-timer' }?.why + " NEXT=" + before + "->" + j.getItem('pipeline-timer').nextBuildNumber
} finally { j.doQuietDown(); ext.remove(d); j.queue.clear() }
null
G
)
o=$(tg "$DT" | tr -d '\r\n'); echo "$o"
echo "$o" | grep -q 'WHY=blocked-by-test' && res PASS "dispatcher가 대기 해제 중 다른 job 차단" "$o" || res FAIL "dispatcher 차단" "$o"

expect_rc "05-verify" 0 stage 05-verify.sh
expect_rc "05-verify 재실행" 0 stage 05-verify.sh

echo "=== 컷오버 전 상황 만들기: 새 Jenkins에만 한 설정 + 소스에 새 빌드"
tg 'def j=jenkins.model.Jenkins.get(); j.setSystemMessage("target-only-setting"); j.save(); null' >/dev/null
docker exec "$T" curl -s -m 30 -u "admin:$TOK" -X POST http://mig-jenkins-src:8080/jenkins/job/freestyle-hello/build >/dev/null
sleep 20
src_next=$(sg 'println jenkins.model.Jenkins.get().getItem("freestyle-hello").nextBuildNumber; null' | tr -d '\r\n ')
echo "소스 freestyle-hello next=$src_next"

expect_rc "06-cutover" 0 stage 06-cutover.sh
o=$(tg 'def j=jenkins.model.Jenkins.get(); println "MSG=" + j.systemMessage + "|QUIET=" + j.isQuietingDown() + "|NEXT=" + j.getItem("freestyle-hello").nextBuildNumber + "|URL=" + jenkins.model.JenkinsLocationConfiguration.get().url + "|EXEC=" + j.numExecutors; null' | tr -d '\r\n')
echo "$o"
echo "$o" | grep -q 'MSG=AWS 이관 완료 (local)' && res PASS "최종 rsync가 대상 전용 설정을 덮어씀 → 재적용됨" "$o" || res FAIL "재적용" "$o"
echo "$o" | grep -q "NEXT=$src_next|" && res PASS "최종 rsync로 소스 새 빌드 반영" "next=$src_next" || res FAIL "최종 rsync 새 빌드" "src=$src_next $o"
echo "$o" | grep -q 'QUIET=false' && res PASS "컷오버 후 빌드 대기 해제" "-" || res FAIL "빌드 대기 해제" "$o"
echo "$o" | grep -q 'URL=http://localhost:18090/' && res PASS "Jenkins Location URL 변경" "-" || res FAIL "URL" "$o"
docker exec "$T" test ! -e /var/lib/jenkins/init.groovy.d/00-migration-quiet-down.groovy && res PASS "quiet-down 스크립트 삭제" "-" || res FAIL "quiet-down 스크립트 삭제" "-"
sq=$(sg 'println jenkins.model.Jenkins.get().isQuietingDown(); null' | tr -d '\r\n ')
[ "$sq" = true ] && res PASS "온프레미스(소스) quietDown 상태 유지" "-" || res FAIL "소스 quietDown" "$sq"
expect_rc "06 재실행(건너뜀)" 0 stage 06-cutover.sh
bash "$HERE/isolate-target.sh" off   # 컷오버 후 아웃바운드 운영 기준 개방에 해당
res "$(curl -s -I -m 10 http://127.0.0.1:18090/login | head -1 | grep -q 200 && echo PASS || echo FAIL)" "호스트 18090 → 새 Jenkins 로그인 화면" "-"

echo; echo "===== RESULT ====="; printf '%s\n' "${RES[@]}"
echo "PASS $(printf '%s\n' "${RES[@]}" | grep -c '^PASS') / FAIL $(printf '%s\n' "${RES[@]}" | grep -c '^FAIL')"
echo "log: $LOG"
