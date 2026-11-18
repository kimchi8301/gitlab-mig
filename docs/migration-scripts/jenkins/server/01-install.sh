#!/usr/bin/env bash
# 01 설치 (가이드 4.1): 고정 uid/gid jenkins 계정 → Java 21 → Jenkins 저장소·키 → jenkins-<버전> 고정 설치
#    → 자동 기동 해제 → systemd override (RequiresMountsFor, JENKINS_HOME, JAVA_OPTS) → fstab(선택)
# 골든 AMI 빌드 단계로도 그대로 쓸 수 있음. 재실행 안전(이미 된 항목은 건너뜀). 승인 없음.
. "$(dirname "$0")/lib.sh"
load_env; need_root
stage_begin 01-install
require_vars JENKINS_UID JENKINS_GID JENKINS_VERSION JAVA_HEAP

# 1) 고정 uid/gid 계정 (패키지보다 먼저 만들어야 RPM이 그 번호를 씀)
if getent group jenkins >/dev/null; then
  [ "$(getent group jenkins | cut -d: -f3)" = "$JENKINS_GID" ] || die "jenkins 그룹 gid 불일치: $(getent group jenkins)"
else
  groupadd -g "$JENKINS_GID" jenkins; log "그룹 생성 jenkins gid=$JENKINS_GID"
fi
if id jenkins >/dev/null 2>&1; then
  [ "$(id -u jenkins)" = "$JENKINS_UID" ] || die "jenkins 계정 uid 불일치: $(id jenkins)"
else
  useradd -u "$JENKINS_UID" -g jenkins -d "$JENKINS_HOME" -M -s /bin/false jenkins; log "계정 생성 jenkins uid=$JENKINS_UID"
fi

# 2) 패키지: Java 21 + 이관 도구
pkgs=(fontconfig java-21-openjdk rsync unzip tar openssh-clients git-core)  # git-core: "Pipeline script from SCM" job이 컨트롤러에서 git을 실행함 (통합 테스트 D1)
need=(); for p in "${pkgs[@]}"; do rpm -q "$p" >/dev/null 2>&1 || need+=("$p"); done
if [ ${#need[@]} -gt 0 ]; then log "dnf install ${need[*]}"; timeout 900 dnf -y install "${need[@]}"; fi
"$JAVA_BIN" -version 2>&1 | head -1 | grep -q '"21' || die "Java 21 아님: $JAVA_BIN"
log "Java: $("$JAVA_BIN" -version 2>&1 | head -1)"

# 3) Jenkins 저장소 (rpm-stable, 2.541부터 통합 저장소·새 키)
REPO=/etc/yum.repos.d/jenkins.repo
if [ ! -s "$REPO" ]; then
  timeout 60 curl -fsSL -o "$REPO" "$JENKINS_REPO_URL"
  log "저장소 파일 설치: $REPO"
fi
key=$(sed -n 's/^gpgkey=//p' "$REPO" | head -1)
if [ -n "$key" ] && ! rpm -q gpg-pubkey --qf '%{SUMMARY}\n' 2>/dev/null | grep -qi jenkins; then
  timeout 60 rpm --import "$key"; log "서명 키 가져옴: $key"
fi

# 4) Jenkins 버전 고정 설치. 다른 버전이 이미 있으면 바꾸지 않고 중단(업·다운그레이드는 사람 판단)
cur=""; rpm -q jenkins >/dev/null 2>&1 && cur=$(rpm -q --qf '%{VERSION}' jenkins)
if [ "$cur" = "$JENKINS_VERSION" ]; then
  log "jenkins-$cur 이미 설치됨"
elif [ -n "$cur" ]; then
  die "다른 버전 설치됨: jenkins-$cur (기대 $JENKINS_VERSION)"
else
  timeout 900 dnf -y --disableexcludes=jenkins install "jenkins-$JENKINS_VERSION"
  log "설치: $(rpm -q jenkins)"
fi
# dnf update로 버전이 바뀌지 않게 저장소에서 jenkins 제외 (설치·변경은 --disableexcludes=jenkins로만)
grep -q '^excludepkgs=jenkins' "$REPO" || { sed -i '/^\[jenkins\]/a excludepkgs=jenkins' "$REPO"; log "jenkins.repo에 excludepkgs=jenkins 추가"; }
[ -f "$JENKINS_WAR" ] || die "WAR 없음: $JENKINS_WAR"

# 5) 자동 기동 해제 (첫 기동은 04 절차로만)
if systemctl is-enabled --quiet jenkins 2>/dev/null; then systemctl disable jenkins; log "jenkins 자동 기동 해제"; fi
if jenkins_active && [ ! -f "$STATE_DIR/04-first-start.done" ]; then
  warn "04 이전인데 jenkins가 실행 중 → 정지"; stop_jenkins
fi

# 6) systemd override. 이 파일은 셸 변수를 풀지 않음 → 값을 여기서 채워 씀. 비밀값 넣지 않음
OV=/etc/systemd/system/jenkins.service.d/override.conf
install -d /etc/systemd/system/jenkins.service.d
tmp=$(mktemp)
{
  echo "# 01-install.sh가 생성 ($ENV_NAME). 수동 수정 시 다음 실행에서 덮어씀"
  echo "[Unit]"
  echo "RequiresMountsFor=$JENKINS_HOME"
  echo "[Service]"
  echo "Environment=\"JENKINS_HOME=$JENKINS_HOME\""
  echo "Environment=\"JAVA_HOME=$(dirname "$(dirname "$JAVA_BIN")")\""
  echo "Environment=\"JENKINS_JAVA_CMD=$JAVA_BIN\""
  echo "Environment=\"JENKINS_PORT=$JENKINS_PORT\""
  [ -n "$JENKINS_PREFIX" ] && echo "Environment=\"JENKINS_PREFIX=$JENKINS_PREFIX\""
  echo "Environment=\"JAVA_OPTS=-Djava.awt.headless=true -Xmx$JAVA_HEAP\""
  echo "TimeoutStartSec=${JENKINS_START_TIMEOUT:-900}"
} > "$tmp"
if [ "$(cat "$tmp")" != "$(cat "$OV" 2>/dev/null)" ]; then
  install -m 644 "$tmp" "$OV"; systemctl daemon-reload; log "systemd override 갱신: $OV"
else
  log "systemd override 변경 없음"
fi
rm -f "$tmp"

# 7) 홈 볼륨 fstab (레이블, nofail). 볼륨 포맷·연결은 AWS 작업(가이드 3장)
if [ -n "${HOME_FS_LABEL:-}" ]; then
  if ! grep -q "LABEL=$HOME_FS_LABEL " /etc/fstab; then
    echo "LABEL=$HOME_FS_LABEL $JENKINS_HOME xfs defaults,nofail 0 2" >> /etc/fstab
    systemctl daemon-reload; log "fstab 등록: LABEL=$HOME_FS_LABEL → $JENKINS_HOME"
  fi
  if ! findmnt -n "$JENKINS_HOME" >/dev/null && blkid -L "$HOME_FS_LABEL" >/dev/null 2>&1; then
    install -d "$JENKINS_HOME"; mount "$JENKINS_HOME" && log "홈 볼륨 마운트"
  fi
fi
install -d -o jenkins -g jenkins -m 755 "$JENKINS_HOME"
check_home_mount

# 8) 이미지 테스트 항목 (가이드 4.2)
log "점검: $(id jenkins) / $(rpm -q jenkins) / enabled=$(systemctl is-enabled jenkins 2>/dev/null || true)"
[ "$(systemctl is-enabled jenkins 2>/dev/null || true)" = disabled ] || die "jenkins가 disabled 상태가 아님"
mark_done 01-install
stage_end OK
