#!/usr/bin/env bash
# 01. 설치: bundle(tar.gz, 번들 Java 21) 압축 해제, nexus 사용자, 데이터 디렉터리, vmoptions, systemd 등록(기동은 03)
# 재실행 안전: 이미 풀린 버전·같은 내용의 설정은 건너뜀
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 01-install
require_root
require_cmds curl tar sha256sum systemctl cmp jq

: "${NEXUS_DOWNLOAD_URL:=https://download.sonatype.com/nexus/3/nexus-${NEXUS_VERSION}-linux-x86_64.tar.gz}"
: "${JVM_HEAP:=2703m}"
: "${JVM_MAX_DIRECT:=}"
INSTALL_DIR="$INSTALL_BASE/nexus-$NEXUS_VERSION"

# ---- 디스크 점검 ----
mkdir -p "$DATA_DIR"
if command -v mountpoint >/dev/null && ! mountpoint -q "$DATA_DIR"; then
  warn "$DATA_DIR 가 별도 마운트가 아님 → 운영은 전용 EBS 마운트 권장(가이드 2.1)"
fi
free_kb=$(df -Pk "$DATA_DIR" | awk 'NR==2{print $4}')
log "$DATA_DIR 여유 $((free_kb/1024/1024))GB"
[ "$free_kb" -gt $((4*1024*1024)) ] || die "$DATA_DIR 여유가 4GB 미만 → DB가 읽기 전용이 됨"

# ---- 사용자 ----
if id "$NEXUS_USER" >/dev/null 2>&1; then
  log "사용자 $NEXUS_USER 있음"
else
  useradd -r -m -d "/home/$NEXUS_USER" -s /bin/bash "$NEXUS_USER"
  log "사용자 $NEXUS_USER 생성"
fi

# ---- bundle ----
if [ -x "$INSTALL_DIR/bin/nexus" ]; then
  log "설치본 있음: $INSTALL_DIR (건너뜀)"
else
  tarball="${NEXUS_TARBALL:-}"
  if [ -z "$tarball" ]; then
    tarball="$WORK_DIR/$(basename "$NEXUS_DOWNLOAD_URL")"
    if [ ! -f "$tarball" ]; then
      log "다운로드: $NEXUS_DOWNLOAD_URL"
      timeout 3600 curl -fSL --retry 3 -o "$tarball.part" "$NEXUS_DOWNLOAD_URL"
      mv "$tarball.part" "$tarball"
    fi
  fi
  [ -f "$tarball" ] || die "tar.gz 없음: $tarball"
  # 체크섬: 공식 .sha256 (오프라인이면 NEXUS_SHA256 지정)
  want="${NEXUS_SHA256:-}"
  [ -n "$want" ] || want=$(timeout 60 curl -fsSL "$NEXUS_DOWNLOAD_URL.sha256" | awk '{print $1}') || true
  have=$(sha256sum "$tarball" | awk '{print $1}')
  if [ -n "$want" ]; then
    [ "$want" = "$have" ] || die "sha256 불일치: 기대 $want, 실제 $have"
    log "sha256 일치: $have"
  else
    warn "sha256 확인 불가(NEXUS_SHA256 미지정, 체크섬 다운로드 실패). 실제 $have"
  fi
  ex=$(mktemp_dir)
  timeout 900 tar xzf "$tarball" -C "$ex"
  [ -d "$ex/nexus-$NEXUS_VERSION" ] || die "tar.gz 안에 nexus-$NEXUS_VERSION 디렉터리 없음"
  mkdir -p "$INSTALL_BASE"
  mv "$ex/nexus-$NEXUS_VERSION" "$INSTALL_DIR"
  cp -n "$INSTALL_DIR/bin/nexus.vmoptions" "$INSTALL_DIR/bin/nexus.vmoptions.orig"
  log "압축 해제: $INSTALL_DIR"
fi
ln -sfn "$INSTALL_DIR" "$NEXUS_HOME"
chown -R root:root "$INSTALL_DIR"

# ---- 데이터 디렉터리 ----
mkdir -p "$DATA_DIR"/{etc,log,tmp}
chown -R "$NEXUS_USER:$NEXUS_USER" "$DATA_DIR"
chmod 750 "$DATA_DIR"

# ---- vmoptions (원본 .orig 기준으로 매번 다시 생성 → 재실행해도 같은 결과) ----
vm="$INSTALL_DIR/bin/nexus.vmoptions"
new=$(mktemp_dir)/nexus.vmoptions
sed -e "s|^-Xms.*|-Xms$JVM_HEAP|" -e "s|^-Xmx.*|-Xmx$JVM_HEAP|" \
    -e "s|^-XX:LogFile=.*|-XX:LogFile=$DATA_DIR/log/jvm.log|" \
    -e "s|^-Dkaraf.data=.*|-Dkaraf.data=$DATA_DIR|" \
    -e "s|^-Dkaraf.log=.*|-Dkaraf.log=$DATA_DIR/log|" \
    -e "s|^-Djava.io.tmpdir=.*|-Djava.io.tmpdir=$DATA_DIR/tmp|" \
    "$INSTALL_DIR/bin/nexus.vmoptions.orig" > "$new"
if [ -n "$JVM_MAX_DIRECT" ]; then
  sed -i "/^-Xmx/a -XX:MaxDirectMemorySize=$JVM_MAX_DIRECT" "$new"
fi
if cmp -s "$new" "$vm"; then log "vmoptions 변경 없음"; else cp "$new" "$vm"; log "vmoptions 갱신 (heap $JVM_HEAP, data $DATA_DIR)"; fi
grep -E '^-(Xms|Xmx|XX:MaxDirect|Dkaraf.data|Djava.io.tmpdir)' "$vm" | sed 's/^/  /'

# ---- nexus.properties (data dir 쪽) ----
props="$DATA_DIR/etc/nexus.properties"
[ -f "$props" ] || { printf '# 사용자 설정 (01-install 생성)\n' > "$props"; chown "$NEXUS_USER:$NEXUS_USER" "$props"; }
if grep -q '^application-port=' "$props"; then
  sed -i "s/^application-port=.*/application-port=$NEXUS_PORT/" "$props"
else
  echo "application-port=$NEXUS_PORT" >> "$props"
fi

# ---- systemd ----
unit=/etc/systemd/system/nexus.service
want_unit=$(cat <<EOF
[Unit]
Description=nexus service
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
Type=forking
LimitNOFILE=65536
ExecStart=$NEXUS_HOME/bin/nexus start
ExecStop=$NEXUS_HOME/bin/nexus stop
PIDFile=$DATA_DIR/nexus.pid
User=$NEXUS_USER
UMask=0027
Restart=on-abort
TimeoutStartSec=120
TimeoutStopSec=300

[Install]
WantedBy=multi-user.target
EOF
)
if [ -f "$unit" ] && [ "$(cat "$unit")" = "$want_unit" ]; then
  log "systemd 단위 변경 없음"
else
  echo "$want_unit" > "$unit"
  systemctl daemon-reload
  log "systemd 단위 작성: $unit"
fi
systemctl enable nexus.service >/dev/null 2>&1
log "systemd enable 완료 (기동은 03-start-init)"
mark_done 01-install
