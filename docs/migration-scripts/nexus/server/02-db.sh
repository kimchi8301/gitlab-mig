#!/usr/bin/env bash
# 02. DB 설정: DB_MODE=h2(내장, 설정 없음) | postgres(외부 RDS 연결용 nexus-store.properties 작성)
# 첫 기동 뒤에는 DB 종류를 바꾸지 못하게 막음(데이터가 이미 그 DB에 있음)
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 02-db
require_root

store="$DATA_DIR/etc/fabric/nexus-store.properties"
marker="$STATE_DIR/db-mode"
if [ -f "$marker" ] && [ "$(cat "$marker")" != "$DB_MODE" ] && [ -f "$STATE_DIR/03-start-init.done" ]; then
  die "이미 DB_MODE=$(cat "$marker")로 기동됨 → $DB_MODE 로 바꾸려면 데이터 이전 절차 필요(스크립트 범위 밖)"
fi

case "$DB_MODE" in
  h2)
    # 첫 기동 때 Nexus가 H2용 nexus-store.properties(jdbc:h2)를 직접 만듦 → postgres 설정일 때만 막음
    if [ -f "$store" ] && grep -q 'postgresql' "$store"; then
      die "$store 에 PostgreSQL 설정이 있음 → h2로 쓰려면 파일을 검토 후 직접 치울 것"
    fi
    log "H2(내장) 사용: 별도 설정 없음. 백업은 H2 백업 태스크 + EBS 스냅샷(가이드 1.3)"
    ;;
  postgres)
    require_vars PG_JDBC_URL PG_USER PG_PASS
    [[ "$PG_JDBC_URL" == jdbc:postgresql://* ]] || die "PG_JDBC_URL 형식 오류: $PG_JDBC_URL"
    hostport=${PG_JDBC_URL#jdbc:postgresql://}; hostport=${hostport%%/*}
    host=${hostport%%:*}; port=${hostport##*:}; [ "$port" = "$host" ] && port=5432
    if timeout 5 bash -c "exec 3<>/dev/tcp/$host/$port" 2>/dev/null; then
      log "PostgreSQL TCP 연결 OK: $host:$port"
    else
      die "PostgreSQL 연결 실패: $host:$port (보안그룹·엔드포인트 확인)"
    fi
    esc() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/:/\\:/g; s/=/\\=/g'; }
    mkdir -p "$(dirname "$store")"
    tmp=$(mktemp_secret)
    {
      echo "# 02-db 생성. 비밀번호 포함 → 권한 600, 소유자 $NEXUS_USER"
      echo "username=$(esc "$PG_USER")"
      echo "password=$(esc "$PG_PASS")"
      echo "jdbcUrl=$(esc "$PG_JDBC_URL")"
      [ -z "${PG_MAX_POOL:-}" ] || echo "maximumPoolSize=$PG_MAX_POOL"
    } > "$tmp"
    # Nexus가 기동 때 파일을 다시 쓰며 주석·순서를 바꿀 수 있음 → 주석 빼고 정렬해 비교
    if [ -f "$store" ] && cmp -s <(grep -v '^#' "$tmp" | sort) <(grep -v '^#' "$store" | sort); then
      log "nexus-store.properties 변경 없음"
      chown "$NEXUS_USER:$NEXUS_USER" "$store"; chmod 600 "$store"   # Nexus가 기동 때 다시 쓰며 644로 바꿈 → 권한 복구
    else
      install -o "$NEXUS_USER" -g "$NEXUS_USER" -m 600 "$tmp" "$store"
      log "작성: $store (권한 600)"
    fi
    chown "$NEXUS_USER:$NEXUS_USER" "$(dirname "$store")"
    log "커넥션 풀: maximumPoolSize=${PG_MAX_POOL:-기본 100}(+2 예약). PostgreSQL max_connections가 이보다 커야 함"
    log "DB 사전 조건(DBA): DB 'nexus' UTF8, $PG_USER 가 소유자. public 외 스키마는 jdbcUrl에 ?currentSchema= 지정"
    ;;
  *) die "DB_MODE는 h2 또는 postgres: $DB_MODE" ;;
esac
echo "$DB_MODE" > "$marker"
mark_done 02-db
