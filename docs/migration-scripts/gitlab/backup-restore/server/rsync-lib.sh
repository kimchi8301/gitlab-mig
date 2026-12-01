#!/usr/bin/env bash
# TRANSFER_MODE=rsync 공통(대상 EC2 → 온프렘 SSH pull). 00·01r 이 lib.sh 다음에 불러 씀
#  - 호스트 키 고정: SRC_SSH_HOSTKEY_FP(SHA256:...) 와 ssh-keyscan 결과가 같을 때만 known_hosts 작성, StrictHostKeyChecking=yes
#  - 소스 authorized_keys 강제 명령(source/rsync-gate.sh) 경유 필수
#      → 원격 경로는 GATE_EXPORT_DIR(/BACKUP/migration) 기준 상대경로, nice/ionice 는 게이트가 적용
#      → 게이트 명령: latest(LATEST 내용), list(묶음 목록·크기·완료 여부)
#  - 받는 곳: stage_path <BACKUP_ID> (= $STAGE_DIR/.mig-<BACKUP_ID>, 700/600, 소유자 root)

rsync_setup() {
  : "${SRC_SSH_USER:=gitlab-migration}" "${SRC_SSH_PORT:=22}" "${SRC_SSH_KEY:=/root/.ssh/gitlab-mig}"
  require_vars SRC_SSH_HOST SRC_SSH_HOSTKEY_FP
  require_cmds rsync ssh ssh-keyscan ssh-keygen
  [ -f "$SRC_SSH_KEY" ] || die "SSH 키 없음: $SRC_SSH_KEY (README rsync 절: ssh-keygen -t ed25519 ...)"
  local perm; perm=$(stat -c %a "$SRC_SSH_KEY")
  [ "$perm" = 600 ] || [ "$perm" = 400 ] || die "SSH 키 권한 $perm → chmod 600 $SRC_SSH_KEY"
  KH="$STATE_DIR/known_hosts.src"
  local scan fp t line; t=$(mktemp_dir)
  timeout 30 ssh-keyscan -p "$SRC_SSH_PORT" -t ed25519,ecdsa,rsa "$SRC_SSH_HOST" 2>/dev/null > "$t/scan" || true
  : > "$t/ok"
  while read -r line; do
    case "$line" in ''|'#'*) continue ;; esac   # ssh-keyscan 주석 줄(# host:port SSH-2.0-...) 제외
    fp=$(ssh-keygen -lf - <<<"$line" 2>/dev/null | awk '{print $2}' || true)
    [ "$fp" = "$SRC_SSH_HOSTKEY_FP" ] && echo "$line" >> "$t/ok"
  done < "$t/scan"
  [ -s "$t/ok" ] || die "소스 호스트 키 지문 불일치/조회 실패: $SRC_SSH_HOST:$SRC_SSH_PORT (기대 $SRC_SSH_HOSTKEY_FP). 소스에서 ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub 로 확인"
  cp "$t/ok" "$KH"; chmod 600 "$KH"
  SSH_CMD="ssh -i $SRC_SSH_KEY -p $SRC_SSH_PORT -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$KH -o ServerAliveInterval=30 -o ConnectTimeout=15"
  # -rt: 내용·수정 시각만(소유자·권한은 받지 않음) → 받은 파일은 root 소유, --chmod 로 700/600
  # --partial-dir: 끊기면 받다 만 파일을 남겨 다음 실행 때 그 부분부터 이어받음
  RSYNC_OPTS=(-rt --chmod=D700,F600 --partial-dir=.rsync-partial -e "$SSH_CMD")
  [ -n "${RSYNC_BWLIMIT:-}" ] && RSYNC_OPTS+=(--bwlimit="$RSYNC_BWLIMIT")
  return 0
}
rpath() { echo "$SRC_SSH_USER@$SRC_SSH_HOST:$1"; }
# 게이트 명령(latest|list)
gate() { timeout "${GATE_TIMEOUT:-120}" $SSH_CMD "$SRC_SSH_USER@$SRC_SSH_HOST" "$1"; }
# 원격 묶음 파일 목록. 출력: 이름<TAB>바이트 (rsync --list-only 는 게이트·rrsync -ro 에서도 허용)
remote_files() {
  timeout 300 rsync -e "$SSH_CMD" --list-only "$(rpath "$1/")" | tr -d , | awk '$1 ~ /^-/ {print $5 "\t" $2}'
}
