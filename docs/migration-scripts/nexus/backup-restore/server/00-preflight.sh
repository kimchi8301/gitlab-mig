#!/usr/bin/env bash
# 00. 사전 점검: OS·자원, 필수 패키지(Rocky 공식 저장소), aws cli(공식 zip), S3 백업 확인, 디스크 산정
# 재실행 안전: 설치된 것은 건너뜀, 점검은 매번 다시 함
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 00-preflight
require_root
: "${TRANSFER_MODE:=s3}"
[ "$TRANSFER_MODE" = rsync ] || require_vars S3_BUCKET

. /etc/os-release
log "OS: $PRETTY_NAME, CPU $(nproc), RAM $(awk '/MemTotal/{printf "%.1fGiB", $2/1048576}' /proc/meminfo)"
[ "${ID:-}" = rocky ] || warn "Rocky Linux가 아님($ID)"

# 1) 패키지 (Rocky 공식 저장소)
# 명령 → 패키지 (curl은 Rocky 기본 curl-minimal로 충분해 명령만 확인)
miss=()
for cp in tar:tar gzip:gzip unzip:unzip jq:jq curl:curl pgrep:procps-ng cmp:diffutils find:findutils mountpoint:util-linux runuser:util-linux; do
  command -v "${cp%%:*}" >/dev/null 2>&1 || miss+=("${cp#*:}")
done
if [ ${#miss[@]} -gt 0 ]; then log "dnf 설치: ${miss[*]}"; timeout 900 dnf -y -q '--setopt=*.skip_if_unavailable=True' install "${miss[@]}"; else log "필수 패키지 있음"; fi

if [ "$TRANSFER_MODE" = rsync ]; then
  # rsync(SSH pull): rsync·ssh 는 Rocky 9 최소 설치(Core 그룹)에 rsync 가 없어 설치. 소스에도 rsync 필요(README)
  rp=(); command -v rsync >/dev/null 2>&1 || rp+=(rsync); command -v ssh >/dev/null 2>&1 || rp+=(openssh-clients)
  [ ${#rp[@]} -eq 0 ] || { log "dnf 설치: ${rp[*]}"; timeout 900 dnf -y -q '--setopt=*.skip_if_unavailable=True' install "${rp[@]}"; }
  . "$SCRIPT_DIR/rsync-lib.sh"
  rsync_setup
  log "소스 SSH: $SRC_SSH_USER@$SRC_SSH_HOST:$SRC_SSH_PORT 호스트 키 지문 일치, 상태: $(gate nexus-status), 버전: $(gate version)"
  total=$(gate filelist | filter_list | awk -F'	' '{s+=$2} END{print s+0}')
else
# 2) aws cli v2 (공식 배포처 awscli.amazonaws.com). AWSCLI_ZIP 지정 시 그 파일 사용(오프라인)
if ! command -v aws >/dev/null 2>&1; then
  z=${AWSCLI_ZIP:-$WORK_DIR/awscli-exe-linux-x86_64.zip}
  [ -f "$z" ] || timeout 900 curl -fsSL --retry 3 -o "$z" https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip
  d=$(mktemp_dir); timeout 300 unzip -q "$z" -d "$d"; timeout 300 "$d/aws/install" --update >/dev/null
  log "aws cli 설치: $(aws --version 2>&1)"
else
  log "aws cli: $(aws --version 2>&1)"
fi

# 3) S3 백업 확인
s3 sts get-caller-identity --query Arn --output text 2>/dev/null | sed 's/^/  호출자: /' || log "  (sts 호출 불가: S3 호환 서버이거나 권한 없음)"
if [ -z "${BACKUP_ID:-}" ]; then
  BACKUP_ID=$(s3 s3 cp --only-show-errors "$(s3_uri LATEST)" - 2>/dev/null | tr -d '[:space:]' || true)
fi
if [ -n "$BACKUP_ID" ]; then
  echo "$BACKUP_ID" > "$STATE_DIR/backup-id"
  mkdir -p "$STATE_DIR/backup"
  s3 s3 cp --only-show-errors "$(s3_uri "$BACKUP_ID/MANIFEST")" "$STATE_DIR/backup/MANIFEST"
  s3 s3 cp --only-show-errors "$(s3_uri "$BACKUP_ID/SHA256SUMS")" "$STATE_DIR/backup/SHA256SUMS"
  log "백업 $BACKUP_ID:"; sed 's/^/  /' "$STATE_DIR/backup/MANIFEST"
  total=$(s3 s3 ls --recursive "$(s3_uri "$BACKUP_ID/")" | awk '{s+=$3} END{print s+0}')
  grep -q '^MODE=s3sync' "$STATE_DIR/backup/MANIFEST" && total=$(( total + $(s3 s3 ls --recursive "$(s3_uri sync/)" | awk '{s+=$3} END{print s+0}') ))
  grep -q "^SOURCE_VERSION=.*${SRC_NEXUS_VERSION:-3.18.1-01}" "$STATE_DIR/backup/MANIFEST"     || warn "백업 소스 버전이 SRC_NEXUS_VERSION(${SRC_NEXUS_VERSION:-3.18.1-01})과 다름 → 01에서 같은 버전을 설치해야 함"
else
  # s3sync 방식: 컷오버(source/13) 전에는 LATEST 없이 사전 동기화(sync/)만 있음 → 대상 준비(00·01·01b)는 진행 가능
  total=$(s3 s3 ls --recursive "$(s3_uri sync/)" 2>/dev/null | awk '{s+=$3} END{print s+0}')
  [ "$total" -gt 0 ] || die "S3에 백업(LATEST)도 사전 동기화(sync/)도 없음: $(s3_uri '')"
  warn "LATEST 없음(최종 동기화 전) → 사전 동기화 sync/ 만 확인. 02-restore 는 source/13 뒤에 실행"
fi
fi
log "백업 크기: $((total/1024/1024))MB"

# 4) 디스크: 내려받기(백업 크기) + data dir(백업 크기 + DB 마이그레이션용 db 3배 + 단계별 db 사본)
mkdir -p "$DATA_DIR" "${RESTORE_WORK:=/data/nexus-restore}"
fd=$(df -Pk "$DATA_DIR" | awk 'NR==2{print $4*1024}'); fr=$(df -Pk "$RESTORE_WORK" | awk 'NR==2{print $4*1024}')
log "여유: DATA_DIR $((fd/1024/1024))MB, RESTORE_WORK $((fr/1024/1024))MB"
same=$([ "$(df -P "$DATA_DIR" | awk 'NR==2{print $1}')" = "$(df -P "$RESTORE_WORK" | awk 'NR==2{print $1}')" ] && echo 1 || echo 0)
need=$(( total * (same + 1) + total / 2 ))   # 대략: 압축 해제본 + (같은 디스크면 내려받은 파일) + 여유 50%
[ "$fd" -gt "$need" ] || warn "DATA_DIR 여유가 권장치($((need/1024/1024))MB)보다 작음. db 3배(마이그레이터) 공간도 필요"
mountpoint -q "$DATA_DIR" || warn "$DATA_DIR 가 별도 마운트가 아님 → 운영은 전용 EBS 권장"
mem=$(awk '/MemTotal/{print int($2/1048576)}' /proc/meminfo)
[ "$mem" -ge 16 ] || warn "RAM ${mem}GiB < 16GiB: DB 마이그레이터 권장(16GB) 미달 → MIGRATOR_HEAP 낮춰야 함(시간 증가)"
log "다음: ./01-install.sh"
