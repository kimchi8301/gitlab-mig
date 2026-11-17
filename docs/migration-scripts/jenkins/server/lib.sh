#!/usr/bin/env bash
# 공통 함수: env 로드, 로그(tee), 단계 기록, 승인, 상태 표시, Jenkins API, 홈 동기화·백업·로그 검토
# 각 단계 스크립트가 source 해서 씀. 직접 실행하지 않음.
set -Eeuo pipefail

SERVER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ---------- env ----------
load_env() {
  local f="${ENV_FILE:-$SERVER_DIR/env}"
  if [ ! -f "$f" ]; then
    echo "env 파일 없음: $f (env.sample을 복사해 채울 것)" >&2; exit 2
  fi
  # shellcheck disable=SC1090
  set -a; . "$f"; set +a
  : "${ENV_NAME:?ENV_NAME 필요 (dev|stg|prod)}"
  case "$ENV_NAME" in dev|stg|prod|local) ;; *) echo "ENV_NAME 값 오류: $ENV_NAME" >&2; exit 2;; esac
  JENKINS_VERSION="${JENKINS_VERSION:-2.580.2}"
  JENKINS_HOME="${JENKINS_HOME:-/var/lib/jenkins}"
  JENKINS_PORT="${JENKINS_PORT:-8080}"
  JENKINS_PREFIX="${JENKINS_PREFIX:-}"
  JENKINS_WAR="${JENKINS_WAR:-/usr/share/java/jenkins.war}"
  JAVA_BIN="${JAVA_BIN:-/usr/lib/jvm/jre-21/bin/java}"
  LOG_DIR="${LOG_DIR:-/var/log/jenkins-migration}"
  WORK_DIR="${WORK_DIR:-/data/jenkins-migration}"
  REF_DIR="${REF_DIR:-$WORK_DIR/ref}"
  PLUGINS_NEW_DIR="${PLUGINS_NEW_DIR:-$WORK_DIR/plugins-new}"
  BACKUP_DIR="${BACKUP_DIR:-$WORK_DIR/backup}"
  STATE_DIR="${STATE_DIR:-$WORK_DIR/state}"
  TARGET_URL="${TARGET_URL:-http://127.0.0.1:${JENKINS_PORT}${JENKINS_PREFIX}}"
  AUTO_APPROVE="${AUTO_APPROVE:-0}"
  FORCE="${FORCE:-0}"
}

# 필수 변수: 비어 있거나 env.sample 자리표시자(<...>)가 남아 있으면 중단
require_vars() {
  local v
  for v in "$@"; do
    [ -n "${!v:-}" ] || die "필수 변수 비어 있음: $v"
    case "${!v}" in *'<'*'>'*) die "자리표시자 그대로임: $v=${!v}";; esac
  done
}

need_root() { [ "$(id -u)" -eq 0 ] || { echo "root(sudo)로 실행할 것" >&2; exit 2; }; }

# ---------- 로그·단계 ----------
ts() { date '+%Y-%m-%dT%H:%M:%S%z'; }
log() { echo "[$(ts)] [$ENV_NAME] $*"; }
warn() { echo "[$(ts)] [$ENV_NAME] WARN $*"; }
die() {
  echo "[$(ts)] [$ENV_NAME] ERROR $*"
  # 단계 안이면 stages.log에 FAIL 기록 (하위 셸이면 부모가 기록)
  if [ -n "${STAGE_T0:-}" ] && [ "$BASHPID" = "$$" ]; then trap - ERR; _stage_record FAIL; fi
  exit 1
}

stage_begin() {
  STAGE="$1"
  install -d -m 750 "$LOG_DIR" "$STATE_DIR"
  LOG_FILE="$LOG_DIR/$(date +%Y%m%d-%H%M%S)-${ENV_NAME}-${STAGE}.log"
  exec > >(tee -a "$LOG_FILE") 2>&1
  STAGE_T0=$(date +%s)
  trap 'stage_fail $LINENO "$BASH_COMMAND"' ERR
  log "STAGE $STAGE START (log=$LOG_FILE)"
}

_stage_record() {
  local res="$1" dur=$(( $(date +%s) - STAGE_T0 ))
  log "STAGE $STAGE END result=$res duration=${dur}s"
  echo "$(ts) env=$ENV_NAME stage=$STAGE result=$res duration=${dur}s log=$LOG_FILE" >> "$LOG_DIR/stages.log"
}

stage_fail() {
  trap - ERR
  # 명령 치환 등 하위 셸에서 난 오류는 부모 셸이 다시 받아 기록함 → 여기서는 기록하지 않음
  [ "$BASHPID" = "$$" ] || exit 1
  log "FAIL at line $1: $2"
  _stage_record FAIL
  exit 1
}

stage_end() {
  trap - ERR
  _stage_record "${1:-OK}"
}

# 같은 단계를 다시 돌릴 때 건너뛰기 위한 표시
mark_done() { date '+%F %T' > "$STATE_DIR/$1.done"; }
is_done() { [ -f "$STATE_DIR/$1.done" ] && [ "$FORCE" != 1 ]; }

# ---------- 승인 ----------
confirm() {
  local msg="$1" ans
  if [ "$AUTO_APPROVE" = 1 ]; then
    log "APPROVAL AUTO_APPROVED: $msg"; return 0
  fi
  [ -r /dev/tty ] || die "승인 입력용 터미널(/dev/tty) 없음. 대화형으로 실행하거나 AUTO_APPROVE=1"
  printf '\n[승인 필요] %s\n계속하려면 y 입력: ' "$msg" > /dev/tty
  read -r ans < /dev/tty || ans=""
  if [ "$ans" = y ] || [ "$ans" = Y ]; then
    log "APPROVAL APPROVED by $(id -un) (SUDO_USER=${SUDO_USER:-}) : $msg"
  else
    log "APPROVAL REJECTED: $msg"; _stage_record REJECTED; trap - ERR; exit 3
  fi
}

# ---------- 소스(온프레미스) 접근: 읽기 전용 ----------
# SRC_RUN_AS가 있으면 원격에서 sudo -n -u <계정>으로 읽음(홈 파일이 실행 계정 전용 권한이라서)
# 주의: 입력이 필요 없는 호출은 < /dev/null 을 붙일 것. ssh가 표준입력(승인 입력)을 먹어 버림
src_ssh() {
  local -a opts; read -r -a opts <<< "${SRC_SSH_OPTS:-}"
  ssh -o BatchMode=yes -o ConnectTimeout=15 "${opts[@]}" "$SRC_SSH_TARGET" "$@"
}
src_run_prefix() { [ -n "${SRC_RUN_AS:-}" ] && printf 'sudo -n -u %s ' "$SRC_RUN_AS" || true; }
src_rsync() {
  rsync -e "ssh -o BatchMode=yes -o ConnectTimeout=15 ${SRC_SSH_OPTS:-}" \
        --rsync-path="$(src_run_prefix)rsync" "$@"
}

# ---------- 홈 동기화 (5.2) ----------
# 루트 기준(/로 시작)으로 제외해 같은 이름의 job(예: jobs/plugins)이 빠지지 않게 함
HOME_EXCLUDES=(
  --exclude '/plugins/' --exclude '/nodes/' --exclude '/workspace/'
  --exclude '/war/' --exclude '/cache/' --exclude '/tools/' --exclude '/logs/'
  --exclude '/updates/' --exclude '/queue.xml' --exclude '/queue.xml.bak'
  --exclude '/jobs/**/workspace*/' --exclude '/.cache/' --exclude '/.java/'
  --exclude '/init.groovy.d/00-migration-quiet-down.groovy'
)

sync_home() {
  local rc=0
  log "rsync 홈: $SRC_SSH_TARGET:$SRC_JENKINS_HOME/ -> $JENKINS_HOME/"
  src_rsync -a --delete --numeric-ids --stats "${HOME_EXCLUDES[@]}" \
    "$SRC_SSH_TARGET:$SRC_JENKINS_HOME/" "$JENKINS_HOME/" || rc=$?
  [ "$rc" -eq 0 ] || die "홈 rsync 종료 코드 $rc (23이면 읽기 권한 부족 → SRC_RUN_AS 확인)"
  install -d -m 700 "$REF_DIR/plugins" "$REF_DIR/nodes"
  rc=0
  src_rsync -a --delete --include '*.jpi' --include '*.hpi' --include '*.disabled' --include '*.pinned' \
    --exclude '*' "$SRC_SSH_TARGET:$SRC_JENKINS_HOME/plugins/" "$REF_DIR/plugins/" || rc=$?
  [ "$rc" -eq 0 ] || die "참고용 plugins rsync 종료 코드 $rc"
  rc=0
  src_rsync -a --delete "$SRC_SSH_TARGET:$SRC_JENKINS_HOME/nodes/" "$REF_DIR/nodes/" || rc=$?
  [ "$rc" -eq 0 ] || warn "참고용 nodes/ rsync rc=$rc (소스에 nodes/가 없으면 정상)"
  chown -R jenkins:jenkins "$JENKINS_HOME"
  chmod 700 "$JENKINS_HOME/secrets" 2>/dev/null || true
  log "홈 rsync 완료: $(du -sh "$JENKINS_HOME" | cut -f1), 참고용 플러그인 $(find "$REF_DIR/plugins" -maxdepth 1 \( -name '*.jpi' -o -name '*.hpi' \) | wc -l)개, 노드 $(find "$REF_DIR/nodes" -mindepth 1 -maxdepth 1 -type d | wc -l)개"
}

# 홈 EBS가 마운트되어 있는지 (REQUIRE_HOME_MOUNT=1일 때만 강제)
check_home_mount() {
  if [ "${REQUIRE_HOME_MOUNT:-1}" = 1 ]; then
    findmnt -n "$JENKINS_HOME" >/dev/null || die "$JENKINS_HOME 이 별도 볼륨으로 마운트되지 않음 (findmnt). 로컬 시험이면 REQUIRE_HOME_MOUNT=0"
    log "홈 마운트 확인: $(findmnt -n -o SOURCE,FSTYPE "$JENKINS_HOME" | tr -s ' ')"
  fi
}

jenkins_active() { systemctl is-active --quiet jenkins; }

stop_jenkins() {
  if jenkins_active; then
    log "jenkins 정지"
    timeout 300 systemctl stop jenkins
  fi
}

# ---------- 백업 (7.3) ----------
# SNAPSHOT_CMD가 있으면 그것을 실행(예: aws ec2 create-snapshot), 없으면 홈 tar 백업
backup_home() {
  local tag="$1"
  jenkins_active && die "백업 전 Jenkins가 정지되어 있어야 함"
  if [ -n "${SNAPSHOT_CMD:-}" ]; then
    log "스냅샷 실행 ($tag): $SNAPSHOT_CMD"
    SNAP_TAG="$ENV_NAME-$tag-$(date +%Y%m%d-%H%M%S)" bash -c "$SNAPSHOT_CMD"
    LAST_BACKUP="snapshot:$tag"
  else
    install -d -m 700 "$BACKUP_DIR"
    LAST_BACKUP="$BACKUP_DIR/jenkins-home-${ENV_NAME}-${tag}-$(date +%Y%m%d-%H%M%S).tar.gz"
    log "홈 tar 백업 ($tag) -> $LAST_BACKUP"
    # secrets/가 들어 있으므로 root만 읽게 만듦
    ( umask 077; tar -C "$(dirname "$JENKINS_HOME")" -czf "$LAST_BACKUP" "$(basename "$JENKINS_HOME")" )
    tar -tzf "$LAST_BACKUP" > /dev/null
    log "백업 확인: $(du -h "$LAST_BACKUP" | cut -f1)"
  fi
  echo "$(ts) $tag $LAST_BACKUP" >> "$STATE_DIR/backups.txt"
}

# ---------- Jenkins API (대상) ----------
have_api() { [ -n "${TARGET_API_USER:-}" ] && [ -n "${TARGET_API_TOKEN:-}" ]; }

# Groovy를 /scriptText로 실행. API 토큰 인증이라 crumb 불필요
jgroovy() {
  local url="${2:-$TARGET_URL}" user="${3:-${TARGET_API_USER:-}}" tok="${4:-${TARGET_API_TOKEN:-}}"
  curl -fsS -m 300 -u "$user:$tok" --data-urlencode "script=$1" "$url/scriptText"
}

wait_jenkins_up() {
  local i code
  for i in $(seq 1 "${1:-120}"); do
    code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$TARGET_URL/login" || true)
    case "$code" in 200|403) log "Jenkins 응답 확인 (HTTP $code, ${i}회 대기)"; return 0;; esac
    sleep 5
  done
  die "Jenkins가 응답하지 않음 ($TARGET_URL/login)"
}

# ---------- 기동 로그 검토 (7.4) ----------
# 결과: REVIEW_ISSUES (문제 건수), 보고 파일 REVIEW_FILE
review_start() {
  local since="$1" tag="$2" j
  j="$LOG_DIR/$(date +%Y%m%d-%H%M%S)-${ENV_NAME}-${tag}-journal.log"
  REVIEW_FILE="$LOG_DIR/$(date +%Y%m%d-%H%M%S)-${ENV_NAME}-${tag}-review.txt"
  REVIEW_ISSUES=0
  journalctl -u jenkins --since "$since" -o cat --no-pager > "$j" || true
  {
    echo "# 기동 로그 검토 ($tag) journal=$j"
    echo "## 플러그인 로드 실패"
    grep -E 'Failed Loading plugin|Failed to load' "$j" || echo "(없음)"
    echo "## SEVERE"
    grep -E 'SEVERE' "$j" || echo "(없음)"
    echo "## WARNING 상위 30줄"
    grep -E 'WARNING' "$j" | head -30 || true
    echo "## quiet-down 스크립트 실행 흔적"
    grep -E '00-migration-quiet-down' "$j" || echo "(없음)"
  } > "$REVIEW_FILE"
  local nfail nsev
  nfail=$(grep -cE 'Failed Loading plugin|Failed to load' "$j" || true)
  nsev=$(grep -cE 'SEVERE' "$j" || true)
  log "기동 로그: 플러그인 로드 실패 ${nfail}건, SEVERE ${nsev}건, WARNING $(grep -c WARNING "$j" || true)건"
  REVIEW_ISSUES=$((nfail))
  if have_api; then
    local out
    out=$(jgroovy '
def j = jenkins.model.Jenkins.get()
def odm = j.getExtensionList(hudson.diagnosis.OldDataMonitor).get(0)
println "FAILED_PLUGINS=" + j.pluginManager.failedPlugins.size()
j.pluginManager.failedPlugins.each { println "FAILED " + it.name + " : " + (it.cause?.message ?: "") }
println "OLD_DATA=" + odm.data.size()
odm.data.each { k, v -> println "OLDDATA " + k + " : " + v.extra }
println "QUIETING_DOWN=" + j.isQuietingDown()
println "EXECUTORS=" + j.numExecutors
println "PLUGINS_ACTIVE=" + j.pluginManager.plugins.findAll { it.isActive() }.size()
') || die "scriptText 호출 실패 (TARGET_API_USER/TOKEN 확인)"
    { echo "## API 점검"; echo "$out"; } >> "$REVIEW_FILE"
    echo "$out" | grep -E '^(FAILED_PLUGINS|OLD_DATA|QUIETING_DOWN|EXECUTORS|PLUGINS_ACTIVE)=' | while read -r l; do log "API $l"; done
    local fp od
    fp=$(echo "$out" | sed -n 's/^FAILED_PLUGINS=//p'); od=$(echo "$out" | sed -n 's/^OLD_DATA=//p')
    REVIEW_ISSUES=$(( REVIEW_ISSUES + fp + od ))
    API_QUIETING_DOWN=$(echo "$out" | sed -n 's/^QUIETING_DOWN=//p')
  else
    warn "TARGET_API_USER/TOKEN 없음 → failedPlugins·Manage Old Data API 점검 생략 (화면에서 직접 확인)"
  fi
  log "검토 보고서: $REVIEW_FILE"
}
