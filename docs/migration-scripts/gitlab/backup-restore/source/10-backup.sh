#!/usr/bin/env bash
# [소스] 백업 생성 + /etc/gitlab 묶음 + 검증용 수치 + sha256
#  - 실행 위치: 온프레미스 GitLab 서버(root). GitLab 설정(gitlab.rb 등)은 바꾸지 않음
#  - 산출물: $EXPORT_DIR/<BACKUP_ID>/ (디렉터리 700, 파일 600)
#      <BACKUP_ID>_gitlab_backup.tar   gitlab-backup create STRATEGY=copy 결과(DB·저장소·LFS·uploads 등)
#      gitlab-config.tar               /etc/gitlab 전체(gitlab.rb, gitlab-secrets.json, ssl/, trusted-certs/, ssh_host_*)
#                                      + etc-ssh/ssh_host_* (sshd가 실제로 쓰는 호스트 키). 백업 tar에는 들어가지 않음(공식 문서)
#      counts.tsv / refs.tsv           백업 직전 수치·프로젝트별 HEAD (대상 검증 기준)
#      backup-meta.env                 BACKUP_ID·버전·에디션·시각·소요·SSH 지문·ci_pipeline_messages 수
#      SHA256SUMS                      위 파일 전체의 sha256
#  - 백업 위치: gitlab-backup은 gitlab.rb backup_path(기본 /var/opt/gitlab/backups)에만 씀. 실행 시 경로를 바꾸는 옵션 없음
#    (공식 문서: 실행 시 변수 DIRECTORY는 원격 업로드용). 그래서 gitlab.rb는 그대로 두고
#    backup_path가 끊어진 심볼릭 링크면 링크 대상 자리에 BACKUP_DIR을 가리키는 링크를 임시로 만들고 끝나면 지움(BACKUP_LINK_FIX)
#  - 쓰기 중지(WRITE_FREEZE=1, 컷오버 최종 백업): 공식 migrate_to_new_server 순서로 Sidekiq cron 끔 → puma 중지(새 쓰기 차단)
#    → Sidekiq 큐 0 대기 → sidekiq 중지 → 수치·HEAD·백업. 끝나면(실패해도) FREEZE_KEEP_STOPPED=0이면 다시 기동·cron 원복,
#    1이면 중지 유지(컷오버: 소스는 읽기 전용으로 남김. 롤백은 source/11-unfreeze.sh). 기본 WRITE_FREEZE=0(리허설: 운영 중 백업)
#  - EXPORT_GROUP: rsync 전송 계정(root 아님) 그룹. 묶음을 그 그룹 읽기(750/640)로 둠
#  - 승인 1회: 백업 시작 전(운영 부하·디스크 사용, 쓰기 중지 포함)
set -Eeuo pipefail
. "$(dirname "$0")/../server/lib.sh"
init_step src-10-backup
require_root
require_cmds gitlab-ctl gitlab-backup gitlab-psql gitlab-rails sha256sum tar readlink
: "${BACKUP_LINK_FIX:=1}" "${BACKUP_LINK_CLEANUP:=1}" "${BACKUP_SIZE_ESTIMATE_GB:=}"
: "${WRITE_FREEZE:=0}" "${FREEZE_KEEP_STOPPED:=0}" "${FREEZE_DRAIN_TIMEOUT:=1800}" "${EXPORT_GROUP:=}"
[ -z "$EXPORT_GROUP" ] || getent group "$EXPORT_GROUP" >/dev/null || die "EXPORT_GROUP 그룹 없음: $EXPORT_GROUP (rsync 전송 계정 그룹, README rsync 절)"
log "쓰기 중지 WRITE_FREEZE=$WRITE_FREEZE(끝나면 $( [ "$FREEZE_KEEP_STOPPED" = 1 ] && echo 중지 유지 || echo 다시 기동)), 묶음 읽기 그룹 ${EXPORT_GROUP:-없음(root 전용)}"

# ---- 사전 확인 (읽기 전용) ----
cur=$(installed_gitlab)
[ -n "$cur" ] || die "GitLab 패키지를 찾을 수 없음"
log "소스 GitLab: $cur"
[ "$cur" = "$GITLAB_SRC_EDITION $GITLAB_SRC_VERSION" ] || die "설치 버전($cur)이 env 값($GITLAB_SRC_EDITION $GITLAB_SRC_VERSION)과 다름"
{ gitlab-ctl status || true; } | sed 's/^/    /'   # 일부 서비스가 내려가 있으면 종료 코드 6
for f in /etc/gitlab/gitlab.rb /etc/gitlab/gitlab-secrets.json; do [ -s "$f" ] || die "설정 파일 없음: $f"; done

# backup_path 결정(gitlab.rb 값만 읽음, 주석이면 기본값)
bp=$(grep -E "^\s*gitlab_rails\['backup_path'\]" /etc/gitlab/gitlab.rb | tail -1 | sed -E "s/.*=\s*['\"]([^'\"]+)['\"].*/\1/" || true)
bp=${bp:-/var/opt/gitlab/backups}; bp=${bp%/}
BACKUP_DIR=${BACKUP_DIR%/}
log "gitlab.rb backup_path=$bp, BACKUP_DIR(실제 저장 위치)=$BACKUP_DIR"
LINK_MADE=""
if [ -L "$bp" ] && [ ! -e "$bp" ]; then
  lt=$(readlink "$bp"); [[ "$lt" = /* ]] || lt="$(dirname "$bp")/$lt"
  warn "backup_path $bp 가 끊어진 링크(→ $lt, 대상 없음) → 지금 상태로는 gitlab-backup create 실패(온프렘 cron 백업 실패 원인으로 추정)"
  [ "$BACKUP_LINK_FIX" = 1 ] || die "BACKUP_LINK_FIX=0: $lt 를 만들거나 링크를 고친 뒤 다시 실행"
  [ -d "$(dirname "$lt")" ] || die "링크 대상의 상위 폴더 없음: $(dirname "$lt")"
  [ -e "$lt" ] || [ -L "$lt" ] && die "$lt 가 이미 있음(끊어진 링크 판정과 모순) → 확인 필요"
  NEED_LINK="$lt"
elif [ -e "$bp" ]; then
  [ "$(readlink -f "$bp")" = "$(readlink -f "$BACKUP_DIR" 2>/dev/null || echo "$BACKUP_DIR")" ] \
    || die "backup_path($bp → $(readlink -f "$bp"))가 BACKUP_DIR($BACKUP_DIR)과 다름 → env의 BACKUP_DIR을 $(readlink -f "$bp") 로 맞출 것"
  NEED_LINK=""
else
  die "backup_path($bp)가 없음 → 확인 필요"
fi
mkdir -p "$BACKUP_DIR" "$EXPORT_DIR"

# 용량: 저장소(gitaly 실제 경로) + LFS·uploads 등 shared + DB. STRATEGY=copy는 최대 1배 추가 + 최종 tar 1배 → 약 2배 필요
repo_paths=$(gitaly_storage_paths)
log "Gitaly 저장소 경로: $(echo $repo_paths)"
data_kb=$(du -sk $repo_paths /var/opt/gitlab/gitlab-rails/uploads /var/opt/gitlab/gitlab-rails/shared 2>/dev/null \
  | awk '{s+=$1} END{print s+0}')
cache_kb=$(du -sk /var/opt/gitlab/gitlab-rails/shared/cache 2>/dev/null | awk '{print $1+0}' || echo 0)
db_bytes=$(psql_q "SELECT pg_database_size('gitlabhq_production')")
est_kb=$(( data_kb - ${cache_kb:-0} + db_bytes/1024 ))
[ -z "$BACKUP_SIZE_ESTIMATE_GB" ] || est_kb=$(( BACKUP_SIZE_ESTIMATE_GB * 1024 * 1024 ))
need_kb=$(awk -v e="$est_kb" -v r="$MIN_FREE_RATIO" 'BEGIN{printf "%d", e * r}')
free_kb=$(df -Pk "$BACKUP_DIR" | awk 'NR==2{print $4}')
exp_fs=$(df -P "$EXPORT_DIR" | awk 'NR==2{print $1}'); bk_fs=$(df -P "$BACKUP_DIR" | awk 'NR==2{print $1}')
log "예상 백업 ${est_kb}KB(≈$((est_kb/1024/1024))GiB, cache 제외) → 필요 ${need_kb}KB(×$MIN_FREE_RATIO), 여유 ${free_kb}KB(≈$((free_kb/1024/1024))GiB) @ $BACKUP_DIR"
[ "$free_kb" -ge "$need_kb" ] || die "백업 디스크 여유 부족(필요 ≈$((need_kb/1024/1024))GiB)"
[ "$exp_fs" = "$bk_fs" ] || warn "EXPORT_DIR($EXPORT_DIR)이 BACKUP_DIR과 다른 파일시스템 → mv가 복사로 바뀌어 시간·공간 추가"
# /BACKUP 공용(Nexus 이관과 같은 디스크) 확인: 이전 묶음·다른 작업 디렉터리가 있으면 경고(직렬로 실행, 끝난 묶음 삭제)
prev=$(find "$EXPORT_DIR" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*_*' 2>/dev/null || true)
[ -z "$prev" ] || warn "이전 묶음 $(echo "$prev" | wc -l)개($(du -csh $prev 2>/dev/null | tail -1 | cut -f1)) 남아 있음 → 전송·검증 끝난 묶음은 지워 공간 확보(secrets 포함): $(echo $prev | xargs -n1 basename | tr '\n' ' ')"
mp=$(df -P "$BACKUP_DIR" | awk 'NR==2{print $6}')
others=$(find "$mp" -mindepth 1 -maxdepth 1 ! -name lost+found ! -name 'gitlab-migration*' 2>/dev/null | grep -vxF -e "$mp/$(echo "${BACKUP_DIR#$mp/}" | cut -d/ -f1)" -e "$mp/$(echo "${EXPORT_DIR#$mp/}" | cut -d/ -f1)" | xargs -r -n1 basename | tr '\n' ' ' || true)
[ "$mp" = / ] || [ -z "$others" ] || warn "$mp 를 다른 디렉터리와 같이 씀: $others→ Nexus 등 다른 이관 백업과 겹치지 않게 직렬로 실행. 백업 뒤 예상 여유 ≈$(( (free_kb - need_kb) / 1024 / 1024 ))GiB"
pmsg=$(psql_q "SELECT count(*) FROM ci_pipeline_messages" 2>/dev/null || echo ERR)
log "ci_pipeline_messages ${pmsg}행 (150만 초과면 업그레이드 경로에 17.1.8 stop 필요)"
# cron 백업과 겹치면 디스크가 모자람(온프렘 /LOG/backup_gitlab.sh는 BACKUP_DIR의 *_gitlab_backup.tar를 지움)
crontab -l 2>/dev/null | grep -iE 'backup' | sed 's/^/    cron: /' || true

confirm "소스 GitLab에서 gitlab-backup create STRATEGY=copy 실행 (운영 부하·디스크 ≈$((need_kb/1024/1024))GiB 사용${NEED_LINK:+, 임시 링크 $NEED_LINK → $BACKUP_DIR 생성 후 삭제}$( [ "$WRITE_FREEZE" = 1 ] && echo ", 쓰기 중지: cron 끔·puma·sidekiq 중지 → 끝나면 $( [ "$FREEZE_KEEP_STOPPED" = 1 ] && echo '중지 유지(컷오버, 되돌리기 11-unfreeze.sh)' || echo '다시 기동')"))"

# 종료 처리(성공·실패 공통): 임시 링크 삭제, 쓰기 중지 해제(FREEZE_KEEP_STOPPED=0일 때)
LINK_MADE=""; FROZE=""
_src_exit() {
  local rc=$1
  if [ "$BACKUP_LINK_CLEANUP" = 1 ] && [ -n "$LINK_MADE" ] && [ -L "$LINK_MADE" ]; then rm -f "$LINK_MADE"; log "임시 링크 삭제: $LINK_MADE (원래 상태로 복구)"; fi
  if [ -n "$FROZE" ]; then
    if [ "$FREEZE_KEEP_STOPPED" = 1 ]; then
      warn "소스 쓰기 중지 유지(FREEZE_KEEP_STOPPED=1, rc=$rc): puma·sidekiq 중지, cron 꺼짐 → 되돌리기(롤백): source/11-unfreeze.sh"
    else src_unfreeze || warn "쓰기 중지 해제 실패 → source/11-unfreeze.sh 로 다시"; fi
  fi
  _on_exit "$rc"
}
trap '_src_exit $?' EXIT

if [ -n "$NEED_LINK" ]; then
  chown git:git "$BACKUP_DIR"; chmod 700 "$BACKUP_DIR"
  ln -s "$BACKUP_DIR" "$NEED_LINK"; LINK_MADE="$NEED_LINK"
  log "임시 링크 생성: $NEED_LINK → $BACKUP_DIR (backup_path $bp 가 이제 $BACKUP_DIR 로 이어짐)"
fi

# ---- 쓰기 중지(WRITE_FREEZE=1, 컷오버 최종 백업용) — 수치·HEAD·백업이 같은 시점이 되게 그 앞에서 ----
if [ "$WRITE_FREEZE" = 1 ]; then FROZE=1; src_freeze
else warn "WRITE_FREEZE=0: 운영 중 백업(리허설용). 백업 중 들어온 쓰기는 대상에 없고 04 수치·HEAD가 다를 수 있음"; fi

# ---- 백업 직전 수치 (같은 항목을 대상 검증에서 다시 실행해 비교) ----
d=$(mktemp_dir)
collect_counts > "$d/counts.tsv"
log "백업 직전 수치:"; sed 's/^/    /' "$d/counts.tsv"
if [ "$SNAPSHOT_REFS" = 1 ]; then
  timeout 1800 gitlab-rails runner "$REFS_RUBY" > "$d/refs.tsv"
  log "프로젝트 HEAD 기록: $(wc -l < "$d/refs.tsv")개"
fi

# ---- 백업 생성 ----
before=$(ls -1 "$BACKUP_DIR"/*_gitlab_backup.tar 2>/dev/null || true)
args=(STRATEGY=copy)
[ -n "$BACKUP_SKIP" ] && args+=("SKIP=$BACKUP_SKIP")
t0=$(date +%s)
log "gitlab-backup create ${args[*]}"
timeout 86400 gitlab-backup create "${args[@]}"
bdur=$(( $(date +%s) - t0 ))
new=$(comm -13 <(echo "$before" | sort) <(ls -1 "$BACKUP_DIR"/*_gitlab_backup.tar | sort) | tail -1)
[ -n "$new" ] || die "새 백업 파일을 찾지 못함"
BACKUP_ID=$(basename "$new" _gitlab_backup.tar)
log "백업 완료: $BACKUP_ID (${bdur}s, $(du -h "$new" | cut -f1))"
bver=$(tar -xOf "$new" backup_information.yml | awk -F': ' '/gitlab_version/{gsub(/[ "]/,"",$2); print $2}')
[ "$bver" = "$GITLAB_SRC_VERSION" ] || die "백업 안 버전($bver)이 $GITLAB_SRC_VERSION 과 다름"

# ---- 업로드 묶음 ----
out="$EXPORT_DIR/$BACKUP_ID"
mkdir -p "$out"; chmod 700 "$EXPORT_DIR" "$out"
mv "$new" "$out/"
# /etc/gitlab 전체 + sshd 호스트 키(읽기만). 비밀값이 들어 있으므로 600
cfgd=$(mktemp_dir); mkdir -p "$cfgd/etc-ssh"
cp -p /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub "$cfgd/etc-ssh/" 2>/dev/null || warn "/etc/ssh/ssh_host_* 없음"
( umask 077; tar -cf "$out/gitlab-config.tar" -C / etc/gitlab -C "$cfgd" etc-ssh )
log "설정 묶음: $(tar -tf "$out/gitlab-config.tar" | grep -vc '/$')개 파일 (/etc/gitlab 전체 + etc-ssh)"
fp() { [ -f "$1" ] && ssh-keygen -lf "$1" 2>/dev/null | awk '{print $2}' || echo -; }
fp_ssh=$(fp /etc/ssh/ssh_host_ed25519_key.pub); fp_gl=$(fp /etc/gitlab/ssh_host_ed25519_key.pub)
log "SSH ed25519 지문: /etc/ssh $fp_ssh, /etc/gitlab $fp_gl $( [ "$fp_ssh" = "$fp_gl" ] && echo '(같음)' || echo '(다름 → 대상은 SSH_HOST_KEYS로 선택)')"
cp "$d/counts.tsv" "$out/"; [ -f "$d/refs.tsv" ] && cp "$d/refs.tsv" "$out/"
cat > "$out/backup-meta.env" <<EOF
BACKUP_ID=$BACKUP_ID
GITLAB_SRC_VERSION=$GITLAB_SRC_VERSION
GITLAB_SRC_EDITION=$GITLAB_SRC_EDITION
BACKUP_CREATED=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
BACKUP_DURATION_SEC=$bdur
SRC_REPO_PATHS="$(echo $repo_paths)"
SRC_SSH_ED25519_FP=$fp_ssh
SRC_GITLAB_SSH_ED25519_FP=$fp_gl
SRC_CI_PIPELINE_MESSAGES=$pmsg
EOF
chmod 600 "$out"/*
# rsync 전송 계정(root 아님)이 읽게 그룹 읽기 권한(EXPORT_GROUP). 그 계정은 authorized_keys 강제 명령(rrsync -ro)만 실행 가능
if [ -n "$EXPORT_GROUP" ]; then
  chgrp "$EXPORT_GROUP" "$EXPORT_DIR" "$out" "$out"/*; chmod 750 "$EXPORT_DIR" "$out"; chmod 640 "$out"/*
  log "묶음 읽기 권한: 그룹 $EXPORT_GROUP (디렉터리 750, 파일 640)"
fi
( cd "$out" && sha256sum -- *_gitlab_backup.tar gitlab-config.tar counts.tsv backup-meta.env $( [ -f refs.tsv ] && echo refs.tsv ) > SHA256SUMS )
chmod 600 "$out/SHA256SUMS"
[ -z "$EXPORT_GROUP" ] || { chgrp "$EXPORT_GROUP" "$out/SHA256SUMS"; chmod 640 "$out/SHA256SUMS"; }
log "업로드 묶음: $out"; ls -l "$out" | sed 's/^/    /'
echo "$BACKUP_ID" > "$EXPORT_DIR/LATEST"; chmod 600 "$EXPORT_DIR/LATEST"
[ -z "$EXPORT_GROUP" ] || { chgrp "$EXPORT_GROUP" "$EXPORT_DIR/LATEST"; chmod 640 "$EXPORT_DIR/LATEST"; }
log "다음: TRANSFER_MODE=s3 → 20-upload.sh (aws cli가 없으면 $out 를 점프 서버로 옮겨 실행) / rsync → 대상 EC2에서 server/01r-rsync-pull.sh"
