#!/usr/bin/env bash
# [대상] 백업과 같은 버전·에디션 GitLab 설치 (기본 CE 17.1.2)
#  - 공식 문서: 복원은 백업을 만든 것과 정확히 같은 버전·종류(CE/EE)에만 가능 → 최신판이 아니라 소스 버전을 먼저 설치
#  - 설치 전에 /etc/gitlab/gitlab.rb를 gitlab.rb.tmpl(+env)로 만들어 둠 → 패키지가 이 파일로 첫 reconfigure
#    (https external_url이어도 Let's Encrypt 끔, nginx 포트·저장소 경로를 온프렘과 같게)
#  - 재실행: 이미 같은 버전이 설치돼 있거나 복원·업그레이드가 진행된 뒤면 건너뜀
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 01-install
require_root
require_vars EXTERNAL_URL

cur=$(installed_gitlab)
if is_done 01-install || [ -f "$STATE_DIR/02-restore.done" ]; then
  log "건너뜀: 이미 설치 완료(현재 ${cur:-없음})"; exit 0
fi
want="$GITLAB_SRC_EDITION $GITLAB_SRC_VERSION"
if [ -n "$cur" ] && [ "$cur" != "$want" ]; then
  die "다른 GitLab($cur)이 이미 설치돼 있음. 백업 버전($want)과 같아야 복원 가능"
fi

# 저장소 경로(온프렘과 같은 git_data_dirs 경로). 상위 폴더는 미리 있어야 함(별도 EBS 마운트 권장)
if [ -n "${REPO_DATA_DIR:-}" ]; then
  mkdir -p "$REPO_DATA_DIR"
  log "저장소 경로: $REPO_DATA_DIR ($(df -hP "$REPO_DATA_DIR" | awk 'NR==2{print $1" 여유 "$4}'))"
fi
mkdir -p /etc/gitlab; chmod 775 /etc/gitlab
if [ ! -f /etc/gitlab/gitlab.rb ] || ! grep -q 'gitlab-migration: 대상' /etc/gitlab/gitlab.rb; then
  [ ! -f /etc/gitlab/gitlab.rb ] || cp -p /etc/gitlab/gitlab.rb "/etc/gitlab/gitlab.rb.pre-install-$(date +%s)"
  t=$(mktemp_secret); build_gitlab_rb "" "$t"
  install -m 600 -o root -g root "$t" /etc/gitlab/gitlab.rb
  log "gitlab.rb 생성(템플릿). 활성 키:"; rb_keys /etc/gitlab/gitlab.rb | sed 's/^/    /'
fi

t0=$(date +%s)
if [ -z "$cur" ]; then
  log "설치: gitlab-$GITLAB_SRC_EDITION $GITLAB_SRC_VERSION, external_url=$EXTERNAL_URL"
  pkg_install "$GITLAB_SRC_EDITION" "$GITLAB_SRC_VERSION"
else
  log "이미 설치됨: $cur"
fi
[ "$(installed_gitlab)" = "$want" ] || die "설치 후 버전 불일치: $(installed_gitlab)"

# 패키지 설치 중 reconfigure가 실패했거나 systemd 미기동이면 여기서 다시 맞춤
systemctl is-active --quiet gitlab-runsvdir || systemctl enable --now gitlab-runsvdir
grep -qE "^\s*external_url\s+['\"]${EXTERNAL_URL}['\"]" /etc/gitlab/gitlab.rb || die "gitlab.rb external_url이 $EXTERNAL_URL 아님"
timeout 1800 gitlab-ctl reconfigure > "$LOG_DIR/01-reconfigure.out" 2>&1 || { tail -40 "$LOG_DIR/01-reconfigure.out"; die "reconfigure 실패"; }
wait_ready
{ gitlab-ctl status || true; } | sed 's/^/    /'   # 일부 서비스가 내려가 있으면 종료 코드 6
log "Gitaly 저장소: $(gitaly_storage_paths | tr '\n' ' ')"
log "설치 소요 $(( $(date +%s) - t0 ))s"
mark_done 01-install
