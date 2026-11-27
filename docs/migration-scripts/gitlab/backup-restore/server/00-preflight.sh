#!/usr/bin/env bash
# [대상] 사전 점검: OS·CPU·메모리·디스크·aws cli·S3 접근·백업 묶음 존재·기존 GitLab 설치 여부
#  - 변경: aws cli가 없고 INSTALL_AWSCLI=1이면 설치, 의존 패키지(curl, policycoreutils 등) 설치
#  - 재실행 안전(점검만 반복). 결과 BACKUP_ID를 $STATE_DIR/backup-id 에 기록
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 00-preflight
require_root
require_vars S3_BUCKET EXTERNAL_URL

fail=0
chk() { if eval "$2"; then log "OK   $1"; else warn "FAIL $1"; fail=1; fi; }

. /etc/os-release
log "OS: $PRETTY_NAME, arch $(uname -m), CPU $(nproc), MEM $(awk '/MemTotal/{printf "%d", $2/1024/1024}' /proc/meminfo)GiB"
chk "OS가 EL9(Rocky/RHEL/Alma 9)"   '[[ "${VERSION_ID%%.*}" = 9 ]] && [[ " $ID $ID_LIKE " == *" rhel "* || "$ID" = rocky ]]'
chk "x86_64"                        '[ "$(uname -m)" = x86_64 ]'
[ "$(nproc)" -ge 4 ] || warn "CPU 4코어 미만(공식 최소 요구 미달 가능)"
[ "$(awk '/MemTotal/{print int($2/1024/1024)}' /proc/meminfo)" -ge 7 ] || warn "메모리 8GiB 미만"

# 의존 패키지 (GitLab RPM 요구 + 점검용)
# curl은 curl-minimal(Rocky 기본)이 제공하므로 명령만 확인(패키지 curl 설치는 curl-minimal과 충돌)
require_cmds curl
miss=$(for p in policycoreutils perl openssh-server tar gzip; do rpm -q "$p" >/dev/null 2>&1 || echo "$p"; done)
if [ -n "$miss" ]; then   # 미러 일시 장애 대비 1회 재시도
  log "의존 패키지 설치: $miss"
  timeout 900 dnf -y --setopt=retries=10 install $miss >/dev/null \
    || { warn "dnf 실패 → 30초 뒤 재시도"; sleep 30; timeout 900 dnf -y --setopt=retries=10 install $miss >/dev/null; }
fi
if [ "${INSTALL_AWSCLI:-1}" = 1 ]; then install_awscli; fi
chk "aws cli 있음" 'command -v aws >/dev/null'

# S3 접근 + BACKUP_ID 결정
if [ -z "${BACKUP_ID:-}" ]; then
  BACKUP_ID=$(s3 ls "$(s3_uri '')" | awk '$1=="PRE"{sub("/$","",$2); print $2}' | grep -E '^[0-9]+_' | sort -t_ -k1,1n | tail -1 || true)
  log "BACKUP_ID 미지정 → S3 최신: ${BACKUP_ID:-(없음)}"
fi
chk "BACKUP_ID 결정" '[ -n "$BACKUP_ID" ]'
listing=$(s3 ls "$(s3_uri "$BACKUP_ID/")" 2>&1 || true)
echo "$listing" | sed 's/^/    /'
for f in "${BACKUP_ID}_gitlab_backup.tar" gitlab-config.tar counts.tsv backup-meta.env SHA256SUMS; do
  chk "S3 객체 $f" 'echo "$listing" | awk "{print \$4}" | grep -qx "$f"'
done
bsize=$(echo "$listing" | awk -v n="${BACKUP_ID}_gitlab_backup.tar" '$4==n{print $3}')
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
