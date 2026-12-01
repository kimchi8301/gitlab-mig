#!/usr/bin/env bash
# [소스] TRANSFER_MODE=rsync 전송용 SSH 강제 명령 (소스 예외 변경: 전용 계정 + authorized_keys 1줄 + 이 파일·gate.env + 묶음 그룹 읽기)
#  - 대상 EC2 키는 이 스크립트만 실행할 수 있음. 허용 명령:
#      rsync --server --sender ...  → rrsync -ro <GATE_EXPORT_DIR> (읽기 전용, 묶음 디렉터리 밖 접근 불가). nice/ionice 로 낮은 우선순위
#      latest  → <GATE_EXPORT_DIR>/LATEST 내용(10-backup.sh가 마지막으로 만든 BACKUP_ID)
#      list    → 묶음 목록: <BACKUP_ID><TAB><바이트><TAB>complete|incomplete (SHA256SUMS가 있으면 complete)
#    그 밖의 명령·쓰기(rsync --server 에 --sender 없음)는 거부
#  - 백업은 운영자가 source/10-backup.sh로 만듦 → 게이트에는 GitLab 중지·기동·백업 명령이 없음
#  - 전송 계정: 전용 계정 gitlab-migration(온프렘 PermitRootLogin no → root 불가). 묶음은 10-backup.sh EXPORT_GROUP=gitlab-migration 으로 그룹 읽기(750/640)
#  - authorized_keys 예 (~gitlab-migration/.ssh/authorized_keys, 600):
#      from="<EC2 사설 IP>",command="/BACKUP/gitlab-migration-scripts/rsync-gate.sh",no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc ssh-ed25519 AAAA... gitlab-migration
#  - 설정: 같은 폴더 gate.env (gate.env.sample 참고). 기록: GATE_LOG
set -Eeuo pipefail
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/gate.env"
: "${GATE_EXPORT_DIR:=/BACKUP/migration}" "${GATE_LOG:=/var/log/gitlab-migration/rsync-gate.log}"
: "${GATE_RRSYNC:=/usr/share/doc/rsync/support/rrsync}" "${GATE_NICE:=nice -n 10 ionice -c2 -n7}"
cmd=${SSH_ORIGINAL_COMMAND:-}
glog() { echo "$(date '+%F %T') ${SSH_CLIENT%% *} $*" >> "$GATE_LOG" 2>/dev/null || true; }
case "$cmd" in
  "rsync --server --sender "*)
    glog "rsync(ro): ${cmd:0:160}"
    # rrsync 는 rsync 패키지 문서 경로에 있음 → dnf tsflags=nodocs(컨테이너·일부 클라우드 이미지)면 빠짐
    [ -f "$GATE_RRSYNC" ] || { glog "rrsync 없음: $GATE_RRSYNC"; echo "rrsync 없음($GATE_RRSYNC) → dnf reinstall rsync --setopt=tsflags= 또는 GATE_RRSYNC 지정" >&2; exit 1; }
    # rsync 3.2.3(Rocky 9.5 출시판)의 rrsync 는 perl, 3.2.4 이상은 python3 → 첫 줄(#!)의 해석기로 실행(실행 권한 없음)
    interp=$(sed -n '1s/^#![[:space:]]*//p' "$GATE_RRSYNC")
    [ -n "$interp" ] || { echo "rrsync 해석기 확인 실패" >&2; exit 1; }
    # rrsync 는 SSH_ORIGINAL_COMMAND 를 검사해 --sender(읽기)만, GATE_EXPORT_DIR 아래만 허용(.. 경로 거부)
    # shellcheck disable=SC2086
    exec $GATE_NICE $interp "$GATE_RRSYNC" -ro "$GATE_EXPORT_DIR" ;;
  latest)
    glog latest
    cat "$GATE_EXPORT_DIR/LATEST" ;;
  list)
    glog list
    for d in "$GATE_EXPORT_DIR"/*/; do
      [ -d "$d" ] || continue
      id=$(basename "$d"); [[ "$id" =~ ^[0-9]+_ ]] || continue
      printf '%s\t%s\t%s\n' "$id" "$(du -sb "$d" | cut -f1)" "$([ -f "$d/SHA256SUMS" ] && echo complete || echo incomplete)"
    done ;;
  *) glog "거부: ${cmd:0:160}"; echo "denied" >&2; exit 1 ;;
esac
