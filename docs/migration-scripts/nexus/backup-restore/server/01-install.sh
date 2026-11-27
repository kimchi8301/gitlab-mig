#!/usr/bin/env bash
# 01. 설치: 소스와 같은 버전(3.18.1) tarball + Java 8 + nexus 사용자 + data dir + systemd 등록 (기동은 02)
# - 복원은 "같은 버전 설치본 + 소스 data dir"이면 됨 → 이 단계가 설치의 전부
# 재실행 안전: 사용자·설치본은 있으면 건너뜀, vmoptions·unit은 같은 내용으로 다시 씀
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 01-install
require_root
require_cmds curl tar sha1sum sha256sum systemctl
: "${SRC_NEXUS_VERSION:=3.18.1-01}"
: "${SRC_NEXUS_URL:=https://download.sonatype.com/nexus/3/nexus-$SRC_NEXUS_VERSION-unix.tar.gz}"

if id "$NEXUS_USER" >/dev/null 2>&1; then log "사용자 $NEXUS_USER 있음"
else useradd -r -m -d "/home/$NEXUS_USER" -s /bin/bash "$NEXUS_USER"; log "사용자 $NEXUS_USER 생성"; fi
mkdir -p "$DATA_DIR"; chown "$NEXUS_USER:$NEXUS_USER" "$DATA_DIR"; chmod 750 "$DATA_DIR"

if [ -f "$STATE_DIR/restore.done" ]; then
  log "복원 이후 단계임 → 설치본·링크는 그대로 둠(현재 $(readlink -f "$NEXUS_HOME"))"
else
  install_nexus "$SRC_NEXUS_VERSION" "$SRC_NEXUS_URL" "${SRC_NEXUS_TARBALL:-}" 8
fi
"$(awk -F= '/^INSTALL4J_JAVA_HOME_OVERRIDE=/{print $2}' /etc/sysconfig/nexus 2>/dev/null || true)/bin/java" -version 2>&1 | head -1 | sed 's/^/  java: /' || true
log "systemd: $(systemctl is-enabled nexus) (기동 안 함). 다음: ./02-restore.sh"
