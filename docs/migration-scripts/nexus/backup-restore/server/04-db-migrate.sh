#!/usr/bin/env bash
# 04. DB 마이그레이션: OrientDB → H2 (3.70.5, nexus-db-migrator-3.70.5)
# 공식 절차(Migrating to a New Database):
#  1) "Admin - Export databases for backup" 태스크로 .bak(component·config·security) 생성
#  2) Nexus 중지 → .bak 있는 곳에서 java -jar nexus-db-migrator-*.jar --migration_type=h2
#  3) 생성된 nexus.mv.db 를 $data-dir/db 로 복사 → etc/nexus.properties 에 nexus.datastore.enabled=true
#  4) 기동 → 자동 재색인(Rebuild browse/search) 끝날 때까지 재시작 금지
# - Java 8 또는 11(OpenJDK)로 실행. 11이면 --add-exports java.base/sun.nio.ch=ALL-UNNAMED
# - PostgreSQL은 3.70 OSS에서 Pro 전용 → 여기서는 항상 H2, PostgreSQL은 3.98.1에서(06)
# - 원래 OrientDB(db/component 등)는 그대로 남음 → 되돌리기: nexus.datastore.enabled 줄 삭제 후 재기동
# 재실행 안전: 완료 표시가 있으면 건너뜀. 마이그레이터를 다시 돌리면 대상 H2를 덮어씀
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 04-db-migrate
require_root
require_vars NEXUS_ADMIN_PASS
skip_if_done db-h2
[ -f "$STATE_DIR/upgrade-mid.done" ] || die "03-upgrade-mid 먼저"
setup_nx_auth
: "${MID_JAVA:=8}" "${MIGRATOR_HEAP:=16g}" "${MIGRATOR_DIRECT:=28672m}" "${MIGRATE_TIMEOUT:=43200}"
: "${MIGRATOR_URL:=https://download.sonatype.com/nexus/nxrm3-migrator/nexus-db-migrator-3.70.5-02.jar}"
: "${MIGRATE_WORK:=$DATA_DIR-migrate}"   # nexus 사용자가 쓸 수 있어야 함(RESTORE_WORK는 root 700)
props="$DATA_DIR/etc/nexus.properties"
if grep -q "^nexus.datastore.enabled=true" "$props" && [ -s "$DATA_DIR/db/nexus.mv.db" ]; then
  log "H2 전환이 이미 반영됨 → 기동·검증만 함"
  [ "$(http_code "$NX_URL/service/rest/v1/status/writable")" = 200 ] || nexus_start_wait
  wait_tasks_idle 7200; inventory_check db-h2; mark_done db-h2; exit 0
fi

jar=$(fetch_verified "$MIGRATOR_URL" "${MIGRATOR_JAR:-}")
java_home=$(awk -F= '/^INSTALL4J_JAVA_HOME_OVERRIDE=/{print $2}' /etc/sysconfig/nexus)
[ -x "$java_home/bin/java" ] || die "3.70 Java 없음(/etc/sysconfig/nexus)"
log "마이그레이터 Java: $("$java_home/bin/java" -version 2>&1 | head -1)"

# 디스크: db 3배(최소 10GB) 권장
dbk=$(du -sk "$DATA_DIR/db" | cut -f1); mkdir -p "$MIGRATE_WORK"
free=$(df -Pk "$MIGRATE_WORK" | awk 'NR==2{print $4}')
log "db $((dbk/1024))MB, 작업 디스크 여유 $((free/1024))MB (권장 db×3, 최소 10GB)"
[ "$free" -gt $((dbk*3)) ] || die "마이그레이션 디스크 부족"

# 1) DB 내보내기 (기동 상태)
[ "$(http_code "$NX_URL/service/rest/v1/status/writable")" = 200 ] || nexus_start_wait
E="$MIGRATE_WORK/export"; rm -rf "$E"; mkdir -p "$E"; chown "$NEXUS_USER:$NEXUS_USER" "$MIGRATE_WORK" "$E"; chmod 750 "$MIGRATE_WORK"
t0=$(date +%s)
run_task db.backup migration-tgt-db-export "$(jq -cn --arg l "$E" '{location:$l}')" 7200
ls -l "$E" | sed 's/^/  /'
for k in component config security; do ls "$E/$k"-*.bak >/dev/null 2>&1 || die "$k-*.bak 없음"; done
log "내보내기 $(( $(date +%s) - t0 ))s"

# 2) 중지 → 마이그레이터
nexus_stop
cp "$jar" "$E/"; chown "$NEXUS_USER:$NEXUS_USER" "$E/$(basename "$jar")"
jopts=(-Xmx"$MIGRATOR_HEAP" -Xms"$MIGRATOR_HEAP" -XX:+UseG1GC -XX:MaxDirectMemorySize="$MIGRATOR_DIRECT")
[ "$MID_JAVA" = 11 ] && jopts+=(--add-exports java.base/sun.nio.ch=ALL-UNNAMED)
t1=$(date +%s)
log "마이그레이터 실행: java ${jopts[*]} -jar $(basename "$jar") --migration_type=h2 --yes"
(cd "$E" && timeout "$MIGRATE_TIMEOUT" runuser -u "$NEXUS_USER" -- "$java_home/bin/java" "${jopts[@]}" -jar "$(basename "$jar")" --migration_type=h2 --yes) 2>&1 \
  | tee "$LOG_DIR/migrator-h2-$(date +%Y%m%d-%H%M%S).log" | tail -40
[ "${PIPESTATUS[0]}" = 0 ] || die "마이그레이터 실패"
[ -s "$E/nexus.mv.db" ] || die "nexus.mv.db 가 생기지 않음"
log "마이그레이터 $(( $(date +%s) - t1 ))s, nexus.mv.db $(du -h "$E/nexus.mv.db" | cut -f1)"

# 3) 배치 + 설정
cp "$E/nexus.mv.db" "$DATA_DIR/db/nexus.mv.db"; chown "$NEXUS_USER:$NEXUS_USER" "$DATA_DIR/db/nexus.mv.db"
set_prop "$props" nexus.datastore.enabled true; chown "$NEXUS_USER:$NEXUS_USER" "$props"
log "nexus.properties: nexus.datastore.enabled=true"

# 4) 기동 + 재색인 완료 대기 + 수치 비교
nexus_start_wait
wait_tasks_idle 7200
inventory_check db-h2
rm -f "$E/$(basename "$jar")"
mark_done db-h2
log "DB 마이그레이션 완료. OrientDB 파일(db/component·config·security)은 되돌리기용으로 남김. 다음: ./05-upgrade-final.sh"
