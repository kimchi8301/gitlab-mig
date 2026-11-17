#!/usr/bin/env bash
# 03 플러그인 (가이드 6장): 참고용 구버전 plugins/ → 이름 목록(plugins.txt) → 업데이트 센터에 없는 이름 확인
#    → Plugin Installation Manager Tool로 설치된 WAR 기준 최신판(의존성 포함)을 빈 폴더에 받기 → 홈 plugins/로 교체
# stg·prod: PLUGINS_LOCK_FILE에 dev의 plugins-lock-dev.txt를 주면 같은 버전으로 받음.
# 아웃바운드(업데이트 센터·GitHub)가 열려 있어야 함. 승인 없음(홈 plugins/는 기동 전이라 되돌리기 쉬움, 이전 것은 백업).
. "$(dirname "$0")/lib.sh"
load_env; need_root
stage_begin 03-plugins
[ -f "$STATE_DIR/02-copy-home.done" ] || die "02-copy-home 먼저 실행"
command -v python3 >/dev/null || die "python3 필요"

RP="$REF_DIR/plugins"
PT="$REF_DIR/plugins.txt"
LOCK="$REF_DIR/plugins-lock-${ENV_NAME}.txt"
TOOLS="$WORK_DIR/tools"; install -d -m 700 "$TOOLS"

# 1) 목록 만들기
if [ -n "${PLUGINS_LOCK_FILE:-}" ]; then
  [ -s "$PLUGINS_LOCK_FILE" ] || die "PLUGINS_LOCK_FILE 없음: $PLUGINS_LOCK_FILE"
  grep -vE '^\s*(#|$)' "$PLUGINS_LOCK_FILE" > "$PT.req"
  log "고정 목록 사용: $PLUGINS_LOCK_FILE ($(wc -l < "$PT.req")개, 버전 고정)"
else
  : > "$PT.src"
  for f in "$RP"/*.jpi "$RP"/*.hpi; do
    [ -e "$f" ] || continue
    [ -e "$f.disabled" ] && { log "제외(.disabled): $(basename "$f")"; continue; }
    [ -e "$f.pinned" ] && log "참고(.pinned, 고정하지 않고 최신판 사용): $(basename "$f")"
    unzip -p "$f" META-INF/MANIFEST.MF | grep -m1 '^Short-Name:' | cut -d' ' -f2 | tr -d '\r' >> "$PT.src"
  done
  sort -u "$PT.src" -o "$PT.src"
  [ -s "$PT.src" ] || die "참고용 플러그인 목록이 비어 있음: $RP"
  log "구버전 플러그인 이름 $(wc -l < "$PT.src")개"

  # 2) 업데이트 센터에 없는 이름 (사내·폐기 플러그인) 확인
  UC="$TOOLS/update-center-$JENKINS_VERSION.json"
  timeout 120 curl -fsSL -o "$UC" "${UPDATE_CENTER_URL}?version=${JENKINS_VERSION}"
  python3 -I - "$UC" "$PT.src" > "$REF_DIR/plugins-missing.txt" <<'PY'
import json, sys
uc = json.load(open(sys.argv[1], encoding="utf-8"))["plugins"]
for n in open(sys.argv[2]):
    n = n.strip()
    if n and n not in uc:
        print(n)
PY
  excl=()
  if [ -n "${PLUGINS_EXCLUDE_FILE:-}" ]; then
    [ -f "$PLUGINS_EXCLUDE_FILE" ] || die "PLUGINS_EXCLUDE_FILE 없음: $PLUGINS_EXCLUDE_FILE"
    mapfile -t excl < <(sed 's/#.*//' "$PLUGINS_EXCLUDE_FILE" | awk 'NF{print $1}')
  fi
  undecided=()
  while read -r m; do
    [ -n "$m" ] || continue
    if printf '%s\n' "${excl[@]}" | grep -qx "$m"; then log "업데이트 센터에 없음 → 제외 목록에 있음: $m"
    else undecided+=("$m"); fi
  done < "$REF_DIR/plugins-missing.txt"
  [ ${#undecided[@]} -eq 0 ] || die "업데이트 센터에 없는 플러그인: ${undecided[*]} → 대체 방법을 정하고 PLUGINS_EXCLUDE_FILE에 사유와 함께 적거나 사내 빌드판을 따로 넣을 것"

  # 3) 제외·추가 반영
  cp "$PT.src" "$PT.req"
  if [ ${#excl[@]} -gt 0 ]; then
    printf '%s\n' "${excl[@]}" > "$PT.excl"; grep -vxF -f "$PT.excl" "$PT.src" > "$PT.req" || true; rm -f "$PT.excl"
  fi
  if [ -n "${PLUGINS_EXTRA_FILE:-}" ]; then
    [ -f "$PLUGINS_EXTRA_FILE" ] || die "PLUGINS_EXTRA_FILE 없음: $PLUGINS_EXTRA_FILE"
    sed 's/#.*//' "$PLUGINS_EXTRA_FILE" | awk 'NF{print $1}' >> "$PT.req"
    log "추가 목록 반영: $PLUGINS_EXTRA_FILE"
  fi
  sort -u "$PT.req" -o "$PT.req"
fi
cp "$PT.req" "$PT"; rm -f "$PT.req" "$PT.src"
log "plugins.txt: $PT ($(wc -l < "$PT")개)"

# 인증 플러그인 확인 (2.479: 코어와 함께 갱신 필요. 빠지면 로그인 불가)
. "$REF_DIR/preflight/expected.env"
case "$SECURITY_REALM" in
  *ldap*|*LDAP*) grep -qE '^ldap(:|$)' "$PT" || die "보안 영역이 LDAP인데 plugins.txt에 ldap 없음";;
esac
case "$AUTHZ" in
  *matrix*|*Matrix*) grep -qE '^matrix-auth(:|$)' "$PT" || die "권한 방식이 matrix인데 matrix-auth 없음";;
esac

# 재실행: 같은 목록으로 이미 설치했으면 건너뜀
sum=$(sha256sum "$PT" | cut -c1-16)
if is_done 03-plugins && [ "$(cat "$STATE_DIR/03-plugins.sum" 2>/dev/null)" = "$sum" ] && [ -d "$JENKINS_HOME/plugins" ]; then
  log "같은 plugins.txt로 이미 설치됨 → 건너뜀 (FORCE=1로 다시 받기)"
  stage_end SKIP; exit 0
fi

# 4) Plugin Installation Manager Tool
PIMT="$TOOLS/jenkins-plugin-manager-${PIMT_VERSION}.jar"
if [ ! -s "$PIMT" ]; then
  timeout 300 curl -fsSL -o "$PIMT.tmp" \
    "https://github.com/jenkinsci/plugin-installation-manager-tool/releases/download/${PIMT_VERSION}/jenkins-plugin-manager-${PIMT_VERSION}.jar"
  mv "$PIMT.tmp" "$PIMT"; log "PIMT 받음: $PIMT"
fi
install -d -m 755 "$PLUGINS_NEW_DIR"
log "플러그인 받기 → $PLUGINS_NEW_DIR (WAR=$JENKINS_WAR)"
PL="$LOG_DIR/$(date +%Y%m%d-%H%M%S)-${ENV_NAME}-pimt.log"
timeout 1800 "$JAVA_BIN" -jar "$PIMT" --war "$JENKINS_WAR" --plugin-file "$PT" \
  --plugin-download-directory "$PLUGINS_NEW_DIR" --clean-download-directory --verbose \
  > "$PL" 2>&1 || { tail -30 "$PL"; die "PIMT 실패 (전체 로그 $PL)"; }
log "PIMT 로그: $PL"
got=$(find "$PLUGINS_NEW_DIR" -maxdepth 1 -name '*.jpi' | wc -l)
[ "$got" -gt 0 ] || die "받은 플러그인 없음"
log "받은 플러그인 ${got}개 (요청 $(wc -l < "$PT")개 + 의존성)"

# 5) 고정 목록(lock) 기록: stg·prod에서 PLUGINS_LOCK_FILE로 재사용
: > "$LOCK.tmp"
for f in "$PLUGINS_NEW_DIR"/*.jpi; do
  mf=$(unzip -p "$f" META-INF/MANIFEST.MF | tr -d '\r')
  printf '%s:%s\n' "$(echo "$mf" | sed -n 's/^Short-Name: //p' | head -1)" "$(echo "$mf" | sed -n 's/^Plugin-Version: //p' | head -1)" >> "$LOCK.tmp"
done
sort "$LOCK.tmp" > "$LOCK"; rm -f "$LOCK.tmp"
log "버전 고정 목록: $LOCK"

# 6) 홈 plugins/ 교체 (Jenkins 정지 상태에서). 이전 plugins/는 백업 폴더로 이동
jenkins_active && die "Jenkins 실행 중 → 정지 후 다시 실행 (systemctl stop jenkins)"
if [ -d "$JENKINS_HOME/plugins" ]; then
  install -d -m 700 "$BACKUP_DIR"
  mv "$JENKINS_HOME/plugins" "$BACKUP_DIR/plugins-prev-$(date +%Y%m%d-%H%M%S)"
  log "이전 plugins/ → $BACKUP_DIR"
fi
install -d -o jenkins -g jenkins "$JENKINS_HOME/plugins"
cp "$PLUGINS_NEW_DIR"/*.jpi "$JENKINS_HOME/plugins/"
chown -R jenkins:jenkins "$JENKINS_HOME/plugins"
log "설치: $JENKINS_HOME/plugins ($(find "$JENKINS_HOME/plugins" -maxdepth 1 -name '*.jpi' | wc -l)개)"
echo "$sum" > "$STATE_DIR/03-plugins.sum"
mark_done 03-plugins
stage_end OK
