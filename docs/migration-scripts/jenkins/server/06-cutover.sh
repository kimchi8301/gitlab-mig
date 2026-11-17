#!/usr/bin/env bash
# 06 컷오버 (가이드 10장)
#  [승인] 컷오버 시작 → (선택) 온프레미스 quietDown·진행 중 빌드 종료 대기 → 새 Jenkins 정지·백업
#  → 최종 rsync → prepare-home → 기동·로그 검토 → 재적용 Groovy(새 Jenkins에서만 한 설정) → Jenkins URL 변경
#  → 05 검증 → quiet-down 스크립트 삭제·큐 비우기·빌드 대기 해제 → 남은 수동 작업 목록 출력
# 재실행: 완료 표시가 있으면 건너뜀(FORCE=1로 다시. 최종 rsync가 다시 일어남에 주의)
. "$(dirname "$0")/lib.sh"
load_env; need_root
stage_begin 06-cutover
require_vars NEW_JENKINS_URL SRC_SSH_TARGET SRC_JENKINS_HOME
have_api || die "TARGET_API_USER / TARGET_API_TOKEN 필요"
if is_done 06-cutover; then
  log "이미 완료됨 ($(cat "$STATE_DIR/06-cutover.done")) → 건너뜀"; stage_end SKIP; exit 0
fi
[ -f "$STATE_DIR/05-verify.done" ] || die "05-verify 통과 후 진행"
check_home_mount

src_api() { curl -s -m 30 -u "$SRC_API_USER:$SRC_API_TOKEN" "$@"; }
do_src_qd=0
if [ "${CUTOVER_SRC_QUIETDOWN:-0}" = 1 ]; then
  require_vars SRC_URL SRC_API_USER
  [ -n "${SRC_API_TOKEN:-}" ] || die "CUTOVER_SRC_QUIETDOWN=1 이면 SRC_API_TOKEN 필요 (2.346.x는 API 토큰으로만 quietDown 성공)"
  do_src_qd=1
fi

confirm "컷오버 시작 ($ENV_NAME)
  - 온프레미스 빌드 정지: $([ $do_src_qd = 1 ] && echo "스크립트가 $SRC_URL/quietDown 호출 후 진행 중 빌드 종료 대기" || echo "수동으로 이미 했는지 확인 (POST /quietDown, 진행 중 빌드 0)")
  - 새 Jenkins 정지 → 백업 → 최종 rsync: 새 Jenkins에서만 한 설정(config.xml·credentials.xml·URL)은 온프레미스 값으로 바뀜
    → 재적용 Groovy: ${REAPPLY_GROOVY_DIR:-(없음)}
  - Jenkins URL → $NEW_JENKINS_URL, 빌드 대기 해제=${CUTOVER_RELEASE_QUIETDOWN:-1}
  - 롤백: 온프레미스 /cancelQuietDown, 웹훅·DNS 원복 (가이드 11장)"

# 1) 온프레미스 빌드 정지 (선택)
if [ $do_src_qd = 1 ]; then
  code=$(src_api -o /dev/null -w '%{http_code}' -X POST "$SRC_URL/quietDown")
  case "$code" in 200|302) log "온프레미스 quietDown 호출 (HTTP $code)";; *) die "온프레미스 quietDown 실패 (HTTP $code)";; esac
  deadline=$(( $(date +%s) + ${CUTOVER_DRAIN_TIMEOUT:-1800} ))
  while :; do
    busy=$(src_api "$SRC_URL/computer/api/json?tree=busyExecutors" | sed -n 's/.*"busyExecutors":\([0-9]*\).*/\1/p')
    oneoff=$(src_api "$SRC_URL/computer/api/json?depth=1&tree=computer%5BoneOffExecutors%5BcurrentExecutable%5Burl%5D%5D%5D" | { grep -o '"url"' || true; } | wc -l)
    log "온프레미스 진행 중 빌드: 실행기 ${busy:-?}개, Pipeline(one-off) ${oneoff}개"
    [ "${busy:-1}" = 0 ] && [ "$oneoff" = 0 ] && break
    [ "$(date +%s)" -lt "$deadline" ] || die "진행 중 빌드가 끝나지 않음 (CUTOVER_DRAIN_TIMEOUT). 온프레미스는 quietDown 상태로 남음"
    sleep 15
  done
fi

# 2) 새 Jenkins 정지 → 백업 → 최종 rsync → 격리
stop_jenkins
backup_home pre-cutover
sync_home
. "$SERVER_DIR/prepare-home.sh"

# 3) 기동 + 로그 검토
since=$(date '+%Y-%m-%d %H:%M:%S')
timeout "$(( ${JENKINS_START_TIMEOUT:-900} + 60 ))" systemctl start jenkins
wait_jenkins_up 120
sleep 10
review_start "$since" cutover
[ "$REVIEW_ISSUES" -eq 0 ] || die "기동 검토 문제 ${REVIEW_ISSUES}건 ($REVIEW_FILE) → 빌드 대기 상태로 멈춤. 롤백 여부 판단"

# 4) 재적용 Groovy (스크립트 콘솔로 실행, 출력은 로그에)
if [ -n "${REAPPLY_GROOVY_DIR:-}" ]; then
  for g in "$REAPPLY_GROOVY_DIR"/*.groovy; do
    [ -e "$g" ] || continue
    log "재적용: $(basename "$g")"
    jgroovy "$(cat "$g")" | sed 's/^/  | /' || die "재적용 실패: $g"
  done
fi

# 5) Jenkins URL (GitLab 커밋 상태 링크가 이 값으로 만들어짐)
jgroovy "def l = jenkins.model.JenkinsLocationConfiguration.get(); l.url = '${NEW_JENKINS_URL}'; l.save(); println 'URL=' + l.url; null" \
  | while read -r l; do log "Jenkins Location $l"; done

# 6) 검증 (빌드 대기 상태에서)
bash "$SERVER_DIR/05-verify.sh" || die "05 검증 실패 → 빌드 대기 상태로 멈춤"

# 7) 격리 해제
rm -f "$JENKINS_HOME/init.groovy.d/00-migration-quiet-down.groovy"
log "init.groovy.d/00-migration-quiet-down.groovy 삭제"
if [ "${CUTOVER_RELEASE_QUIETDOWN:-1}" = 1 ]; then
  out=$(jgroovy 'def j = jenkins.model.Jenkins.get(); def n = j.queue.items.length; j.queue.clear(); j.doCancelQuietDown(); println "QUEUE_CLEARED=" + n + " QUIET=" + j.isQuietingDown(); null')
  log "빌드 대기 해제: $out"
else
  log "빌드 대기 유지 (CUTOVER_RELEASE_QUIETDOWN=0). 해제: 큐 비운 뒤 /cancelQuietDown"
fi

cat <<EOF | tee -a "$LOG_DIR/cutover-checklist-${ENV_NAME}.txt"
== 남은 수동 작업 ($ENV_NAME, $(ts)) ==
[ ] 보안 그룹 아웃바운드를 운영 기준으로 개방 (GitLab, Nexus, SSM·EC2·ELB API·S3, 메일)
[ ] 빌드 에이전트(EC2 플러그인, Java 21 JavaPath) 연결 확인, 라벨 배정 확인 (가이드 8장)
[ ] GitLab 웹훅 URL → ${NEW_JENKINS_URL}project/<JOB>, Secret token 일치 확인 (403이면 토큰 누락)
[ ] ALB 대상 그룹 / DNS 전환, 사용자 공지
[ ] 대표 job 빌드 + GitLab 커밋 상태 반영 확인
[ ] 온프레미스는 quietDown 상태 유지 (양쪽 동시 빌드 금지). 롤백 판단 시한: ______
EOF
mark_done 06-cutover
stage_end OK
