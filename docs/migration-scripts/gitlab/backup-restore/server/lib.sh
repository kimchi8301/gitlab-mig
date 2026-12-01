#!/usr/bin/env bash
# 공통 함수: 설정 로드, 로그(tee), 단계 기록, 승인, S3, 패키지 설치, GitLab 상태 확인
# server/*.sh 와 source/*.sh 가 `. <경로>/server/lib.sh; init_step <이름>` 으로 사용함
# 설정 파일: 호출한 스크립트 폴더의 env (ENV_FILE로 바꿀 수 있음)

LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CALLER_DIR="$(cd "$(dirname "$0")" && pwd)"
STEP_NAME=""
STEP_T0=0

# ---- 설정 로드 ----------------------------------------------------------
load_env() {
  local f="${ENV_FILE:-$CALLER_DIR/env}"
  if [ -f "$f" ]; then
    local perm; perm=$(stat -c '%a' "$f" 2>/dev/null || echo 600)
    [ "$perm" = 600 ] || [ "$perm" = 400 ] || echo "WARN: $f 권한이 $perm 임 → chmod 600 권장" >&2
    set -a; . "$f"; set +a
  fi
  : "${LOG_DIR:=/var/log/gitlab-migration}"
  : "${STATE_DIR:=/var/lib/gitlab-migration}"
  : "${WORK_DIR:=$STATE_DIR/work}"
  : "${AUTO_APPROVE:=0}"
  : "${FORCE:=0}"
  # 소스 백업 버전·에디션 (대상 1차 설치는 반드시 이것과 같아야 함)
  : "${GITLAB_SRC_VERSION:=17.1.2}"
  : "${GITLAB_SRC_EDITION:=ce}"
  # 전송 방식: s3(source/20-upload → S3 → 02가 내려받음) | rsync(대상 01r이 소스에서 SSH로 pull, server/rsync-lib.sh)
  : "${TRANSFER_MODE:=s3}"
  case "$TRANSFER_MODE" in s3|rsync) ;; *) die "TRANSFER_MODE 값 오류: $TRANSFER_MODE (s3|rsync)";; esac
  # S3
  : "${S3_BUCKET:=}"
  : "${S3_PREFIX:=gitlab-migration}"
  : "${AWS_REGION:=ap-northeast-2}"
  : "${S3_ENDPOINT_URL:=}"
  : "${S3_SSE=AES256}"   # 빈 값이면 SSE 미지정(로컬 MinIO)
  # 백업 산출물 디렉터리(소스: 업로드 대기 / 대상: 다운로드 위치)
  : "${BACKUP_DIR:=/var/opt/gitlab/backups}"
  : "${EXPORT_DIR:=/var/opt/gitlab/backups/migration}"
  : "${STAGE_DIR:=$BACKUP_DIR}"   # 대상: 묶음을 받아 두는 곳(<STAGE_DIR>/.mig-<BACKUP_ID>/). BACKUP_DIR과 같은 파일시스템이면 tar mv가 즉시 끝남
  : "${BACKUP_SKIP:=}"
  : "${SNAPSHOT_REFS:=1}"
  : "${MIN_FREE_RATIO:=2.5}"
  # 패키지
  : "${RPM_DIR:=}"
  : "${RESTORE_GITLAB_RB:=1}"
  : "${GITLAB_LOCAL_URL:=http://127.0.0.1}"
  : "${UPGRADE_PATH:=17.3.7 17.5.5 17.8.7 17.11.7 18.2.8 18.5.7 18.8.11 18.11.15 19.2.11 19.5.4}"
  : "${BBM_WAIT_TIMEOUT:=5400}"            # stop마다 BBM 대기 한도(초). 로컬 최장 1,910s(18.8.11) → 약 2.8배. 넘으면 중단(03 재실행 시 이어서 대기), README "BBM 대기 한도"
  : "${BBM_POLL_INTERVAL:=30}"
  : "${READY_TIMEOUT:=1800}"
  : "${PKG_TIMEOUT:=5400}"
  : "${TAR_RESTORE_WORKAROUND:=patch}"   # patch | none (EL9 tar 1.34-9 이상 복원 실패 대응, 02-restore 참고)
  : "${SSH_HOST_KEYS:=none}"             # none(기본) | etc-ssh | etc-gitlab (소스 SSH 호스트 키를 대상 sshd에 배치할지. git SSH 미사용이면 none)
  : "${RPM_PREFETCH_DIR:=}"              # 03이 다음 stop RPM을 미리 받는 폴더(비우면 안 함)
  S3_PREFIX="${S3_PREFIX%/}"; S3_PREFIX="${S3_PREFIX#/}"
  export LOG_DIR STATE_DIR WORK_DIR AUTO_APPROVE FORCE GITLAB_SRC_VERSION GITLAB_SRC_EDITION TRANSFER_MODE STAGE_DIR \
         S3_BUCKET S3_PREFIX AWS_REGION S3_ENDPOINT_URL S3_SSE BACKUP_DIR EXPORT_DIR RPM_DIR RESTORE_GITLAB_RB \
         GITLAB_LOCAL_URL UPGRADE_PATH BBM_WAIT_TIMEOUT BBM_POLL_INTERVAL READY_TIMEOUT PKG_TIMEOUT \
         TAR_RESTORE_WORKAROUND SSH_HOST_KEYS
}

require_vars() {
  local v miss=()
  for v in "$@"; do [ -n "${!v:-}" ] || miss+=("$v"); done
  [ ${#miss[@]} -eq 0 ] || die "필수 변수 없음: ${miss[*]} (env 파일 또는 환경변수로 지정)"
}
require_cmds() { local c; for c in "$@"; do command -v "$c" >/dev/null 2>&1 || die "명령 없음: $c"; done; }
require_root() { [ "$(id -u)" -eq 0 ] || die "root로 실행해야 함"; }

# ---- 로그 ---------------------------------------------------------------
ts() { date '+%Y-%m-%d %H:%M:%S'; }
log()  { echo "[$(ts)] [$STEP_NAME] $*"; }
warn() { echo "[$(ts)] [$STEP_NAME] WARN: $*"; }
die()  { echo "[$(ts)] [$STEP_NAME] ERROR: $*" >&2; exit 1; }

# 단계 시작: 로그 파일 생성 + tee, 종료 시 결과(OK/FAIL)와 소요 시간을 stages.log에 한 줄 기록
init_step() {
  STEP_NAME="$1"
  load_env
  mkdir -p "$LOG_DIR" "$STATE_DIR" "$WORK_DIR"
  chmod 700 "$STATE_DIR" "$WORK_DIR" 2>/dev/null || true
  LOG_FILE="$LOG_DIR/$(date '+%Y%m%d-%H%M%S')-$STEP_NAME.log"
  exec > >(tee -a "$LOG_FILE") 2>&1
  STEP_T0=$(date +%s)
  echo "[$(ts)] [$STEP_NAME] === START (log: $LOG_FILE) ==="
  trap '_on_err $LINENO "$BASH_COMMAND"' ERR
  trap '_on_exit $?' EXIT
}

_on_err() { echo "[$(ts)] [$STEP_NAME] ERROR: line $1: $2" >&2; }

_on_exit() {
  local rc=$1 f
  if [ -f "$WORK_DIR/.cleanup.$$" ]; then
    while IFS= read -r f; do [ -n "$f" ] && rm -rf -- "$f"; done < "$WORK_DIR/.cleanup.$$"
    rm -f -- "$WORK_DIR/.cleanup.$$"
  fi
  local dur=$(( $(date +%s) - STEP_T0 )) res=OK
  [ "$rc" -eq 0 ] || res=FAIL
  echo "[$(ts)] [$STEP_NAME] === END result=$res rc=$rc duration=${dur}s ==="
  echo "$(ts) $STEP_NAME $res ${dur}s" >> "$LOG_DIR/stages.log"
  sleep 0.2   # tee가 마지막 줄을 쓸 시간
}

# 비밀값이 든 임시 파일(권한 600). 종료 시 삭제
mktemp_secret() { local f; f=$(mktemp "$WORK_DIR/.sec.XXXXXX"); chmod 600 "$f"; echo "$f" >> "$WORK_DIR/.cleanup.$$"; echo "$f"; }
mktemp_dir() { local d; d=$(mktemp -d "$WORK_DIR/tmp.XXXXXX"); echo "$d" >> "$WORK_DIR/.cleanup.$$"; echo "$d"; }

# ---- 단계 기록(재실행 시 건너뛰기). FORCE=1이면 무시 ----------------------
mark_done() { echo "$(ts)" > "$STATE_DIR/$1.done"; }
is_done()   { [ "$FORCE" != 1 ] && [ -f "$STATE_DIR/$1.done" ]; }

# ---- 승인 ---------------------------------------------------------------
confirm() {
  local msg="$1" ans=""
  if [ "$AUTO_APPROVE" = 1 ]; then
    log "AUTO_APPROVED: $msg"
    echo "$(ts) $STEP_NAME AUTO_APPROVED: $msg" >> "$LOG_DIR/approvals.log"
    return 0
  fi
  [ -r /dev/tty ] || die "승인 필요하나 /dev/tty 없음: $msg (무인 실행이면 AUTO_APPROVE=1)"
  printf '\n[%s] [%s] 승인 필요: %s\n계속하려면 y 입력: ' "$(ts)" "$STEP_NAME" "$msg" > /dev/tty
  read -r ans < /dev/tty || true
  if [ "$ans" = y ] || [ "$ans" = Y ]; then
    log "APPROVED: $msg"; echo "$(ts) $STEP_NAME APPROVED: $msg" >> "$LOG_DIR/approvals.log"
  else
    log "REJECTED: $msg"; echo "$(ts) $STEP_NAME REJECTED: $msg" >> "$LOG_DIR/approvals.log"; exit 2
  fi
}

# ---- 버전 비교 ----------------------------------------------------------
# ver_ge A B : A >= B 이면 참
ver_ge() { [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -1)" = "$2" ]; }
major_minor() { echo "$1" | cut -d. -f1,2; }

# ---- S3 (S3_ENDPOINT_URL이 비면 실제 AWS. 자격증명은 IAM 역할 또는 AWS_* 환경변수) ----
# 시간 제한: S3_TIMEOUT(초, 기본 600). 큰 파일은 호출 시 S3_TIMEOUT=86400 s3 cp ... 처럼 지정
s3() {
  local a=(--region "$AWS_REGION")
  [ -n "$S3_ENDPOINT_URL" ] && a+=(--endpoint-url "$S3_ENDPOINT_URL")
  # 재시도: standard 모드 최대 10회(일시 오류·스로틀). 대용량 파일은 aws cli가 멀티파트로 올리고
  # 파트 수가 1만을 넘지 않게 파트 크기를 자동으로 키움(90G도 단일 명령으로 가능)
  AWS_RETRY_MODE="${AWS_RETRY_MODE:-standard}" AWS_MAX_ATTEMPTS="${AWS_MAX_ATTEMPTS:-10}" \
    timeout "${S3_TIMEOUT:-600}" aws "${a[@]}" s3 "$@"
}
s3_uri() { echo "s3://$S3_BUCKET/${S3_PREFIX:+$S3_PREFIX/}$1"; }
# 대상에서 묶음을 받아 두는 곳(s3·rsync 공통). gitlab-secrets.json이 있으므로 디렉터리 700, 파일 600
stage_path() { echo "${STAGE_DIR%/}/.mig-$1"; }

# AWS CLI v2 설치 (공식 배포처 awscli.amazonaws.com). 이미 있으면 건너뜀
install_awscli() {
  command -v aws >/dev/null 2>&1 && { log "aws cli 있음: $(aws --version 2>&1)"; return 0; }
  command -v unzip >/dev/null 2>&1 || timeout 600 dnf -y install unzip
  local d; d=$(mktemp_dir)
  log "AWS CLI v2 설치 (awscli.amazonaws.com)"
  timeout 600 curl -fsSL -o "$d/awscliv2.zip" "https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m).zip"
  ( cd "$d" && unzip -q awscliv2.zip && timeout 300 ./aws/install --update )
  log "aws cli 설치됨: $(aws --version 2>&1)"
}

# ---- GitLab 패키지 ------------------------------------------------------
# 설치된 GitLab 패키지: "<edition> <version>" 출력, 없으면 빈 문자열
installed_gitlab() {
  local ed v
  for ed in ee ce; do
    v=$(rpm -q --qf '%{VERSION}' "gitlab-$ed" 2>/dev/null) && { echo "$ed $v"; return 0; }
  done
  echo ""
}
installed_version() { local x; x=$(installed_gitlab); echo "${x#* }"; }
installed_edition() { local x; x=$(installed_gitlab); echo "${x%% *}"; }

GITLAB_GPG_KEYS=(https://packages.gitlab.com/gpgkey/gpg.key
                 https://packages.gitlab.com/gpgkey/gitlab/3D645A26AB9FBD22.pub.gpg
                 https://packages.gitlab.com/gpgkey/gitlab/CB947AD886C8E8FD.pub.gpg)

# 공식 저장소 등록 (docs: packages.gitlab.com/install/repositories/gitlab/gitlab-<ed>/script.rpm.sh)
setup_repo() { # $1=ce|ee
  local ed=$1
  [ -f "/etc/yum.repos.d/gitlab_gitlab-$ed.repo" ] && return 0
  local s; s=$(mktemp_secret)
  timeout 120 curl -fsSL -o "$s" "https://packages.gitlab.com/install/repositories/gitlab/gitlab-$ed/script.rpm.sh"
  timeout 900 bash "$s"
}

rpm_file() { echo "gitlab-$1-$2-$1.0.el9.$(uname -m).rpm"; }   # $1=ce|ee $2=버전
rpm_url()  { echo "https://packages.gitlab.com/gitlab/gitlab-$1/el/9/$(uname -m)/Packages/g/$(rpm_file "$1" "$2")"; }
# 미리 받아 둔 RPM 위치(RPM_DIR → RPM_PREFETCH_DIR 순). 없으면 빈 값
rpm_local() {
  local d f; f=$(rpm_file "$1" "$2")
  for d in "${RPM_DIR:-}" "${RPM_PREFETCH_DIR:-}"; do [ -n "$d" ] && [ -f "$d/$f" ] && { echo "$d/$f"; return 0; }; done
  echo ""
}

# 줄마다 epoch 초를 앞에 붙임(설치 출력에서 구간별 소요를 계산하려고)
ts_lines() { local l; while IFS= read -r l; do printf '%(%s)T %s\n' -1 "$l"; done; }

# GitLab 패키지 설치/업그레이드. 미리 받은 RPM이 있으면 서명 확인 후 설치, 없으면 공식 저장소에서 설치
# $1=ce|ee $2=버전 [$3=설치 출력 파일(줄마다 시각). 없으면 화면으로]
pkg_install() {
  local ed=$1 ver=$2 out=${3:-} f k
  f=$(rpm_local "$ed" "$ver")
  local target
  if [ -n "$f" ]; then
    for k in "${GITLAB_GPG_KEYS[@]}"; do timeout 120 rpm --import "$k"; done
    rpm -K "$f" | tee -a "$LOG_FILE" | grep -qiE 'digests signatures OK|pgp.*OK' || die "RPM 서명 확인 실패: $f"
    log "설치(로컬 RPM, 서명 OK): $f"; target=$f
  else
    setup_repo "$ed"
    log "설치(공식 저장소, 내려받기 포함): gitlab-$ed-$ver-$ed.0.el9"; target="gitlab-$ed-$ver-$ed.0.el9"
  fi
  if [ -n "$out" ]; then
    if ! timeout "$PKG_TIMEOUT" dnf -y --disableexcludes=main install "$target" 2>&1 | ts_lines > "$out"; then
      # 네트워크 공유·바인드 마운트에서 큰 RPM을 읽다 끊기면 "Error unpacking rpm package"(cpio read failed)가 남
      # → 로컬 디스크(RPM_PREFETCH_DIR)로 복사해 sha256·서명 확인 후 1회 재시도(실패 시 기존 버전은 그대로 남음)
      if [ -n "$f" ] && [ -n "${RPM_PREFETCH_DIR:-}" ] && [ "$(dirname "$f")" != "$RPM_PREFETCH_DIR" ] \
         && grep -q 'Error unpacking rpm package' "$out"; then
        warn "RPM 풀기 실패($f) → $RPM_PREFETCH_DIR 로 복사해 재시도"
        mkdir -p "$RPM_PREFETCH_DIR"; chmod 700 "$RPM_PREFETCH_DIR"
        timeout 1800 cp "$f" "$RPM_PREFETCH_DIR/"; target="$RPM_PREFETCH_DIR/$(basename "$f")"
        cmp -s "$f" "$target" && rpm -K "$target" | grep -qiE 'digests signatures OK|pgp.*OK' || die "복사본 확인 실패: $target"
        mv "$out" "$out.try1"
        timeout "$PKG_TIMEOUT" dnf -y --disableexcludes=main install "$target" 2>&1 | ts_lines > "$out" \
          || { tail -40 "$out" | cut -d' ' -f2-; die "패키지 설치 재시도 실패: gitlab-$ed $ver (전체: $out)"; }
        rm -f "$target"
      else
        tail -40 "$out" | cut -d' ' -f2-; die "패키지 설치 실패: gitlab-$ed $ver (전체: $out)"
      fi
    fi
  else
    timeout "$PKG_TIMEOUT" dnf -y --disableexcludes=main install "$target"
  fi
}

# ---- GitLab 상태 --------------------------------------------------------
# readiness 200 + 로그인 화면 200까지 대기
wait_ready() {
  local t0 code; t0=$(date +%s)
  log "GitLab 응답 대기 ($GITLAB_LOCAL_URL, 최대 ${READY_TIMEOUT}s)"
  while :; do
    code=$(curl -ks -o /dev/null -w '%{http_code}' --max-time 10 "$GITLAB_LOCAL_URL/users/sign_in" || true)
    if [ "$code" = 200 ] && [ "$(curl -ks -o /dev/null -w '%{http_code}' --max-time 10 "$GITLAB_LOCAL_URL/-/readiness" || true)" = 200 ]; then
      log "GitLab 응답 OK ($(( $(date +%s) - t0 ))s)"; return 0
    fi
    [ $(( $(date +%s) - t0 )) -lt "$READY_TIMEOUT" ] || die "GitLab 응답 없음(sign_in HTTP $code)"
    sleep 10
  done
}

psql_q() { timeout 300 gitlab-psql -d gitlabhq_production -At -F $'\t' -c "$1"; }

# 비교용 수치(소스 백업 직전·대상 공통, 읽기 전용)
#  - 항목마다 따로 실행 → 업그레이드 중 스키마가 바뀌어 한 항목이 실패해도 나머지는 기록(실패 값 ERR)
#  - 형식: 이름|SQL[|대체 SQL]  (대체 SQL은 첫 SQL이 실패할 때 실행. 예: 18.x에서 ci_pipelines → p_ci_pipelines 파티션 테이블)
COUNT_ITEMS="projects|SELECT count(*) FROM projects
groups|SELECT count(*) FROM namespaces WHERE type = 'Group'
users_human|SELECT count(*) FROM users WHERE user_type = 0
users_total|SELECT count(*) FROM users
users_ldap|SELECT count(DISTINCT user_id) FROM identities WHERE provider LIKE 'ldap%'
issues|SELECT count(*) FROM issues
merge_requests|SELECT count(*) FROM merge_requests
notes|SELECT count(*) FROM notes
labels|SELECT count(*) FROM labels
snippets|SELECT count(*) FROM snippets
protected_branches|SELECT count(*) FROM protected_branches
project_hooks|SELECT count(*) FROM web_hooks WHERE type = 'ProjectHook'
deploy_keys|SELECT count(*) FROM keys WHERE type = 'DeployKey'
user_ssh_keys|SELECT count(*) FROM keys WHERE type IS NULL OR type = 'Key'
lfs_objects|SELECT count(*) FROM lfs_objects
lfs_objects_bytes|SELECT coalesce(sum(size), 0) FROM lfs_objects
ci_pipelines|SELECT count(*) FROM ci_pipelines|SELECT count(*) FROM p_ci_pipelines
ci_variables|SELECT count(*) FROM ci_variables
ci_group_variables|SELECT count(*) FROM ci_group_variables"

# 수치 수집. 출력: 이름<TAB>값
collect_counts() {
  local name sql v
  local alt
  while IFS="|" read -r name sql alt; do
    [ -n "$name" ] || continue
    v=$(psql_q "$sql" 2>/dev/null) || { [ -n "$alt" ] && v=$(psql_q "$alt" 2>/dev/null); } || v=ERR
    printf '%s\t%s\n' "$name" "${v:-ERR}"
  done <<< "$COUNT_ITEMS"
}

# Gitaly 저장소 경로(렌더된 config.toml 기준, 읽기 전용). git_data_dirs·gitaly['configuration'] 어느 쪽이든 실제 값
gitaly_storage_paths() {
  awk -F"[\"']" '/^\[\[storage\]\]/{s=1} s && /^[[:space:]]*path[[:space:]]*=/{print $2; s=0}' /var/opt/gitlab/gitaly/config.toml 2>/dev/null
}

# 템플릿 렌더링: @VAR@ → 변수 값. 줄 앞 @IF_VAR@ 는 VAR가 비면 그 줄을 뺌
render_tmpl() { # $1=템플릿 파일
  local line v k
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    if [[ "$line" =~ ^@IF_([A-Z0-9_]+)@(.*)$ ]]; then
      k=${BASH_REMATCH[1]}; [ -n "${!k:-}" ] || continue; line=${BASH_REMATCH[2]}
    fi
    while [[ "$line" =~ @([A-Z][A-Z0-9_]*)@ ]]; do
      k=${BASH_REMATCH[1]}; v=${!k:-}; line=${line//@$k@/$v}
    done
    printf '%s\n' "$line"
  done < "$1"
}

# 대상 gitlab.rb 생성: [소스 gitlab.rb(있으면) - 덮어쓸 항목] + gitlab.rb.tmpl 렌더 결과
#  - 소스에서 빼는 것: external_url, git_data_dirs 블록(템플릿이 REPO_DATA_DIR로 다시 씀), letsencrypt, nginx listen/ssl
#  - 나머지(LDAP, 이메일, puma·sidekiq 등)는 소스 값 그대로 유지
build_gitlab_rb() { # $1=소스 gitlab.rb(없으면 빈 값) $2=출력 파일
  local src=$1 out=$2
  : "${REPO_DATA_DIR:=}" "${NGINX_LISTEN_PORT:=}" "${NGINX_LISTEN_HTTPS:=}" "${NGINX_SSL_CERT:=}" "${NGINX_SSL_KEY:=}"
  : "${GITLAB_TIME_ZONE:=}" "${LDAP_HOST:=}" "${TRUSTED_PROXIES:=}" "${MONITORING_WHITELIST:=}"
  export REPO_DATA_DIR NGINX_LISTEN_PORT NGINX_LISTEN_HTTPS NGINX_SSL_CERT NGINX_SSL_KEY GITLAB_TIME_ZONE LDAP_HOST TRUSTED_PROXIES MONITORING_WHITELIST
  {
    if [ -n "$src" ]; then
      awk '
        /^[[:space:]]*git_data_dirs[[:space:]]*\(/ {skip=1}
        skip { print "# [gitlab-migration 제외] " $0; if ($0 ~ /^[[:space:]]*\}[[:space:]]*\)/) skip=0; next }
        /^[[:space:]]*(external_url|letsencrypt\[|nginx\[.(listen_port|listen_https|ssl_certificate|ssl_certificate_key|redirect_http_to_https).\])/ { print "# [gitlab-migration 제외] " $0; next }
        { print }' "$src"
    fi
    echo
    render_tmpl "$LIB_DIR/gitlab.rb.tmpl"
  } > "$out"
}

# 활성 설정 키 이름만(값 제외) 출력. 로그에 비밀값이 남지 않게 함
rb_keys() { grep -vE '^\s*(#|$)' "$1" | grep -E '^[a-z_]+(\[|\s|\()' | sed -E 's/\s*(=|\().*//' | sort -u; }

# 프로젝트별 기본 브랜치 HEAD(rails runner, 읽기 전용). 출력: full_path<TAB>default_branch<TAB>sha
REFS_RUBY='Project.order(:id).find_each { |p| r = p.repository; sha = (r.exists? && !r.empty?) ? r.commit&.id : "-"; puts [p.full_path, p.default_branch || "-", sha || "-"].join("\t") }'

# ---- 업그레이드 끝난 GitLab 패키지 고정 (03 끝) ----
# OS 패치(dnf update·SSM Patch Manager·골든 AMI 갱신)가 gitlab-ee를 최신으로 올리면 필수 stop(19.8, 19.11 …)을 건너뜀
# → /etc/dnf/dnf.conf [main] excludepkgs 에 gitlab-ce·gitlab-ee 추가. 이 스크립트(pkg_install)는 --disableexcludes=main 으로 설치
#   다음 정기 업그레이드도 `dnf --disableexcludes=main install gitlab-ee-<버전>` 으로 함(README)
lock_gitlab_pkg() {
  local c=/etc/dnf/dnf.conf
  if grep -qE '^\s*excludepkgs\s*=.*gitlab-ee' "$c"; then log "패키지 고정 이미 있음($c)"
  elif grep -qE '^\s*(excludepkgs|exclude)\s*=' "$c"; then
    sed -i -E '0,/^\s*(excludepkgs|exclude)\s*=/s/^(\s*(excludepkgs|exclude)\s*=.*)$/\1,gitlab-ce,gitlab-ee/' "$c"
    log "패키지 고정: $c 기존 exclude 줄에 gitlab-ce,gitlab-ee 추가"
  else
    sed -i '/^\[main\]/a # gitlab-migration: GitLab 패키지 고정(업그레이드는 dnf --disableexcludes=main install gitlab-ee-<버전>)\nexcludepkgs=gitlab-ce,gitlab-ee' "$c"
    log "패키지 고정: $c [main] excludepkgs=gitlab-ce,gitlab-ee"
  fi
  # EE로 바뀐 뒤에는 CE 저장소가 필요 없음
  [ "$(installed_edition)" = ee ] && [ -f /etc/yum.repos.d/gitlab_gitlab-ce.repo ] && rm -f /etc/yum.repos.d/gitlab_gitlab-ce.repo && log "gitlab-ce 저장소 파일 삭제"
  return 0
}

# ---- 소스 쓰기 중지 (source/10-backup.sh WRITE_FREEZE=1, source/11-unfreeze.sh) ----
# 공식 migrate_to_new_server 순서: Cron 끄기 → (puma 중지로 새 쓰기 차단) → Sidekiq 큐 0 대기 → sidekiq 중지 → 백업
#  - CE 17.1.2에는 maintenance mode가 없음(EE 기능) → puma 중지로 웹·API·git HTTP·git SSH(gitlab-shell → 내부 API) 모두 차단
#  - 이번에 끈 cron 이름만 $STATE_DIR/freeze-cron-disabled.txt 에 남기고 되돌릴 때 그것만 다시 켬(원래 꺼져 있던 것은 그대로)
SIDEKIQ_DRAIN_RUBY='require "sidekiq/api"; lim = ENV.fetch("FREEZE_DRAIN_TIMEOUT", "1800").to_i; t0 = Time.now
ws = defined?(Sidekiq::WorkSet) ? Sidekiq::WorkSet : Sidekiq::Workers
loop do
  q = Sidekiq::Queue.all.sum(&:size); b = ws.new.size
  puts "enqueued=#{q} busy=#{b} scheduled=#{Sidekiq::ScheduledSet.new.size} retry=#{Sidekiq::RetrySet.new.size} (#{(Time.now - t0).to_i}s)"; $stdout.flush
  exit 0 if q.zero? && b.zero?
  exit 3 if Time.now - t0 > lim
  sleep 10
end'
src_freeze() {
  local f="$STATE_DIR/freeze-cron-disabled.txt" t0; t0=$(date +%s)
  if [ -f "$f" ]; then log "cron 이미 꺼 둠(이전 실행): $(wc -l < "$f")개"
  else
    timeout 900 gitlab-rails runner 'Sidekiq::Cron::Job.all.select(&:enabled?).each { |j| j.disable!; puts j.name }' > "$f.tmp"
    mv "$f.tmp" "$f"; chmod 600 "$f"
    log "Sidekiq cron $(wc -l < "$f")개 끔(되돌릴 목록: $f)"
  fi
  : > "$STATE_DIR/frozen"
  gitlab-ctl stop puma >/dev/null
  { gitlab-ctl status puma || true; } | grep -q '^down:' || die "puma 중지 안 됨"
  log "puma 중지 → 웹·API·git HTTP/SSH 쓰기 차단"
  log "Sidekiq 큐 비움 대기(최대 ${FREEZE_DRAIN_TIMEOUT:-1800}s)"
  FREEZE_DRAIN_TIMEOUT="${FREEZE_DRAIN_TIMEOUT:-1800}" timeout $(( ${FREEZE_DRAIN_TIMEOUT:-1800} + 600 )) \
    gitlab-rails runner "$SIDEKIQ_DRAIN_RUBY" | sed 's/^/    /' || die "Sidekiq 큐가 FREEZE_DRAIN_TIMEOUT 안에 비지 않음"
  gitlab-ctl stop sidekiq >/dev/null
  { gitlab-ctl status sidekiq || true; } | grep -q '^down:' || die "sidekiq 중지 안 됨"
  log "쓰기 중지 완료($(( $(date +%s) - t0 ))s): cron 끔, puma·sidekiq 중지"
}
src_unfreeze() {
  local f="$STATE_DIR/freeze-cron-disabled.txt"
  gitlab-ctl start puma >/dev/null; gitlab-ctl start sidekiq >/dev/null
  if [ -f "$f" ]; then
    CRON_NAMES="$(cat "$f")" timeout 900 gitlab-rails runner \
      'n = 0; ENV["CRON_NAMES"].to_s.split("\n").each { |x| j = Sidekiq::Cron::Job.find(x.strip); next unless j; j.enable!; n += 1 }; puts n' \
      | sed 's/^/    cron 다시 켬: /'
    rm -f "$f"
  fi
  rm -f "$STATE_DIR/frozen"
  log "쓰기 중지 해제: puma·sidekiq 기동, 끈 cron 다시 켬"
}
