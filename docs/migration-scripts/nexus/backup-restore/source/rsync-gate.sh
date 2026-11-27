#!/usr/bin/env bash
# rsync 전송용 SSH 강제 명령(소스 예외 변경: authorized_keys 1줄 + 이 파일·gate.env)
# - 대상 EC2 키는 이 스크립트만 실행할 수 있음. 허용 명령:
#     rsync --server --sender ...  → rrsync -ro <data dir> (읽기 전용, data dir 밖 접근 불가). nice/ionice 로 낮은 우선순위
#     nexus-status | version | filelist | nexus-stop | nexus-start (중지·기동은 GATE_ALLOW_STOP=1 일 때만)
# - authorized_keys 예 (전송 계정 = Nexus 실행 계정이면 root·새 계정 불필요):
#     from="<EC2 IP>",command="/BACKUP/nexus-migration-scripts/rsync-gate.sh",no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc ssh-ed25519 AAAA... nexus-migration
# - 설정: 같은 폴더 gate.env (gate.env.sample 참고). 기록: GATE_LOG
set -Eeuo pipefail
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/gate.env"
: "${GATE_LOG:=/BACKUP/nexus-migration/log/rsync-gate.log}" "${GATE_ALLOW_STOP:=1}" "${GATE_STATUS_URL:=http://localhost:8081/service/rest/v1/status}"
: "${GATE_RRSYNC:=/usr/share/doc/rsync/support/rrsync}" "${GATE_NICE:=nice -n 10 ionice -c2 -n7}" "${GATE_WAIT:=900}"
cmd=${SSH_ORIGINAL_COMMAND:-}
glog() { echo "$(date '+%F %T') ${SSH_CLIENT%% *} $*" >> "$GATE_LOG" 2>/dev/null || true; }
running() { pgrep -u "$(id -u)" -f 'org.sonatype.nexus.karaf.NexusMain' >/dev/null 2>&1; }
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$GATE_STATUS_URL" 2>/dev/null || true; }
case "$cmd" in
  "rsync --server --sender "*)
    glog "rsync(ro): ${cmd:0:120}"
    # rrsync 는 rsync 패키지 문서 경로에 있음 → dnf tsflags=nodocs(컨테이너·일부 클라우드 이미지)면 빠짐
    [ -f "$GATE_RRSYNC" ] || { glog "rrsync 없음: $GATE_RRSYNC"; echo "rrsync 없음($GATE_RRSYNC) → dnf reinstall rsync --setopt=tsflags= 또는 GATE_RRSYNC 지정" >&2; exit 1; }
    # rrsync 는 SSH_ORIGINAL_COMMAND 를 검사해 --sender(읽기)만, GATE_DATA_DIR 아래만 허용
    exec $GATE_NICE python3 "$GATE_RRSYNC" -ro "$GATE_DATA_DIR" ;;
  nexus-status) if running; then echo "running $(code)"; else echo stopped; fi ;;
  version) curl -sI --max-time 10 "$GATE_STATUS_URL" | tr -d '\r' | awk -F': ' 'tolower($1)=="server"{print $2}' ;;
  filelist)
    glog filelist
    cd "$GATE_DATA_DIR" && $GATE_NICE find . -type f -printf '%P\t%s\n' ;;
  nexus-stop)
    [ "$GATE_ALLOW_STOP" = 1 ] || { glog "거부: nexus-stop"; echo "stop not allowed" >&2; exit 1; }
    glog nexus-stop; bash -c "$GATE_STOP_CMD" >/dev/null 2>&1 || true
    t=0; while running || [ "$(code)" != 000 ]; do sleep 3; t=$((t+3)); [ "$t" -lt "$GATE_WAIT" ] || { echo "stop timeout" >&2; exit 1; }; done
    echo "stopped ${t}s" ;;
  nexus-start)
    [ "$GATE_ALLOW_STOP" = 1 ] || { glog "거부: nexus-start"; echo "start not allowed" >&2; exit 1; }
    glog nexus-start
    running || bash -c "$GATE_START_CMD" >/dev/null 2>&1 < /dev/null
    t=0; until [ "$(code)" = 200 ]; do sleep 5; t=$((t+5)); [ "$t" -lt "$GATE_WAIT" ] || { echo "start timeout" >&2; exit 1; }; done
    echo "started ${t}s" ;;
  *) glog "거부: ${cmd:0:120}"; echo "denied" >&2; exit 1 ;;
esac
