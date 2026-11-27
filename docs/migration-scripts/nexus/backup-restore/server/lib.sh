#!/usr/bin/env bash
# 공통 함수 (source/ 와 server/ 에 같은 파일이 있음. 한쪽을 고치면 다른 쪽도 같게 유지)
#  설정 로드, 로그(tee), 단계 기록, 승인(confirm), S3, Nexus REST·기동·설치, 수치 비교
# 각 스크립트가 `. "$(dirname "$0")/lib.sh"; init_step <이름>` 으로 사용함
# (nexus/server/lib.sh 형식을 축약·재사용)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STEP_NAME=""
STEP_T0=0

# ---- 설정 로드 ----------------------------------------------------------
# ENV_FILE(기본 <스크립트 폴더>/env). 비밀값은 env(권한 600) 또는 환경변수로만 받음
load_env() {
  local f="${ENV_FILE:-$SCRIPT_DIR/env}"
  if [ -f "$f" ]; then
    local perm; perm=$(stat -c '%a' "$f" 2>/dev/null || echo 600)
    [ "$perm" = 600 ] || [ "$perm" = 400 ] || echo "WARN: $f 권한이 $perm 임 → chmod 600 권장" >&2
    set -a; . "$f"; set +a
  fi
  : "${LOG_DIR:=/var/log/nexus-migration}"
  : "${STATE_DIR:=/var/lib/nexus-migration}"
  : "${WORK_DIR:=$STATE_DIR/work}"
  : "${AUTO_APPROVE:=0}"
  : "${FORCE:=0}"
  : "${S3_PREFIX:=backup-restore/source}"
  S3_PREFIX=${S3_PREFIX%/}
  # 대상 서버용
  : "${INSTALL_BASE:=/opt/sonatype}"
  : "${NEXUS_HOME:=$INSTALL_BASE/nexus}"
  : "${DATA_DIR:=/data/nexus}"
  : "${NEXUS_USER:=nexus}"
  : "${NEXUS_PORT:=8081}"
  : "${NX_URL:=http://localhost:$NEXUS_PORT}"
  : "${NEXUS_ADMIN_USER:=admin}"
  : "${HTTP_TIMEOUT:=600}"
  : "${START_TIMEOUT:=1800}"
  : "${CE_COMPONENT_LIMIT:=40000}"
  NX_URL=${NX_URL%/}
  export LOG_DIR STATE_DIR WORK_DIR AUTO_APPROVE FORCE S3_PREFIX INSTALL_BASE NEXUS_HOME DATA_DIR \
         NEXUS_USER NEXUS_PORT NX_URL NEXUS_ADMIN_USER HTTP_TIMEOUT START_TIMEOUT CE_COMPONENT_LIMIT
}

require_vars() {
  local v miss=()
  for v in "$@"; do [ -n "${!v:-}" ] || miss+=("$v"); done
  [ ${#miss[@]} -eq 0 ] || die "필수 변수 없음: ${miss[*]} (env 파일 또는 환경변수로 지정)"
}
require_cmds() { local c; for c in "$@"; do command -v "$c" >/dev/null 2>&1 || die "명령 없음: $c"; done; }
require_root() { [ "$(id -u)" -eq 0 ] || die "root로 실행해야 함"; }

# ---- 로그 ---------------------------------------------------------------
ts()   { date '+%Y-%m-%d %H:%M:%S'; }
log()  { echo "[$(ts)] [$STEP_NAME] $*"; }
warn() { echo "[$(ts)] [$STEP_NAME] WARN: $*"; }
die()  { echo "[$(ts)] [$STEP_NAME] ERROR: $*" >&2; exit 1; }

# 단계 시작: 로그 파일 + tee, 종료 시 결과(OK/FAIL)와 소요 시간을 로그·stages.log에 한 줄 기록
init_step() {
  STEP_NAME="$1"
  load_env
  mkdir -p "$LOG_DIR" "$STATE_DIR" "$WORK_DIR"
  chmod 700 "$STATE_DIR" 2>/dev/null || true
  LOG_FILE="$LOG_DIR/$(date '+%Y%m%d-%H%M%S')-$STEP_NAME.log"
  exec > >(tee -a "$LOG_FILE") 2>&1
  STEP_T0=$(date +%s)
  echo "[$(ts)] [$STEP_NAME] === START (log: $LOG_FILE) ==="
  trap '_on_err $LINENO "$BASH_COMMAND"' ERR
  trap '_on_exit $?' EXIT
}
_on_err() { echo "[$(ts)] [$STEP_NAME] ERROR: line $1: $2" >&2; }
# 단계별 종료 훅(예: 소스 재기동 보장). 스크립트에서 ON_EXIT_HOOK=함수명 지정
ON_EXIT_HOOK=""
_on_exit() {
  local rc=$1 f
  if [ -n "$ON_EXIT_HOOK" ]; then "$ON_EXIT_HOOK" "$rc" || rc=1; fi
  if [ -f "$WORK_DIR/.cleanup.$$" ]; then
    while IFS= read -r f; do [ -n "$f" ] && rm -rf -- "$f"; done < "$WORK_DIR/.cleanup.$$"
    rm -f -- "$WORK_DIR/.cleanup.$$"
  fi
  local dur=$(( $(date +%s) - STEP_T0 )) res=OK
  [ "$rc" -eq 0 ] || res=FAIL
  echo "[$(ts)] [$STEP_NAME] === END result=$res rc=$rc duration=${dur}s ==="
  echo "$(ts) $STEP_NAME $res ${dur}s" >> "$STATE_DIR/stages.log"
  sleep 0.2   # tee가 마지막 줄을 쓸 시간
  exit "$rc"
}

# 비밀값이 든 임시 파일(권한 600), 임시 디렉터리. 종료 시 삭제
mktemp_secret() { local f; f=$(mktemp "$WORK_DIR/.sec.XXXXXX"); chmod 600 "$f"; echo "$f" >> "$WORK_DIR/.cleanup.$$"; echo "$f"; }
mktemp_dir()    { local d; d=$(mktemp -d "$WORK_DIR/tmp.XXXXXX"); echo "$d" >> "$WORK_DIR/.cleanup.$$"; echo "$d"; }

# ---- 단계 기록(재실행 시 건너뛰기, FORCE=1이면 다시) --------------------
mark_done() { echo "$(ts)" > "$STATE_DIR/$1.done"; }
is_done()   { [ "$FORCE" != 1 ] && [ -f "$STATE_DIR/$1.done" ]; }
skip_if_done() { if is_done "$1"; then log "이미 완료됨($STATE_DIR/$1.done) → 건너뜀. 다시 하려면 FORCE=1"; exit 0; fi; }

# ---- 승인 ---------------------------------------------------------------
confirm() {
  local msg="$1" ans=""
  if [ "$AUTO_APPROVE" = 1 ]; then
    log "AUTO_APPROVED: $msg"
    echo "$(ts) $STEP_NAME AUTO_APPROVED: $msg" >> "$STATE_DIR/approvals.log"
    return 0
  fi
  [ -r /dev/tty ] || die "승인 필요하나 /dev/tty 없음: $msg (무인 실행이면 AUTO_APPROVE=1)"
  printf '\n[%s] [%s] 승인 필요: %s\n계속하려면 y 입력: ' "$(ts)" "$STEP_NAME" "$msg" > /dev/tty
  read -r ans < /dev/tty || true
  if [ "$ans" = y ] || [ "$ans" = Y ]; then
    log "APPROVED: $msg"; echo "$(ts) $STEP_NAME APPROVED: $msg" >> "$STATE_DIR/approvals.log"
  else
    log "REJECTED: $msg"; echo "$(ts) $STEP_NAME REJECTED: $msg" >> "$STATE_DIR/approvals.log"; exit 2
  fi
}

# ---- S3 (aws cli v2). S3_ENDPOINT_URL 비우면 실제 AWS ------------------
# S3_NICE_CMD(선택): 낮은 우선순위로 실행(예: "nice -n 10 ionice -c2 -n7", 12-presync가 설정)
s3() { timeout "${S3_TIMEOUT:-7200}" ${S3_NICE_CMD:-} aws ${S3_ENDPOINT_URL:+--endpoint-url "$S3_ENDPOINT_URL"} ${AWS_REGION:+--region "$AWS_REGION"} "$@"; }
s3_uri() { echo "s3://$S3_BUCKET/$S3_PREFIX/$1"; }
s3_size() { # $1=키(접두사 뒤) → 바이트 수, 없으면 빈 값
  s3 s3api head-object --bucket "$S3_BUCKET" --key "$S3_PREFIX/$1" --query ContentLength --output text 2>/dev/null || true
}

# ---- REST ---------------------------------------------------------------
# 자격증명은 curl 설정 파일(-K, 권한 600)로 넘겨 프로세스 목록·로그에 남지 않게 함
auth_file() { local f; f=$(mktemp_secret); printf 'user = "%s:%s"\n' "$1" "$(printf '%s' "$2" | sed 's/\\/\\\\/g; s/"/\\"/g')" > "$f"; echo "$f"; }
_CURL_OPTS=(-sS --connect-timeout 10 --retry 3 --retry-delay 2)
setup_nx_auth() { require_vars NEXUS_ADMIN_PASS; NX_AUTH_FILE=$(auth_file "$NEXUS_ADMIN_USER" "$NEXUS_ADMIN_PASS"); }
nx_curl() { curl "${_CURL_OPTS[@]}" --max-time "$HTTP_TIMEOUT" -K "$NX_AUTH_FILE" "$@"; }
# nx_api METHOD PATH [JSON] : 2xx 아니면 본문 앞부분을 남기고 실패
nx_api() {
  local m=$1 p=$2 body=${3:-} out code
  out=$(mktemp "$WORK_DIR/api.XXXXXX")
  if [ -n "$body" ]; then
    code=$(nx_curl -X "$m" -H 'Content-Type: application/json' -o "$out" -w '%{http_code}' --data-binary "$body" "$NX_URL/service/rest$p")
  else
    code=$(nx_curl -X "$m" -o "$out" -w '%{http_code}' "$NX_URL/service/rest$p")
  fi
  if [[ "$code" != 2* ]]; then echo "[$(ts)] [$STEP_NAME] API $m $p → HTTP $code: $(head -c 300 "$out")" >&2; rm -f "$out"; return 1; fi
  cat "$out"; rm -f "$out"
}
http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$1" 2>/dev/null || true; }

# ---- Nexus 서비스 -------------------------------------------------------
nexus_pid() { systemctl show nexus -p MainPID --value 2>/dev/null | grep -v '^0$' || true; }
nexus_running_version() { curl -sI --max-time 10 "$NX_URL/service/rest/v1/status" 2>/dev/null | tr -d '\r' | awk -F': ' 'tolower($1)=="server"{print $2}'; }

nexus_stop() {
  if systemctl is-active -q nexus; then
    log "nexus 중지"
    timeout 600 systemctl stop nexus
  fi
  local i; for i in $(seq 1 60); do pgrep -u "$NEXUS_USER" -f 'org.sonatype.nexus' >/dev/null || return 0; sleep 2; done
  die "nexus 프로세스가 120초 안에 끝나지 않음"
}

# 기동 후 writable(200)까지 대기. 기동 실패 시 nexus.log 끝부분 출력
nexus_start_wait() {
  local t0 t; t0=$(date +%s)
  log "nexus 기동 ($(readlink -f "$NEXUS_HOME"))"
  timeout 120 systemctl start nexus
  while :; do
    [ "$(http_code "$NX_URL/service/rest/v1/status/writable")" = 200 ] && break
    if ! systemctl is-active -q nexus; then
      tail -n 60 "$DATA_DIR/log/nexus.log" 2>/dev/null || true
      die "nexus 서비스가 멈춤 (journalctl -u nexus, $DATA_DIR/log/nexus.log 확인)"
    fi
    t=$(( $(date +%s) - t0 ))
    [ "$t" -lt "$START_TIMEOUT" ] || { tail -n 60 "$DATA_DIR/log/nexus.log" 2>/dev/null || true; die "기동 ${START_TIMEOUT}s 초과"; }
    sleep 5
  done
  log "기동 완료 $(( $(date +%s) - t0 ))s: $(nexus_running_version)"
  local pid; pid=$(nexus_pid)
  [ -z "$pid" ] || log "Java: $(readlink -f "/proc/$pid/exe" 2>/dev/null || echo '?')"
}

# ---- 설치 ---------------------------------------------------------------
# Java 8/11 (Rocky 공식 AppStream). 출력: JAVA_HOME 경로
install_java() { # $1=8|11|17|21|25 (Rocky AppStream 패키지)
  local pkg
  case "$1" in 8) pkg=java-1.8.0-openjdk-headless ;; 11|17|21|25) pkg=java-$1-openjdk-headless ;; *) die "지원하지 않는 Java: $1" ;; esac
  rpm -q "$pkg" >/dev/null 2>&1 || timeout 900 dnf -y -q '--setopt=*.skip_if_unavailable=True' install "$pkg" >&2   # 미러 일시 오류 저장소(예: extras)는 건너뜀
  local j; j=$(rpm -ql "$pkg" | grep -E '/bin/java$' | head -1)
  [ -n "$j" ] || die "$pkg 에서 java 실행 파일을 못 찾음"
  dirname "$(dirname "$(readlink -f "$j")")"
}

# 공식 배포처에서 받기 + 체크섬(.sha256, 없으면 .sha1). $1=URL $2=미리 받은 파일(선택) → 출력: 파일 경로
fetch_verified() {
  local url=$1 file=${2:-} want have algo
  if [ -z "$file" ]; then
    file="$WORK_DIR/$(basename "$url")"
    if [ ! -f "$file" ]; then
      log "다운로드: $url" >&2
      timeout 3600 curl -fsSL --retry 3 -o "$file.part" "$url" && mv "$file.part" "$file"
    fi
  fi
  [ -f "$file" ] || die "파일 없음: $file"
  for algo in sha256 sha1; do
    want=$(timeout 60 curl -fsSL "$url.$algo" 2>/dev/null | awk '{print $1}') || want=""
    [ -n "$want" ] && break
  done
  if [ -z "$want" ]; then
    warn "체크섬 다운로드 실패(오프라인?) → 확인 생략: $(basename "$file")" >&2
  else
    have=$(${algo}sum "$file" | awk '{print $1}')
    [ "$want" = "$have" ] || die "$algo 불일치($(basename "$file")): 기대 $want, 실제 $have"
    log "$algo 일치: $(basename "$file") $have" >&2
  fi
  echo "$file"
}

# Nexus 배포본 설치(압축 해제 + vmoptions + Java 지정 + 심볼릭 링크). 기동하지 않음
# $1=버전(예 3.18.1-01) $2=URL $3=미리 받은 tar.gz(선택) $4=java: 8|11|bundled
install_nexus() {
  local ver=$1 url=$2 tarball=${3:-} java=$4 dir="$INSTALL_BASE/nexus-$1"
  if [ -x "$dir/bin/nexus" ] && [ -f "$dir/bin/nexus.vmoptions.orig" ]; then
    log "설치본 있음: $dir"
  else
    tarball=$(fetch_verified "$url" "$tarball")
    local ex; ex=$(mktemp_dir)
    timeout 900 tar xzf "$tarball" -C "$ex"
    [ -d "$ex/nexus-$ver" ] || die "tar.gz 안에 nexus-$ver 디렉터리 없음"
    mkdir -p "$INSTALL_BASE"; rm -rf "$dir"
    mv "$ex/nexus-$ver" "$dir"
    cp "$dir/bin/nexus.vmoptions" "$dir/bin/nexus.vmoptions.orig"
    chown -R root:root "$dir"
    log "압축 해제: $dir"
  fi
  # vmoptions: 원본(.orig) 기준으로 매번 다시 만듦 → 재실행해도 같은 결과
  local vm="$dir/bin/nexus.vmoptions" new; new=$(mktemp_dir)/vm
  sed -e '/^-Xms/d' -e '/^-Xmx/d' -e '/^-XX:MaxDirectMemorySize/d' \
      -e "s|^-XX:LogFile=.*|-XX:LogFile=$DATA_DIR/log/jvm.log|" \
      -e "s|^-Dkaraf.data=.*|-Dkaraf.data=$DATA_DIR|" \
      -e "s|^-Dkaraf.log=.*|-Dkaraf.log=$DATA_DIR/log|" \
      -e "s|^-Djava.io.tmpdir=.*|-Djava.io.tmpdir=$DATA_DIR/tmp|" "$dir/bin/nexus.vmoptions.orig" > "$new.body"
  { echo "-Xms${JVM_HEAP:-2703m}"; echo "-Xmx${JVM_HEAP:-2703m}"; echo "-XX:MaxDirectMemorySize=${JVM_MAX_DIRECT:-2703m}"; cat "$new.body"; } > "$new"
  cmp -s "$new" "$vm" || { cp "$new" "$vm"; log "vmoptions 갱신: heap ${JVM_HEAP:-2703m}, direct ${JVM_MAX_DIRECT:-2703m}, data $DATA_DIR"; }
  # Java: 8/11은 OS 패키지 → INSTALL4J_JAVA_HOME_OVERRIDE, bundled(3.78+)는 지정 안 함
  local envf=/etc/sysconfig/nexus jh
  if [ "$java" = bundled ]; then
    printf '# %s: 번들 JDK 사용\n' "$ver" > "$envf.new"
  else
    jh=$(install_java "$java")
    printf '# %s: Java %s (OS 패키지)\nINSTALL4J_JAVA_HOME_OVERRIDE=%s\n' "$ver" "$java" "$jh" > "$envf.new"
  fi
  mv "$envf.new" "$envf"; chmod 644 "$envf"
  log "Java: $(grep -v '^#' "$envf" || echo bundled) ($envf)"
  ln -sfn "$dir" "$NEXUS_HOME"
  log "현재 설치본: $NEXUS_HOME → $dir"
  write_unit
}

# systemd: bin/nexus run(포그라운드)을 Type=simple 로 관리 → 3.18/3.70/3.98 공통
write_unit() {
  local unit=/etc/systemd/system/nexus.service want
  want=$(cat <<EOF
[Unit]
Description=Sonatype Nexus Repository
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=-/etc/sysconfig/nexus
ExecStart=$NEXUS_HOME/bin/nexus run
User=$NEXUS_USER
LimitNOFILE=65536
UMask=0027
Restart=on-abort
TimeoutStopSec=300
SuccessExitStatus=143

[Install]
WantedBy=multi-user.target
EOF
)
  if [ -f "$unit" ] && [ "$(cat "$unit")" = "$want" ]; then return 0; fi
  printf '%s\n' "$want" > "$unit"
  systemctl daemon-reload
  systemctl enable -q nexus
  log "systemd 단위 갱신: $unit"
}

# properties 파일 key=value 설정(있으면 바꾸고 없으면 추가)
set_prop() { # $1=파일 $2=키 $3=값
  local f=$1 k=$2 v=$3
  touch "$f"
  if grep -q "^${k}=" "$f"; then sed -i "s|^${k}=.*|${k}=${v}|" "$f"; else echo "${k}=${v}" >> "$f"; fi
}

# CE EULA (3.77+ 무라이선스). 동의 전에는 /repository 다운로드·업로드가 403("You must accept the EULA")
# H2 → PostgreSQL 마이그레이터가 동의 상태를 옮기지 않음(로컬 확인) → 05·06 둘 다 부름
accept_eula() {
  local code eula
  code=$(nx_curl -o /dev/null -w '%{http_code}' "$NX_URL/service/rest/v1/system/eula")
  if [ "$code" != 200 ]; then log "EULA API HTTP $code (해당 없음)"; return 0; fi
  eula=$(nx_api GET /v1/system/eula)
  if [ "$(jq -r .accepted <<<"$eula")" = true ]; then log "EULA 이미 동의됨"
  else nx_api POST /v1/system/eula "$(jq -c '.accepted=true' <<<"$eula")" >/dev/null; log "CE EULA 동의"; fi
}

# ---- 태스크 ------------------------------------------------------------
# UI 내부 RPC(extdirect). 3.70 OSS는 태스크 생성·삭제 REST가 없음(POST/DELETE /v1/tasks → 405, 로컬 확인)
nx_extdirect() { # $1=action $2=method $3=data(JSON) → result.success 아니면 실패
  local r; r=$(nx_curl -X POST -H 'Content-Type: application/json' -H 'X-Nexus-UI: true' \
    --data-binary "$(jq -cn --arg a "$1" --arg m "$2" --argjson d "$3" '{action:$a, method:$m, data:$d, type:"rpc", tid:1}')" "$NX_URL/service/extdirect")
  [ "$(jq -r '.result.success' <<<"$r" 2>/dev/null)" = true ] || { echo "extdirect $1.$2 실패: $(head -c 300 <<<"$r")" >&2; return 1; }
  jq -c '.result.data' <<<"$r"
}
# 이름이 같은 태스크는 지우고(복원된 소스 태스크 포함) 이 서버 설정으로 새로 만들어 실행 후 완료까지 대기
# $1=type $2=name $3=properties(JSON) $4=제한(초). 생성: REST(3.98) → 405면 extdirect(3.70)
run_task() {
  local type=$1 name=$2 props=$3 lim=${4:-7200} id st t=0 before body code out
  for id in $(nx_api GET "/v1/tasks?type=$type" | jq -r --arg n "$name" '.items[]|select(.name==$n)|.id'); do
    code=$(nx_curl -o /dev/null -w '%{http_code}' -X DELETE "$NX_URL/service/rest/v1/tasks/$id")
    [[ "$code" = 2* ]] || nx_extdirect coreui_Task remove "[\"$id\"]" >/dev/null
    log "기존 태스크 삭제: $name ($id)"
  done
  body=$(jq -cn --arg t "$type" --arg n "$name" --argjson p "$props" \
         '{type:$t, name:$n, enabled:true, alertEmail:null, notificationCondition:"FAILURE", frequency:{schedule:"manual"}, properties:$p}')
  out=$(mktemp "$WORK_DIR/api.XXXXXX")
  code=$(nx_curl -X POST -H 'Content-Type: application/json' -o "$out" -w '%{http_code}' --data-binary "$body" "$NX_URL/service/rest/v1/tasks")
  if [[ "$code" = 2* ]]; then id=$(jq -r .id "$out")
  elif [ "$code" = 405 ]; then
    id=$(nx_extdirect coreui_Task create "$(jq -cn --arg t "$type" --arg n "$name" --argjson p "$props" \
         '[{enabled:true, name:$n, typeId:$t, notificationCondition:"FAILURE", schedule:"manual", properties:$p}]')" | jq -r .id)
  else rm -f "$out"; die "태스크 생성 실패 HTTP $code"; fi
  rm -f "$out"
  [ -n "$id" ] && [ "$id" != null ] || die "태스크 id 없음: $name"
  log "태스크 생성: $name ($type, $id)"
  before=$(nx_api GET "/v1/tasks/$id" | jq -r '.lastRun // ""')
  nx_api POST "/v1/tasks/$id/run" >/dev/null
  log "태스크 실행: $name"
  while :; do
    sleep 3; t=$((t+3))
    st=$(nx_api GET "/v1/tasks/$id")
    [ "$(jq -r .currentState <<<"$st")" != RUNNING ] && [ "$(jq -r '.lastRun // ""' <<<"$st")" != "$before" ] && break
    [ "$t" -lt "$lim" ] || die "태스크 ${lim}s 초과: $name"
  done
  log "태스크 결과: $name → $(jq -r '"\(.lastRunResult) (\(.lastRun))"' <<<"$st")"
  [ "$(jq -r .lastRunResult <<<"$st")" = OK ] || die "태스크 실패: $name"
}

# 실행 중 태스크가 없어질 때까지 대기(DB 마이그레이션 직후 자동 재색인 등)
wait_tasks_idle() { # $1=제한(초)
  local lim=${1:-7200} t=0 running
  while :; do
    running=$(nx_api GET /v1/tasks | jq -r '[.items[]|select(.currentState=="RUNNING")|.name]|join(", ")')
    [ -z "$running" ] && { log "실행 중 태스크 없음"; return 0; }
    [ $((t % 30)) -eq 0 ] && log "실행 중 태스크 대기: $running"
    sleep 5; t=$((t+5)); [ "$t" -lt "$lim" ] || die "태스크 대기 ${lim}s 초과: $running"
  done
}

# ---- 수치 비교 ----------------------------------------------------------
# 백업 시점 소스 수치($STATE_DIR/expected)와 현재 대상 수치를 비교. $1=단계 이름
# 결과: $STATE_DIR/verify/<단계>.tsv (항목, OK|FAIL, 내용). 불일치면 실패(VERIFY_STRICT=0이면 경고만)
# asset 비교 제외: npm 패키지 루트 메타데이터(경로에 "/-/" 없음)
#  - 3.70+ assets API가 이 asset을 목록에 내지 않음(로컬 실험). 내용은 요청 때 다시 만들어짐 → 07이 GET으로 따로 확인
_assets_norm() { # $1=파일 $2=포맷
  if [ "$2" = npm ]; then grep -F '/-/' "$1" || true; else cat "$1"; fi
}
inventory_check() {
  local stage=$1 exp="$STATE_DIR/expected" act="$STATE_DIR/inventory/$1" out res=OK r f n d name fmt
  [ -f "$exp/summary.txt" ] || die "기대 수치 없음: $exp (02-restore가 백업에서 꺼냄)"
  mkdir -p "$STATE_DIR/verify"; out="$STATE_DIR/verify/$stage.tsv"; : > "$out"
  rm -rf "$act"; mkdir -p "$act"
  log "수치 수집: $stage"
  INV_URL=$NX_URL INV_USER=$NEXUS_ADMIN_USER INV_PASS=$NEXUS_ADMIN_PASS timeout 3600 bash "$SCRIPT_DIR/nexus-inventory.sh" "$act" | sed 's/^/  대상 /'
  sed 's/^/  소스 /' "$exp/summary.txt"
  for f in repos.tsv components.tsv users.txt; do
    if cmp -s "$exp/$f" "$act/$f"; then r=OK; d="$(wc -l < "$act/$f")줄 일치"
    else r=FAIL; d=$( { diff "$exp/$f" "$act/$f" || true; } | grep '^[<>]' | head -5 | tr '\n' ' ' || true); fi
    printf '%s\t%s\t%s\n' "$f" "$r" "$d" >> "$out"
  done
  n=0; local na=0 tmp; tmp=$(mktemp_dir)
  while IFS=$'\t' read -r name fmt _; do
    f="$exp/assets/$name.tsv"; [ -e "$f" ] || continue
    _assets_norm "$f" "$fmt" > "$tmp/e"; _assets_norm "$act/assets/$name.tsv" "$fmt" > "$tmp/a" 2>/dev/null || : > "$tmp/a"
    na=$((na + $(wc -l < "$tmp/e")))
    if cmp -s "$tmp/e" "$tmp/a"; then n=$((n+1))
    else
      d=$( { diff "$tmp/e" "$tmp/a" || true; } | grep '^[<>]' | head -3 | tr '\n' ' ' || true)
      printf 'assets/%s\tFAIL\t%s\n' "$name" "$d" >> "$out"
    fi
  done < "$exp/repos.tsv"
  printf 'assets(경로+sha1)\t%s\t%s개 리포 일치, 비교 asset %s개\n' "$(grep -q '^assets/' "$out" && echo FAIL || echo OK)" "$n" "$na" >> "$out"
  grep -q $'\tFAIL\t' "$out" && res=FAIL
  sed 's/^/  /' "$out"
  log "수치 비교($stage): $res ($out)"
  if [ "$res" != OK ]; then
    if [ "${VERIFY_STRICT:-1}" = 0 ]; then warn "불일치(VERIFY_STRICT=0이라 계속)"; else die "수치 불일치: $stage"; fi
  fi
  return 0
}

# 단계 직전 DB 사본(되돌리기용). DB 디렉터리만 복사(blob은 공유)
db_snapshot() { # $1=태그
  local d="${SNAPSHOT_DIR:-$DATA_DIR/../nexus-db-snapshots}/$1"
  [ "${DB_SNAPSHOT:-1}" = 1 ] || { log "DB 사본 생략(DB_SNAPSHOT=0)"; return 0; }
  if [ -d "$d" ]; then log "DB 사본 있음: $d"; return 0; fi
  mkdir -p "$d"
  timeout 3600 cp -a "$DATA_DIR/db" "$DATA_DIR/etc" "$d/"
  [ ! -d "$DATA_DIR/elasticsearch" ] || timeout 3600 cp -a "$DATA_DIR/elasticsearch" "$d/" 2>/dev/null || true
  log "DB 사본: $d ($(du -sh "$d" | cut -f1)). 되돌리기: nexus 중지 → db·etc를 이 사본으로 교체 → 이전 설치본 링크"
}
