#!/usr/bin/env bash
# 06. (DB_MODE=postgres일 때만) 3.98.1에서 H2 → PostgreSQL (nexus-db-migrator-3.98.1)
# 공식 절차(Migrating to a New Database, H2 to PostgreSQL):
#  - 같은 버전 마이그레이터를 $data-dir/db 에 두고 그 디렉터리에서 실행, Nexus 중지 상태
#  - java -jar nexus-db-migrator-*.jar --migration_type=h2_to_postgres --db_url="jdbc:postgresql://...?user=..&password=..&currentSchema=.."
#  - $data-dir/etc/fabric/nexus-store.properties (username, password, jdbcUrl) 후 기동
# - 3.70 OSS에서는 PostgreSQL이 Pro 전용이라 CE(3.77.2+)가 된 뒤 여기서 전환
# - 공식 문서는 백업에 "Admin - Backup H2 Database" 태스크를 권장. 여기서는 중지 상태 db 사본(DB_SNAPSHOT)으로 대신함
# - 주의: --db_url 에 비밀번호가 들어가 실행 중 프로세스 목록에 보임(마이그레이터 제약). 로그에는 남기지 않음
# 재실행 안전: 완료 표시가 있으면 건너뜀. 다시 돌리면 대상 스키마를 덮어씀
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 06-db-postgres
require_root
: "${DB_MODE:=h2}"
if [ "$DB_MODE" != postgres ]; then log "DB_MODE=$DB_MODE → 건너뜀"; exit 0; fi
require_vars NEXUS_ADMIN_PASS PG_JDBC_URL PG_USER PG_PASS
skip_if_done db-postgres
[ -f "$STATE_DIR/upgrade-final.done" ] || die "05-upgrade-final 먼저"
setup_nx_auth
: "${FINAL_MIGRATOR_URL:=https://download.sonatype.com/nexus/nxrm3-migrator/nexus-db-migrator-${FINAL_NEXUS_VERSION:-3.98.1-01}.jar}"
: "${MIGRATOR_HEAP:=16g}" "${MIGRATOR_DIRECT:=28672m}" "${MIGRATE_TIMEOUT:=43200}"
store="$DATA_DIR/etc/fabric/nexus-store.properties"
jar=$(fetch_verified "$FINAL_MIGRATOR_URL" "${FINAL_MIGRATOR_JAR:-}")
# 마이그레이터 3.98.1 은 Java 25로 빌드됨(Build-Jdk-Spec: 25, class 69) → 번들 Java 21로는 UnsupportedClassVersionError (로컬 확인)
# → jar 매니페스트의 Build-Jdk-Spec 이 번들 JDK보다 높으면 Rocky AppStream java-<버전>-openjdk-headless 로 실행
java=$(ls "$NEXUS_HOME"/jdk/*/*/bin/java 2>/dev/null | head -1)
[ -x "$java" ] || die "번들 JDK 없음: $NEXUS_HOME/jdk"
need=$(unzip -p "$jar" META-INF/MANIFEST.MF | tr -d '\r' | sed -n 's/^Build-Jdk-Spec: *//p' | head -1)
have=$("$java" -XshowSettings:properties -version 2>&1 | sed -n 's/^ *java.specification.version = //p' | head -1)
if [ -n "$need" ] && [ "${need%%.*}" -gt "${have%%.*}" ] 2>/dev/null; then
  java="$(install_java "${MIGRATOR_JAVA:-$need}")/bin/java"
  log "마이그레이터 Java: Build-Jdk-Spec $need > 번들 $have → OS 패키지 $("$java" -version 2>&1 | head -1)"
fi

if [ -f "$store" ] && grep -qE '^jdbcUrl=jdbc[\]?:postgresql' "$store"; then
  log "nexus-store.properties 가 이미 PostgreSQL → 기동·검증만"
else
  nexus_stop
  db_snapshot pre-postgres
  cp "$jar" "$DATA_DIR/db/"; chown "$NEXUS_USER:$NEXUS_USER" "$DATA_DIR/db/$(basename "$jar")"
  sep='?'; [[ "$PG_JDBC_URL" == *\?* ]] && sep='&'
  enc() { jq -rn --arg v "$1" '$v|@uri'; }
  url="${PG_JDBC_URL}${sep}user=$(enc "$PG_USER")&password=$(enc "$PG_PASS")"
  # 이전 시도가 대상 PG에 일부를 썼으면 마이그레이터가 "Target database has content"로 거부함(로컬 확인)
  # → 이 스크립트가 시작한 적이 있거나 FORCE=1 이면 --force=true (Nexus 전용 DB 전제. 다른 데이터가 있는 DB에 쓰지 말 것)
  pgforce=(); if [ -f "$STATE_DIR/db-postgres.started" ] || [ "$FORCE" = 1 ]; then pgforce=(--force=true); warn "재시도 → 대상 PG 내용을 지우고 다시 이관(--force=true)"; fi
  echo "$(ts)" > "$STATE_DIR/db-postgres.started"
  t1=$(date +%s)
  log "마이그레이터 실행: --migration_type=h2_to_postgres --db_url=<PG_JDBC_URL + 자격증명> ${pgforce[*]}"
  (cd "$DATA_DIR/db" && timeout "$MIGRATE_TIMEOUT" runuser -u "$NEXUS_USER" -- "$java" -Xmx"$MIGRATOR_HEAP" -Xms"$MIGRATOR_HEAP" -XX:+UseG1GC \
     -XX:MaxDirectMemorySize="$MIGRATOR_DIRECT" -jar "$(basename "$jar")" --migration_type=h2_to_postgres --db_url="$url" --yes "${pgforce[@]}") 2>&1 \
     | MASK="$PG_PASS" awk '{ while ((i = index($0, ENVIRON["MASK"])) > 0) $0 = substr($0, 1, i-1) "****" substr($0, i+length(ENVIRON["MASK"])); print }' \
     | tee "$LOG_DIR/migrator-pg-$(date +%Y%m%d-%H%M%S).log" | tail -30
  [ "${PIPESTATUS[0]}" = 0 ] || die "마이그레이터 실패"
  unset url
  rm -f "$DATA_DIR/db/$(basename "$jar")"
  log "마이그레이터 $(( $(date +%s) - t1 ))s"
  mkdir -p "$(dirname "$store")"
  esc() { printf '%s' "$1" | sed 's/[:=]/\\&/g'; }   # properties 형식: ':' '=' 앞에 역슬래시
  ( umask 077
    { echo "username=$(esc "$PG_USER")"; echo "password=$(esc "$PG_PASS")"; echo "jdbcUrl=$(esc "$PG_JDBC_URL")"
      [ -n "${PG_MAX_POOL:-}" ] && echo "advanced=maximumPoolSize\=$PG_MAX_POOL"; } > "$store" )
  chown "$NEXUS_USER:$NEXUS_USER" "$store"; chmod 600 "$store"
  log "nexus-store.properties 작성(600): $store"
fi
nexus_start_wait
accept_eula
chmod 600 "$store"   # 기동 때 Nexus가 다시 써서 권한이 바뀌는 경우 복구
wait_tasks_idle 7200
inventory_check db-postgres
mark_done db-postgres
log "PostgreSQL 전환 완료. 공식 권장: PostgreSQL에서 VACUUM(FULL, ANALYZE). H2 파일(db/nexus.mv.db)은 백업 후 정리. 다음: ./07-verify.sh"
