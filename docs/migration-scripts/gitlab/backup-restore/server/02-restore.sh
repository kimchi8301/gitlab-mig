#!/usr/bin/env bash
# [대상] 백업 묶음 확보(s3: 내려받기 / rsync: 01r이 받아 둔 사본) → sha256 확인 → /etc/gitlab(secrets·ssl·trusted-certs)·SSH 호스트 키·gitlab.rb 배치 → 복원 → 점검
#  - 공식 절차(docs.gitlab.com/administration/backup_restore/restore_gitlab):
#    백업 파일 git 소유로 backups 폴더에 둠 → gitlab-secrets.json·gitlab.rb·TLS/SSH 키 복원 → reconfigure
#    → puma·sidekiq 중지 → GITLAB_ASSUME_YES=1 gitlab-backup restore BACKUP=<id> → reconfigure → start
#    → gitlab:check SANITIZE=true → gitlab:doctor:secrets
#  - gitlab.rb: 소스 gitlab.rb(LDAP·이메일 등 유지) + gitlab.rb.tmpl(external_url·nginx·저장소 경로 등 env 값)
#  - EL9 tar 1.34-9 이상(보안 패치)에서 GitLab 17.1.2 복원이 "gtar: .: Cannot unlink: Invalid argument"로 실패함
#    (gitlab-org/gitlab#587492). 사전 시험으로 감지하면 TAR_RESTORE_WORKAROUND=patch일 때
#    복원하는 동안만 GitLab tar.rb에서 --unlink-first·--recursive-unlink를 뺌(상위 수정 MR !245778과 같은 변경) → 끝나면 원복
#  - 받아 둔 묶음(<STAGE_DIR>/.mig-<BACKUP_ID>, secrets 포함)은 복원 성공 후 STAGE_CLEANUP=1(기본)이면 삭제. 백업 tar는 BACKUP_DIR로 옮겨 남김
#  - 승인 1회: 복원 시작 전(대상 DB를 덮어씀)
#  - 재실행: 02-restore.done이 있으면 건너뜀(업그레이드 뒤 실수로 다시 복원되는 것을 막음). 다시 하려면 FORCE=1
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 02-restore
require_root
require_vars EXTERNAL_URL
require_cmds gitlab-ctl gitlab-backup gitlab-rake sha256sum
[ "$TRANSFER_MODE" = rsync ] || { require_vars S3_BUCKET; require_cmds aws; }
: "${STAGE_CLEANUP:=1}"

if is_done 02-restore; then log "건너뜀: 이미 복원 완료($(cat "$STATE_DIR/02-restore.done"))"; exit 0; fi
[ -n "${BACKUP_ID:-}" ] || BACKUP_ID=$(cat "$STATE_DIR/backup-id" 2>/dev/null || true)
[ -n "$BACKUP_ID" ] || die "BACKUP_ID 없음(00-preflight 먼저 실행)"
cur=$(installed_gitlab)
[ "$cur" = "$GITLAB_SRC_EDITION $GITLAB_SRC_VERSION" ] || die "설치 버전($cur)이 백업 버전($GITLAB_SRC_EDITION $GITLAB_SRC_VERSION)과 다름 → 복원 불가"
T0=$(date +%s)

# ---- 1. 묶음 확보 + sha256 (STAGE_DIR 기본 = BACKUP_DIR → 같은 파일시스템이라 mv가 즉시 끝남) ----
stage=$(stage_path "$BACKUP_ID")
tarname="${BACKUP_ID}_gitlab_backup.tar"
if [ "$TRANSFER_MODE" = rsync ]; then
  [ -f "$stage/SHA256SUMS" ] && [ -f "$STATE_DIR/01r-rsync-pull-$BACKUP_ID.done" ] || die "rsync로 받은 묶음 없음: $stage → 01r-rsync-pull.sh 먼저"
  log "rsync로 받은 묶음 사용(S3 내려받기 없음): $stage"
else
  mkdir -p "$stage"; chmod 700 "$stage"
  src=$(s3_uri "$BACKUP_ID")
  S3_TIMEOUT=300 s3 cp --only-show-errors "$src/SHA256SUMS" "$stage/SHA256SUMS"
fi
# 이미 BACKUP_DIR로 옮긴 tar가 있으면(이전 실행이 복원 중 실패) 그 자리에서 확인. 다른 파일시스템이면 심볼릭 링크
[ -f "$BACKUP_DIR/$tarname" ] && [ ! -e "$stage/$tarname" ] && { ln "$BACKUP_DIR/$tarname" "$stage/$tarname" 2>/dev/null || ln -s "$BACKUP_DIR/$tarname" "$stage/$tarname"; }
t0=$(date +%s)
for f in $(awk '{print $2}' "$stage/SHA256SUMS"); do
  want=$(awk -v n="$f" '$2==n{print $1}' "$stage/SHA256SUMS")
  if [ -f "$stage/$f" ] && [ "$(sha256sum "$stage/$f" | cut -d' ' -f1)" = "$want" ]; then log "있음(sha256 OK): $f"; continue; fi
  [ "$TRANSFER_MODE" = s3 ] || die "sha256 불일치·누락: $f → FORCE=1 ./01r-rsync-pull.sh 로 다시 받기"
  log "내려받기: $f"
  S3_TIMEOUT=86400 s3 cp --only-show-errors "$src/$f" "$stage/$f"
  [ "$(sha256sum "$stage/$f" | cut -d' ' -f1)" = "$want" ] || die "sha256 불일치: $f"
  log "sha256 OK: $f ($(du -h "$stage/$f" | cut -f1))"
done
log "묶음 확보·확인 소요 $(( $(date +%s) - t0 ))s"
SRC_META_REPO_PATHS=$(. "$stage/backup-meta.env"; echo "${SRC_REPO_PATHS:-}")
[ "$GITLAB_SRC_VERSION" = "$(tar -xOf "$stage/$tarname" backup_information.yml | awk -F': ' '/gitlab_version/{gsub(/[ "]/,"",$2); print $2}')" ] \
  || die "백업 안 gitlab_version이 $GITLAB_SRC_VERSION 아님"

# 검증 기준(소스 수치) 보관
mkdir -p "$STATE_DIR/baseline"; chmod 700 "$STATE_DIR/baseline"
cp "$stage/counts.tsv" "$stage/backup-meta.env" "$STATE_DIR/baseline/"
[ -f "$stage/refs.tsv" ] && cp "$stage/refs.tsv" "$STATE_DIR/baseline/"
chmod 600 "$STATE_DIR/baseline/"*

# ---- tar 사전 시험 (GitLab이 복원 때 쓰는 옵션 그대로) ----
TAR_PATCHED=""
TAR_RB=/opt/gitlab/embedded/service/gitlab-rails/gems/gitlab-backup-cli/lib/gitlab/backup/cli/utils/tar.rb
probe=$(mktemp -d "$BACKUP_DIR/.tarprobe.XXXXXX"); mkdir -p "$probe/s/a" "$probe/d"; echo x > "$probe/s/a/f"
tar -C "$probe/s" -cf "$probe/p.tar" .
if tar --unlink-first --recursive-unlink -C "$probe/d" -xf "$probe/p.tar" 2> "$probe/err"; then TAR_OK=1; else TAR_OK=0; fi
log "tar $(rpm -q tar): 복원 옵션 시험 $([ $TAR_OK = 1 ] && echo OK || echo "실패($(head -1 "$probe/err"))")"
rm -rf "$probe"
if [ "$TAR_OK" = 0 ]; then
  case "$TAR_RESTORE_WORKAROUND" in
    patch) grep -q -- '--unlink-first' "$TAR_RB" || die "tar.rb에 --unlink-first 없음(버전이 다름) → 수동 확인";;
    *) die "tar가 GitLab 복원 옵션을 처리하지 못함(gitlab-org/gitlab#587492). TAR_RESTORE_WORKAROUND=patch 또는 tar 1.34-7.el9로 내린 뒤 재실행";;
  esac
fi

confirm "백업 $BACKUP_ID 로 대상 GitLab 복원 시작(대상 DB·저장소를 덮어씀$([ $TAR_OK = 0 ] && echo ', 복원 중 GitLab tar.rb 임시 수정'))"

# ---- 2. /etc/gitlab·SSH 호스트 키·gitlab.rb 배치 ----
keep="/etc/gitlab/pre-restore-$(date '+%Y%m%d-%H%M%S')"
mkdir -p "$keep"; chmod 700 "$keep"
cp -p /etc/gitlab/gitlab.rb /etc/gitlab/gitlab-secrets.json "$keep/"
cfg=$(mktemp_dir)
tar -C "$cfg" -xf "$stage/gitlab-config.tar"
E="$cfg/etc/gitlab"
[ -s "$E/gitlab-secrets.json" ] && [ -s "$E/gitlab.rb" ] || die "gitlab-config.tar 내용 부족(gitlab.rb·gitlab-secrets.json)"
install -m 600 -o root -g root "$E/gitlab-secrets.json" /etc/gitlab/gitlab-secrets.json
install -m 600 -o root -g root "$E/gitlab.rb" /etc/gitlab/gitlab.rb.source
for dd in ssl trusted-certs; do
  [ -d "$E/$dd" ] || continue
  mkdir -p "/etc/gitlab/$dd"; cp -a "$E/$dd/." "/etc/gitlab/$dd/"
  find "/etc/gitlab/$dd" -type f -name '*.key' -exec chmod 600 {} +
  log "/etc/gitlab/$dd 배치: $(find "$E/$dd" -type f | wc -l)개 파일"
done
# /etc/gitlab/ssh_host_* 사본도 그대로 둠(온프렘 구조 유지)
cp -p "$E"/ssh_host_* /etc/gitlab/ 2>/dev/null || true
chmod 600 /etc/gitlab/ssh_host_*_key 2>/dev/null || true

# SSH 호스트 키: DNS 전환 후 git@ 클라이언트가 호스트 키 경고 없이 붙게 소스 키를 sshd에 배치
case "$SSH_HOST_KEYS" in
  etc-ssh) ksrc="$cfg/etc-ssh";; etc-gitlab) ksrc="$E";; none) ksrc="";; *) die "SSH_HOST_KEYS 값 오류: $SSH_HOST_KEYS";;
esac
if [ -n "$ksrc" ] && ls "$ksrc"/ssh_host_*_key >/dev/null 2>&1; then
  mkdir -p "$keep/etc-ssh"; cp -p /etc/ssh/ssh_host_* "$keep/etc-ssh/" 2>/dev/null || true
  grp=root; getent group ssh_keys >/dev/null && grp=ssh_keys
  for k in "$ksrc"/ssh_host_*_key; do
    install -m 640 -o root -g "$grp" "$k" "/etc/ssh/$(basename "$k")"
    install -m 644 -o root -g root "$k.pub" "/etc/ssh/$(basename "$k").pub"
  done
  command -v restorecon >/dev/null && restorecon -R /etc/ssh 2>/dev/null || true
  systemctl is-active --quiet sshd && systemctl restart sshd || true
  log "SSH 호스트 키 배치($SSH_HOST_KEYS): ed25519 $(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null | awk '{print $2}')"
else
  if [ "$SSH_HOST_KEYS" = none ]; then log "SSH 호스트 키 배치 안 함(SSH_HOST_KEYS=none, 기본): 대상 sshd 키 유지. git SSH를 쓰면 클라이언트가 호스트 키 변경 경고를 봄"
  else warn "SSH 호스트 키 배치 안 함(SSH_HOST_KEYS=$SSH_HOST_KEYS인데 묶음에 키 없음) → 컷오버 후 클라이언트에 호스트 키 변경 경고"; fi
fi

# gitlab.rb: 소스 + 템플릿. RESTORE_GITLAB_RB=0이면 템플릿만
nb=$(mktemp_secret)
if [ "$RESTORE_GITLAB_RB" = 1 ]; then build_gitlab_rb "$E/gitlab.rb" "$nb"; else build_gitlab_rb "" "$nb"; fi
install -m 600 -o root -g root "$nb" /etc/gitlab/gitlab.rb
log "gitlab.rb 배치(소스 $([ "$RESTORE_GITLAB_RB" = 1 ] && echo 포함 || echo 제외) + 템플릿). 활성 키(값은 기록 안 함):"
rb_keys /etc/gitlab/gitlab.rb | sed 's/^/    /'
log "기존 설정 보관: $keep"
if [ -n "$SRC_META_REPO_PATHS" ] && [ -n "${REPO_DATA_DIR:-}" ] && [ "$SRC_META_REPO_PATHS" != "${REPO_DATA_DIR%/}/repositories" ]; then
  warn "소스 저장소 경로($SRC_META_REPO_PATHS)와 대상(${REPO_DATA_DIR%/}/repositories)이 다름(복원은 대상 경로로 들어가므로 문제없음)"
fi
bp=$(grep -E "^\s*gitlab_rails\['backup_path'\]" /etc/gitlab/gitlab.rb | tail -1 | sed -E "s/.*=\s*['\"]([^'\"]+)['\"].*/\1/" || true)
[ -z "$bp" ] || [ "${bp%/}" = "${BACKUP_DIR%/}" ] || die "gitlab.rb backup_path($bp)와 BACKUP_DIR($BACKUP_DIR)이 다름"
[ ! -L "$BACKUP_DIR" ] || [ -e "$BACKUP_DIR" ] || die "BACKUP_DIR($BACKUP_DIR)이 끊어진 링크"

t0=$(date +%s)
timeout 1800 gitlab-ctl reconfigure > "$LOG_DIR/02-reconfigure-1.out" 2>&1 || { tail -40 "$LOG_DIR/02-reconfigure-1.out"; die "reconfigure 실패(gitlab.rb 확인, 원본 $keep)"; }
log "reconfigure(복원 전) $(( $(date +%s) - t0 ))s, Gitaly 저장소: $(gitaly_storage_paths | tr '\n' ' ')"

# ---- 3. 복원 ----
if [ -f "$BACKUP_DIR/$tarname" ]; then rm -f "$stage/$tarname"; else mv "$stage/$tarname" "$BACKUP_DIR/$tarname"; fi
chown git:git "$BACKUP_DIR/$tarname"
gitlab-ctl stop puma; gitlab-ctl stop sidekiq
{ gitlab-ctl status || true; } | sed 's/^/    /'   # 일부 서비스가 내려가 있으면 종료 코드 6
{ gitlab-ctl status puma || true; } | grep -q '^down:' || die "puma 중지 안 됨"
{ gitlab-ctl status sidekiq || true; } | grep -q '^down:' || die "sidekiq 중지 안 됨"

if [ "$TAR_OK" = 0 ]; then
  cp -p "$TAR_RB" "$STATE_DIR/tar.rb.orig"
  sed -i -E '/^\s*--(unlink-first|recursive-unlink)\s*$/d' "$TAR_RB"
  grep -q -- '--unlink-first' "$TAR_RB" && die "tar.rb 임시 수정 실패"
  TAR_PATCHED=1
  log "tar.rb 임시 수정: extract_cmd에서 --unlink-first·--recursive-unlink 제거(복원 후 원복)"
fi
untar_patch() {
  [ -n "$TAR_PATCHED" ] || return 0
  cp -p "$STATE_DIR/tar.rb.orig" "$TAR_RB" && rm -f "$STATE_DIR/tar.rb.orig" && TAR_PATCHED=""
  rpm -V gitlab-"$GITLAB_SRC_EDITION" 2>/dev/null | grep -q 'utils/tar.rb' && warn "tar.rb 원복 후에도 rpm -V 차이" || log "tar.rb 원복(rpm -V 일치)"
}
trap '_rc=$?; untar_patch || true; _on_exit $_rc' EXIT

t0=$(date +%s)
log "gitlab-backup restore BACKUP=$BACKUP_ID"
GITLAB_ASSUME_YES=1 timeout 86400 gitlab-backup restore BACKUP="$BACKUP_ID"
RESTORE_SEC=$(( $(date +%s) - t0 )); log "restore ${RESTORE_SEC}s"
untar_patch
t0=$(date +%s)
timeout 7200 gitlab-psql -d gitlabhq_production -c 'SET statement_timeout = 0; ANALYZE VERBOSE;' > "$LOG_DIR/02-analyze.out" 2>&1
log "ANALYZE $(( $(date +%s) - t0 ))s"
timeout 1800 gitlab-ctl reconfigure > "$LOG_DIR/02-reconfigure-2.out" 2>&1 || { tail -40 "$LOG_DIR/02-reconfigure-2.out"; die "reconfigure 실패"; }
gitlab-ctl start
wait_ready

# ---- 4. 점검 ----
timeout 1800 gitlab-rake gitlab:check SANITIZE=true > "$LOG_DIR/02-gitlab-check.out" 2>&1 || warn "gitlab:check 종료 코드 $?"
nfix=$(grep -c 'Try fixing it' "$LOG_DIR/02-gitlab-check.out" || true)
log "gitlab:check: 'Try fixing it' ${nfix}건 (전체: $LOG_DIR/02-gitlab-check.out)"
grep -B2 'Try fixing it' "$LOG_DIR/02-gitlab-check.out" | sed 's/^/    /' | head -30 || true
timeout 3600 gitlab-rake gitlab:doctor:secrets > "$LOG_DIR/02-doctor-secrets.out" 2>&1 || die "gitlab:doctor:secrets 실패"
bad=$(grep -E 'failures: [1-9]' "$LOG_DIR/02-doctor-secrets.out" || true)
[ -z "$bad" ] || { echo "$bad"; die "secrets 복호화 실패 항목 있음(gitlab-secrets.json 확인)"; }
log "gitlab:doctor:secrets: 복호화 실패 0건"

if [ "$STAGE_CLEANUP" = 1 ]; then rm -rf "$stage"; log "받아 둔 묶음 삭제(gitlab-config.tar·secrets 포함): $stage"
else warn "STAGE_CLEANUP=0: $stage 남김(gitlab-secrets.json·LDAP bind 비밀번호 포함, 700/600) → 검증 후 직접 삭제"; fi
log "복원 총 소요 $(( $(date +%s) - T0 ))s (restore ${RESTORE_SEC}s). 백업 tar는 $BACKUP_DIR/$tarname 에 남김(검증 후 삭제)"
mark_done 02-restore
log "권장: 지금(03 업그레이드 전) 데이터 EBS 볼륨 스냅샷 → 03 단계 실패 시 이 시점으로 되돌림(02 재실행·재전송 불필요). 예: aws ec2 create-snapshot --volume-id <vol> --description \"gitlab $BACKUP_ID restored 17.1.2\" (README \"복구 지점\")"
