#!/usr/bin/env bash
# 03. 기동·초기화: systemd 기동(첫 기동 전 승인) → 기동 로그 확인 → CE 라이선스(EULA) 동의 → admin 비밀번호 변경
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 03-start-init
require_root
require_vars TGT_ADMIN_PASS
: "${START_TIMEOUT:=600}"

if ! is_done 03-first-start; then
  log "설치 설정 확인:"
  log "  설치본 $(readlink -f "$NEXUS_HOME"), data $DATA_DIR, DB_MODE=$(cat "$STATE_DIR/db-mode" 2>/dev/null || echo '?'), port $NEXUS_PORT"
  grep -E '^-(Xms|Xmx|XX:MaxDirect|Dkaraf.data)' "$NEXUS_HOME/bin/nexus.vmoptions" | sed 's/^/  /'
  [ ! -f "$DATA_DIR/etc/fabric/nexus-store.properties" ] || log "  nexus-store.properties: $(grep '^jdbcUrl' "$DATA_DIR/etc/fabric/nexus-store.properties")"
  confirm "첫 기동: 위 설정으로 DB 스키마·데이터 디렉터리가 초기화됨 (이후 DB 종류 변경 불가)"
fi

if systemctl is-active --quiet nexus; then
  log "nexus 이미 실행 중"
else
  log "systemctl start nexus"
  systemctl start nexus
fi

log "기동 대기 (최대 ${START_TIMEOUT}s)"
t=0
until tgt_writable; do
  sleep 5; t=$((t+5))
  systemctl is-active --quiet nexus || { journalctl -u nexus --no-pager -n 30 || true; tail -50 "$DATA_DIR/log/nexus.log" 2>/dev/null || true; die "nexus 서비스가 멈춤"; }
  [ "$t" -lt "$START_TIMEOUT" ] || { tail -50 "$DATA_DIR/log/nexus.log" || true; die "기동 시간 초과"; }
done
started=$(grep -m1 'Started Sonatype Nexus' "$DATA_DIR/log/nexus.log" || true)
[ -n "$started" ] || die "nexus.log에 'Started Sonatype Nexus' 없음"
log "기동 확인: ${started##*Started}"
mark_done 03-first-start
# Nexus가 기동 때 nexus-store.properties를 다시 씀(권한 644) → 비밀번호가 있으면 600으로 복구
st="$DATA_DIR/etc/fabric/nexus-store.properties"
if [ -f "$st" ] && grep -q '^password=' "$st"; then chmod 600 "$st"; log "nexus-store.properties 권한 600 복구"; fi

# ---- admin 인증 결정: 새 비밀번호가 이미 되면 그대로, 아니면 초기 admin.password ----
setup_tgt_auth
code=$(tgt_curl -o /dev/null -w '%{http_code}' "$TGT_URL/service/rest/v1/system/eula")
if [ "$code" = 401 ]; then
  [ -f "$DATA_DIR/admin.password" ] || die "admin 인증 실패, 초기 admin.password도 없음 → 비밀번호 확인 필요"
  INIT_AUTH_FILE=$(_curl_auth_file admin "$(cat "$DATA_DIR/admin.password")")
  AUTH_FILE=$INIT_AUTH_FILE; need_pw_change=1
  log "초기 admin.password로 인증"
else
  AUTH_FILE=$TGT_AUTH_FILE; need_pw_change=0
fi
acurl() { curl "${_CURL_OPTS[@]}" --max-time 60 -K "$AUTH_FILE" "$@"; }

# ---- CE 라이선스 동의 (3.77.0+) ----
eula=$(acurl --fail "$TGT_URL/service/rest/v1/system/eula")
if [ "$(echo "$eula" | jq -r '.accepted')" = true ]; then
  log "EULA 이미 동의됨"
else
  confirm_note="CE 라이선스(EULA) 동의"
  log "$confirm_note 진행 (가이드 1.2, 동의 전에는 API가 403)"
  echo "$eula" | jq '.accepted = true' | acurl --fail -X POST -H 'Content-Type: application/json' --data-binary @- "$TGT_URL/service/rest/v1/system/eula" -o /dev/null
  [ "$(acurl --fail "$TGT_URL/service/rest/v1/system/eula" | jq -r '.accepted')" = true ] || die "EULA 동의 반영 안 됨"
  log "EULA 동의 완료"
fi

# ---- admin 비밀번호 변경 ----
if [ "$need_pw_change" = 1 ]; then
  printf '%s' "$TGT_ADMIN_PASS" | acurl --fail -X PUT -H 'Content-Type: text/plain' --data-binary @- \
    "$TGT_URL/service/rest/v1/security/users/admin/change-password" -o /dev/null
  [ "$(tgt_curl -o /dev/null -w '%{http_code}' "$TGT_URL/service/rest/v1/system/eula")" = 200 ] || die "새 admin 비밀번호로 인증 실패"
  log "admin 비밀번호 변경 완료"
else
  log "admin 비밀번호 이미 변경됨"
fi
[ ! -f "$DATA_DIR/admin.password" ] || { rm -f "$DATA_DIR/admin.password"; log "초기 admin.password 파일 삭제"; }

log "상태: $(tgt_curl -s "$TGT_URL/service/rest/v1/status/check" | jq -c 'with_entries(select(.value.healthy==false))|keys' 2>/dev/null || echo '?') (비정상 항목)"
mark_done 03-start-init
