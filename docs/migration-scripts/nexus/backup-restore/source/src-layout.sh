#!/usr/bin/env bash
# 소스 서버 배치 확인(읽기만). source/ 스크립트가 lib.sh 다음에 불러 씀
#  - 설치 위치: SRC_INSTALL_DIR (온프렘 기본 /APP/UNEXS/nexus-3.18.1-01)
#  - data dir : SRC_DATA_DIR 비우면 bin/nexus.vmoptions 의 -Dkaraf.data (상대경로는 설치 위치 기준) → readlink -f
#  - 실행 계정: SRC_RUN_AS_USER 비우면 bin/nexus.rc 의 run_as_user → 비어 있으면 실행 중 프로세스 소유자
#  - 중지·기동: NEXUS_STOP_CMD/START_CMD 비우면 nexus.service 있으면 systemctl, 없으면 bin/nexus stop/start(실행 계정으로)
#  - aws cli : AWS_CLI(경로) → PATH 의 aws → /BACKUP/aws-cli/bin/aws (root 없이 사용자 경로에 설치한 경우)

src_layout() {
  : "${SRC_INSTALL_DIR:=/APP/UNEXS/nexus-3.18.1-01}"
  local vmo="$SRC_INSTALL_DIR/bin/nexus.vmoptions" rc="$SRC_INSTALL_DIR/bin/nexus.rc" kd pid
  if [ -z "${SRC_DATA_DIR:-}" ]; then
    [ -f "$vmo" ] || die "SRC_DATA_DIR 비어 있고 $vmo 없음 → SRC_INSTALL_DIR 또는 SRC_DATA_DIR 지정"
    kd=$(sed -n 's/^-Dkaraf\.data=//p' "$vmo" | tr -d '\r' | tail -1)
    [ -n "$kd" ] || die "$vmo 에 -Dkaraf.data 없음 → SRC_DATA_DIR 지정"
    case "$kd" in /*) SRC_DATA_DIR=$kd ;; *) SRC_DATA_DIR="$SRC_INSTALL_DIR/$kd" ;; esac
  fi
  SRC_DATA_DIR_LINK=$SRC_DATA_DIR
  SRC_DATA_DIR=$(readlink -f "$SRC_DATA_DIR")
  [ -d "$SRC_DATA_DIR/db" ] || die "$SRC_DATA_DIR/db 없음 → SRC_DATA_DIR 확인"
  if [ -z "${SRC_RUN_AS_USER:-}" ] && [ -f "$rc" ]; then
    SRC_RUN_AS_USER=$(sed -n 's/^[[:space:]]*run_as_user=["'\'']\{0,1\}\([^"'\'']*\)["'\'']\{0,1\}.*$/\1/p' "$rc" | tail -1)
  fi
  pid=$(pgrep -f 'org.sonatype.nexus.karaf.NexusMain' | head -1 || true)
  SRC_PROC_USER=""; [ -n "$pid" ] && SRC_PROC_USER=$(ps -o user= -p "$pid" | tr -d ' ')
  : "${SRC_RUN_AS_USER:=${SRC_PROC_USER:-$(stat -c %U "$SRC_DATA_DIR/db")}}"
  if [ -z "${NEXUS_STOP_CMD:-}" ]; then
    if systemctl cat nexus.service >/dev/null 2>&1; then
      NEXUS_STOP_CMD="systemctl stop nexus"; NEXUS_START_CMD="systemctl start nexus"
    else
      NEXUS_STOP_CMD="runuser -u $SRC_RUN_AS_USER -- $SRC_INSTALL_DIR/bin/nexus stop"
      NEXUS_START_CMD="runuser -u $SRC_RUN_AS_USER -- $SRC_INSTALL_DIR/bin/nexus start"
    fi
  fi
  aws_path
  export SRC_DATA_DIR SRC_RUN_AS_USER NEXUS_STOP_CMD NEXUS_START_CMD
}

# aws cli 경로: AWS_CLI → PATH → /BACKUP/aws-cli/bin/aws (점프 서버의 20-upload 도 씀)
aws_path() {
  if [ -n "${AWS_CLI:-}" ]; then PATH="$(dirname "$AWS_CLI"):$PATH"
  elif ! command -v aws >/dev/null 2>&1 && [ -x /BACKUP/aws-cli/bin/aws ]; then PATH="/BACKUP/aws-cli/bin:$PATH"; fi
  export PATH
}

# S3 업로드 부하 조절(운영 중 사전 동기화: 같은 서버의 GitLab·httpd 보호)
#  S3_MAX_BANDWIDTH(예: 50MB/s), S3_MAX_CONCURRENCY(기본 10). AWS_CONFIG_FILE 이 이미 있으면 건드리지 않음
s3_tuning() {
  [ -n "${AWS_CONFIG_FILE:-}" ] && return 0
  [ -n "${S3_MAX_BANDWIDTH:-}${S3_MAX_CONCURRENCY:-}" ] || return 0
  AWS_CONFIG_FILE="$WORK_DIR/aws-config"
  { echo "[default]"; echo "s3 ="
    [ -n "${S3_MAX_BANDWIDTH:-}" ] && echo "  max_bandwidth = $S3_MAX_BANDWIDTH"
    [ -n "${S3_MAX_CONCURRENCY:-}" ] && echo "  max_concurrent_requests = $S3_MAX_CONCURRENCY"
  } > "$AWS_CONFIG_FILE"
  export AWS_CONFIG_FILE
}

# 디렉터리 → S3 동기화(삭제 반영). blob store 의 content/tmp(업로드 임시 파일)는 뺌
# $1=로컬 디렉터리 $2=S3 키(접두사 뒤). 출력: 업로드/삭제 줄 수
sync_up() {
  local src=$1 key=$2 out
  out=$(mktemp "$WORK_DIR/sync.XXXXXX")
  s3 s3 sync "$src" "$(s3_uri "$key")" --delete --no-progress --exclude '*/content/tmp/*' > "$out"
  log "동기화 $src → $(s3_uri "$key"): 업로드 $(grep -c '^upload:' "$out" || true), 삭제 $(grep -c '^delete:' "$out" || true)"
  rm -f "$out"
}

# 파일 목록(상대경로\t크기). 대상이 내려받은 뒤 같은지 비교하는 기준
file_list() { (cd "$1" && find . -type f ! -path '*/content/tmp/*' -printf '%P\t%s\n' | LC_ALL=C sort); }
