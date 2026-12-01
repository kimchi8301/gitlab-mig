#!/usr/bin/env bash
# [대상] 사전 점검: OS·CPU·메모리·디스크·전송 경로(s3: aws cli·S3 객체 / rsync: ssh·rsync·호스트 키·게이트·원격 묶음)·기존 GitLab 설치 여부
#  - 변경: 의존 패키지(curl, policycoreutils 등) 설치. s3 모드는 aws cli가 없고 INSTALL_AWSCLI=1이면 설치, rsync 모드는 rsync·openssh-clients 설치
#  - 재실행 안전(점검만 반복). 결과 BACKUP_ID를 $STATE_DIR/backup-id 에 기록
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 00-preflight
require_root
require_vars EXTERNAL_URL
[ "$TRANSFER_MODE" = rsync ] || require_vars S3_BUCKET
log "전송 방식: TRANSFER_MODE=$TRANSFER_MODE"

fail=0
chk() { if eval "$2"; then log "OK   $1"; else warn "FAIL $1"; fail=1; fi; }

. /etc/os-release
log "OS: $PRETTY_NAME, arch $(uname -m), CPU $(nproc), MEM $(awk '/MemTotal/{printf "%d", $2/1024/1024}' /proc/meminfo)GiB"
chk "OS가 EL9(Rocky/RHEL/Alma 9)"   '[[ "${VERSION_ID%%.*}" = 9 ]] && [[ " $ID $ID_LIKE " == *" rhel "* || "$ID" = rocky ]]'
chk "x86_64"                        '[ "$(uname -m)" = x86_64 ]'
[ "$(nproc)" -ge 4 ] || warn "CPU 4코어 미만(공식 최소 요구 미달 가능)"
[ "$(awk '/MemTotal/{print int($2/1024/1024)}' /proc/meminfo)" -ge 7 ] || warn "메모리 8GiB 미만"

# 의존 패키지 (GitLab RPM 요구 + 점검용). rsync 모드는 rsync·ssh 클라이언트 추가(Rocky 9 최소 설치에는 rsync 없음)
# curl은 curl-minimal(Rocky 기본)이 제공하므로 명령만 확인(패키지 curl 설치는 curl-minimal과 충돌)
require_cmds curl
pkgs="policycoreutils perl openssh-server tar gzip"
[ "$TRANSFER_MODE" = rsync ] && pkgs="$pkgs rsync openssh-clients"
miss=$(for p in $pkgs; do rpm -q "$p" >/dev/null 2>&1 || echo "$p"; done)
if [ -n "$miss" ]; then   # 미러 일시 장애 대비 1회 재시도
  log "의존 패키지 설치: $(echo $miss)"
  timeout 900 dnf -y --setopt=retries=10 install $miss >/dev/null \
    || { warn "dnf 실패 → 30초 뒤 재시도"; sleep 30; timeout 900 dnf -y --setopt=retries=10 install $miss >/dev/null; }
fi

# 전송 경로 확인 + BACKUP_ID 결정 → files(이름<TAB>바이트)
if [ "$TRANSFER_MODE" = s3 ]; then
  if [ "${INSTALL_AWSCLI:-1}" = 1 ]; then install_awscli; fi
  chk "aws cli 있음" 'command -v aws >/dev/null'
  if [ -z "${BACKUP_ID:-}" ]; then
    BACKUP_ID=$(s3 ls "$(s3_uri '')" | awk '$1=="PRE"{sub("/$","",$2); print $2}' | grep -E '^[0-9]+_' | sort -t_ -k1,1n | tail -1 || true)
    log "BACKUP_ID 미지정 → S3 최신: ${BACKUP_ID:-(없음)}"
  fi
  chk "BACKUP_ID 결정" '[ -n "$BACKUP_ID" ]'
  listing=$(s3 ls "$(s3_uri "$BACKUP_ID/")" 2>&1 || true)
  echo "$listing" | sed 's/^/    /'
  files=$(echo "$listing" | awk 'NF>=4{print $4 "\t" $3}')
else
  . "$LIB_DIR/rsync-lib.sh"
  rsync_setup
  log "OK   소스 호스트 키 지문 일치($SRC_SSH_HOST:$SRC_SSH_PORT = $SRC_SSH_HOSTKEY_FP) → $KH"
  blist=$(gate list 2>&1) || { echo "$blist" | sed 's/^/    /'; die "소스 게이트 응답 없음/거부($SRC_SSH_USER@$SRC_SSH_HOST). authorized_keys(from=·command=)·rsync-gate.sh·gate.env 확인"; }
  log "소스 묶음 목록(게이트 list):"; echo "$blist" | sed 's/^/    /'
  if [ -z "${BACKUP_ID:-}" ]; then
    BACKUP_ID=$(gate latest 2>/dev/null | tr -d '[:space:]' || true)
    log "BACKUP_ID 미지정 → 소스 LATEST: ${BACKUP_ID:-(없음)}"
  fi
  chk "BACKUP_ID 결정" '[ -n "$BACKUP_ID" ]'
  chk "소스 묶음 $BACKUP_ID 완료(SHA256SUMS 있음)" 'awk -F"\t" -v i="$BACKUP_ID" "\$1==i && \$3==\"complete\"" <<<"$blist" | grep -q .'
  files=$(remote_files "$BACKUP_ID" 2>&1 || true)
  echo "$files" | sed 's/^/    /'
  bundle=$(awk -F'\t' '{s+=$2} END{print s+0}' <<<"$files")
  stage=$(stage_path "$BACKUP_ID"); sp=$stage; while [ ! -d "$sp" ]; do sp=$(dirname "$sp"); done
  have=$(du -sb "$stage" 2>/dev/null | cut -f1 || echo 0)
  free_st=$(df -Pk "$sp" | awk 'NR==2{print $4*1024}')
  log "묶음 $((bundle/1024/1024))MiB, 받아 둔 양 $(( ${have:-0}/1024/1024 ))MiB → 받는 곳 $stage (여유 $((free_st/1024/1024/1024))GiB)"
  chk "받는 곳 여유 ≥ 묶음 남은 양" '[ "$free_st" -ge $(( bundle - ${have:-0} )) ]'
fi
for f in "${BACKUP_ID}_gitlab_backup.tar" gitlab-config.tar counts.tsv backup-meta.env SHA256SUMS; do
  chk "묶음 파일 $f" 'cut -f1 <<<"$files" | grep -qx "$f"'
done
bsize=$(awk -F'\t' -v n="${BACKUP_ID}_gitlab_backup.tar" '$1==n{print $2}' <<<"$files")
chk "백업 ID 버전이 $GITLAB_SRC_VERSION" '[[ "$BACKUP_ID" == *"_${GITLAB_SRC_VERSION}" || "$BACKUP_ID" == *"_${GITLAB_SRC_VERSION}-"* ]]'

# 디스크: 다운로드 tar + 압축 해제 + 복원 데이터 ≈ 백업 크기 × 3 (/var/opt/gitlab), 패키지 ≈ 5GiB (/opt)
mkdir -p /var/opt/gitlab
free_var=$(df -Pk /var/opt/gitlab | awk 'NR==2{print $4*1024}')
free_opt=$(df -Pk /opt | awk 'NR==2{print $4*1024}')
# 저장소(REPO_DATA_DIR)가 다른 파일시스템이면: /var/opt/gitlab ≥ 백업×2+10GiB(tar + 풀린 사본 + LFS·DB), 저장소 쪽 ≥ 백업×1
need_var=$(( ${bsize:-0} * 3 + 10*1024*1024*1024 ))
if [ -n "${REPO_DATA_DIR:-}" ]; then
  rp=$REPO_DATA_DIR; while [ ! -d "$rp" ]; do rp=$(dirname "$rp"); done
  if [ "$(df -P "$rp" | awk 'NR==2{print $1}')" != "$(df -P /var/opt/gitlab | awk 'NR==2{print $1}')" ]; then
    need_var=$(( ${bsize:-0} * 2 + 10*1024*1024*1024 ))
    free_rp=$(df -Pk "$rp" | awk 'NR==2{print $4*1024}')
    log "저장소 $REPO_DATA_DIR: 별도 파일시스템, 여유 $((free_rp/1024/1024/1024))GiB"
    chk "$REPO_DATA_DIR 여유 ≥ 백업×1" '[ "$free_rp" -ge "${bsize:-0}" ]'
  fi
fi
# rsync로 이미 받은 사본이 /var/opt/gitlab 과 같은 파일시스템이면 그만큼은 이미 쓰고 있으므로 필요량에서 뺌
if [ "$TRANSFER_MODE" = rsync ] && [ "$(df -P "$sp" | awk 'NR==2{print $1}')" = "$(df -P /var/opt/gitlab | awk 'NR==2{print $1}')" ]; then
  need_var=$(( need_var - ${have:-0} ))
fi
log "백업 크기 ${bsize:-?}B → /var/opt/gitlab 필요 ≈ $((need_var/1024/1024/1024))GiB, 여유 $((free_var/1024/1024/1024))GiB; /opt 여유 $((free_opt/1024/1024/1024))GiB"
chk "/var/opt/gitlab 여유 ≥ 필요량" '[ "$free_var" -ge "$need_var" ]'

# tar 복원 옵션 시험(EL9 tar 1.34-9 이상은 GitLab 17.1.2 복원 실패, gitlab-org/gitlab#587492) → 02가 TAR_RESTORE_WORKAROUND로 대응
p=$(mktemp_dir); mkdir -p "$p/s/a" "$p/d"; echo x > "$p/s/a/f"; tar -C "$p/s" -cf "$p/t.tar" .
if tar --unlink-first --recursive-unlink -C "$p/d" -xf "$p/t.tar" 2>/dev/null; then log "OK   tar($(rpm -q tar)) 복원 옵션 정상"
else warn "tar($(rpm -q tar))가 --unlink-first로 '.'을 못 풂 → 02-restore가 TAR_RESTORE_WORKAROUND=$TAR_RESTORE_WORKAROUND 로 대응"; fi
chk "/opt 여유 ≥ 8GiB" '[ "$free_opt" -ge $((8*1024*1024*1024)) ]'

# 기존 설치
cur=$(installed_gitlab)
if [ -z "$cur" ]; then log "GitLab 미설치 (01-install에서 $GITLAB_SRC_EDITION $GITLAB_SRC_VERSION 설치 예정)"
elif [ -f "$STATE_DIR/02-restore.done" ]; then log "이미 복원됨, 현재 $cur"
else chk "설치된 GitLab($cur)이 백업과 같은 버전·에디션" '[ "$cur" = "$GITLAB_SRC_EDITION $GITLAB_SRC_VERSION" ]'; fi

# RPM 소스
if [ -n "$RPM_DIR" ]; then log "RPM_DIR=$RPM_DIR: $(ls "$RPM_DIR"/gitlab-*.rpm 2>/dev/null | wc -l)개"
else chk "packages.gitlab.com 접근" 'timeout 30 curl -fsS -o /dev/null https://packages.gitlab.com/gitlab/gitlab-ee/el/9/x86_64/repodata/repomd.xml'; fi

[ "$fail" = 0 ] || die "사전 점검 실패 항목 있음"
echo "$BACKUP_ID" > "$STATE_DIR/backup-id"
mark_done 00-preflight
log "사전 점검 통과: BACKUP_ID=$BACKUP_ID"
