#!/usr/bin/env bash
# [소스] 쓰기 중지 해제(롤백): 10-backup.sh WRITE_FREEZE=1 FREEZE_KEEP_STOPPED=1 로 멈춰 둔 소스를 원래대로
#  - puma·sidekiq 기동 → 10이 끈 Sidekiq cron만 다시 켬($STATE_DIR/freeze-cron-disabled.txt)
#  - 컷오버 롤백(대상 오픈 포기) 때 실행. 대상 오픈 뒤에는 소스를 다시 열지 않음(쓰기가 갈라짐)
#  - 재실행 안전: 이미 기동돼 있으면 start는 그대로, 목록 파일이 없으면 cron은 건드리지 않음
set -Eeuo pipefail
. "$(dirname "$0")/../server/lib.sh"
init_step src-11-unfreeze
require_root
require_cmds gitlab-ctl gitlab-rails
[ -f "$STATE_DIR/frozen" ] || [ -f "$STATE_DIR/freeze-cron-disabled.txt" ] || warn "쓰기 중지 기록 없음 → puma·sidekiq 기동만 확인"
src_unfreeze
wait_ready
{ gitlab-ctl status || true; } | sed 's/^/    /'
