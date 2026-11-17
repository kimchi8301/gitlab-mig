#!/usr/bin/env bash
# 04 격리와 첫 기동 (가이드 7장)
#  1) prepare-home(실행기 0·queue 제거·quiet down·라벨 매핑)  2) 아웃바운드 차단 확인
#  3) 기동 전 백업(스냅샷 또는 홈 tar)  [승인]  4) systemctl start  5) 기동 로그·failedPlugins·Manage Old Data 검토
#  6) 문제 0건이면 정지 → 검증 기준점 백업 → 다시 기동(빌드 대기 상태 유지)
# 재실행: 완료 표시가 있으면 건너뜀. 플러그인을 고친 뒤 다시 하려면 FORCE=1 (스냅샷에서 되돌릴지 먼저 판단)
. "$(dirname "$0")/lib.sh"
load_env; need_root
stage_begin 04-first-start
[ -f "$STATE_DIR/03-plugins.done" ] || die "03-plugins 먼저 실행"
if is_done 04-first-start; then
  log "이미 완료됨 ($(cat "$STATE_DIR/04-first-start.done")) → 건너뜀. 다시 하려면 FORCE=1"
  stage_end SKIP; exit 0
fi
check_home_mount
stop_jenkins

# 1) 격리 스크립트
. "$SERVER_DIR/prepare-home.sh"
[ -d "$JENKINS_HOME/nodes" ] && [ -n "$(ls -A "$JENKINS_HOME/nodes")" ] && warn "홈에 nodes/가 있음 (가이드 7.2: 첫 기동 때는 없어야 함)"

# 2) 아웃바운드 차단 확인 (보안 그룹은 도메인 지정 불가 → 443 아웃바운드를 닫았는지 실제 접속으로 확인)
open_urls=()
for u in ${ISOLATION_PROBE_URLS:-}; do
  if curl -s -o /dev/null -m 8 "$u"; then open_urls+=("$u"); fi
done
if [ ${#open_urls[@]} -gt 0 ]; then
  if [ "${ALLOW_OUTBOUND_AT_FIRST_START:-0}" = 1 ]; then warn "아웃바운드 열림(허용 설정): ${open_urls[*]}"
  else die "아웃바운드가 열려 있음: ${open_urls[*]} → 보안 그룹 아웃바운드를 AD 389/636만 남기고 닫을 것 (가이드 7.2)"; fi
else
  log "아웃바운드 차단 확인: ${ISOLATION_PROBE_URLS:-(검사 URL 없음)} 접속 불가"
fi

# 3) 기동 직전 백업 (7.3: 최신 코어가 한 번 저장한 홈은 되돌릴 수 없음)
backup_home pre-first-start
confirm "첫 기동: Jenkins $(rpm -q --qf '%{VERSION}' jenkins) 를 이관 홈으로 기동
  - 기동 전 백업: $LAST_BACKUP
  - 격리: 실행기 0, quiet down, queue 제거, 아웃바운드 차단 확인
  - 기동 후 로그·Manage Old Data가 정리되기 전에는 설정 화면을 저장하지 말 것"

# 4) 기동
since=$(date '+%Y-%m-%d %H:%M:%S')
log "systemctl start jenkins"
timeout "$(( ${JENKINS_START_TIMEOUT:-900} + 60 ))" systemctl start jenkins || {
  journalctl -u jenkins --since "$since" -o cat --no-pager | tail -40; die "기동 실패"; }
wait_jenkins_up 120
sleep 10   # 기동 직후 플러그인 초기화 로그가 늦게 찍히는 경우 대비

# 5) 로그 검토
review_start "$since" first-start
grep -q '00-migration-quiet-down' "$REVIEW_FILE" || warn "로그에서 quiet-down 스크립트 실행 흔적을 찾지 못함"
if have_api && [ "${API_QUIETING_DOWN:-}" != true ]; then die "빌드 대기(quiet down) 상태가 아님 → 즉시 정지 후 원인 확인"; fi
if [ "$REVIEW_ISSUES" -gt 0 ]; then
  sed -n '1,60p' "$REVIEW_FILE"
  die "문제 ${REVIEW_ISSUES}건 (플러그인 로드 실패·Old Data) → plugins.txt 수정(PLUGINS_EXTRA_FILE) 후 03 → FORCE=1 04 재실행. Jenkins는 실행 중(설정 저장 금지)"
fi
log "기동 로그 검토 통과 (플러그인 로드 실패 0건, Old Data 0건)"

# 6) 검증 기준점 백업 후 다시 기동
stop_jenkins
backup_home post-first-start
since=$(date '+%Y-%m-%d %H:%M:%S')
timeout "$(( ${JENKINS_START_TIMEOUT:-900} + 60 ))" systemctl start jenkins
wait_jenkins_up 120
log "검증용으로 다시 기동 (빌드 대기 상태)"
mark_done 04-first-start
stage_end OK
