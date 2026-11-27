#!/usr/bin/env bash
# TRANSFER_MODE=rsync 공통(대상 EC2 → 온프렘 SSH pull). 01r·01s·00 이 lib.sh 다음에 불러 씀
#  - 호스트 키 고정: SRC_SSH_HOSTKEY_FP(SHA256:...) 와 ssh-keyscan 결과가 같을 때만 known_hosts 작성, StrictHostKeyChecking=yes
#  - SRC_SSH_GATE=1(기본): 소스 authorized_keys 강제 명령(source/rsync-gate.sh, rrsync -ro) 경유
#      → 원격 경로는 data dir 기준 상대경로, nice/ionice 는 게이트가 적용(--rsync-path 는 강제 명령에 막힘)
#    SRC_SSH_GATE=0: 강제 명령 없는 키(비권장) → 절대경로 + --rsync-path='nice -n 10 ionice -c2 -n7 rsync'
#  - 받는 곳: RSYNC_DEST(기본 $DATA_DIR). 다른 곳이면 02가 로컬 복사

rsync_setup() {
  : "${SRC_SSH_PORT:=22}" "${SRC_SSH_GATE:=1}" "${RSYNC_DEST:=$DATA_DIR}" "${RSYNC_WORK:=/data/nexus-rsync-work}"
  : "${RSYNC_EXCLUDES:=tmp cache log backup-export lock port}" "${RSYNC_DELETE:=1}" "${RSYNC_PARALLEL:=4}"
  require_vars SRC_SSH_HOST SRC_SSH_USER SRC_SSH_KEY SRC_SSH_HOSTKEY_FP
  [ "$SRC_SSH_GATE" = 1 ] || require_vars SRC_DATA_DIR
  require_cmds rsync ssh ssh-keyscan ssh-keygen
  [ -f "$SRC_SSH_KEY" ] || die "SSH 키 없음: $SRC_SSH_KEY"
  local perm; perm=$(stat -c %a "$SRC_SSH_KEY")
  [ "$perm" = 600 ] || [ "$perm" = 400 ] || die "SSH 키 권한 $perm → chmod 600 $SRC_SSH_KEY"
  mkdir -p "$RSYNC_WORK" "$RSYNC_DEST"; chmod 700 "$RSYNC_WORK"
  KH="$STATE_DIR/known_hosts.src"
  local scan fp t; t=$(mktemp_dir)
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
  RSYNC_OPTS=(-aHAX --numeric-ids --partial-dir=.rsync-partial --stats -e "$SSH_CMD")
  [ -n "${RSYNC_BWLIMIT:-}" ] && RSYNC_OPTS+=(--bwlimit="$RSYNC_BWLIMIT")
  [ "$SRC_SSH_GATE" = 1 ] || RSYNC_OPTS+=(--rsync-path="${RSYNC_REMOTE_PATH:-nice -n 10 ionice -c2 -n7 rsync}")
  RSYNC_EX=(); local e; for e in $RSYNC_EXCLUDES; do RSYNC_EX+=(--exclude="/$e"); done
  RSYNC_EX+=(--exclude='/blobs/*/content/tmp/')
}
# 원격 경로: 게이트면 data dir 기준 상대, 아니면 절대
rpath() { if [ "$SRC_SSH_GATE" = 1 ]; then echo "$SRC_SSH_USER@$SRC_SSH_HOST:${1}"; else echo "$SRC_SSH_USER@$SRC_SSH_HOST:$SRC_DATA_DIR/${1}"; fi; }
# 게이트 명령(nexus-stop|nexus-start|nexus-status|version|filelist). 게이트 없으면 SRC_REMOTE_CMDS 미지원
gate() { [ "$SRC_SSH_GATE" = 1 ] || die "게이트 없이 원격 명령 불가(SRC_SSH_GATE=0) → 소스에서 직접 중지·기동, SRC_REMOTE_STOP=0"; timeout "${GATE_TIMEOUT:-900}" $SSH_CMD "$SRC_SSH_USER@$SRC_SSH_HOST" "$1"; }

# rsync 한 번 실행 + 통계 요약 로그. $1=원격 상대경로 $2=로컬 경로 [나머지=추가 옵션]
rsync_pull() {
  local src=$1 dst=$2 out rc; shift 2
  out=$(mktemp "$WORK_DIR/rsync.XXXXXX")
  set +e
  timeout "${RSYNC_TIMEOUT:-86400}" rsync "${RSYNC_OPTS[@]}" "$@" "$(rpath "$src")" "$dst" > "$out" 2>&1; rc=$?
  set -e
  grep -E '^(Number of regular files transferred|Total transferred file size|Literal data|Matched data|Number of deleted files)' "$out" | sed "s|^|  [$src] |" || true
  [ "$rc" = 0 ] || { grep -vE '^(Number|Total|Literal|Matched|File list|sent|total size|$)' "$out" | tail -5 | sed 's/^/  /' >&2; rm -f "$out"; return "$rc"; }
  rm -f "$out"
}

# 파일 목록 필터(제외 경로·partial 디렉터리 제거). 입력: 경로\t크기
filter_list() {
  local re="^(" e sep=""; for e in $RSYNC_EXCLUDES; do re+="$sep$e"; sep="|"; done; re+=")(/|$)"
  awk -F'\t' -v re="$re" '$1 !~ re && $1 !~ /(^|\/)\.rsync-partial(\/|$)/ && $1 !~ /^blobs\/[^\/]+\/content\/tmp\//' | LC_ALL=C sort
}
local_list() { (cd "$1" && find . -type f -printf '%P\t%s\n') | filter_list; }
