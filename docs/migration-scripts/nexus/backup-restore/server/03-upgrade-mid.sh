#!/usr/bin/env bash
# 03. 업그레이드 1: 3.18.1 → 3.70.5 (OrientDB 마지막 지원 버전, Java 8 또는 11)
# - 공식 upgrade paths: 3.1.0+ → "최신 3.x", OrientDB는 3.70.5까지. 3.18 → 3.70.5 직접(로컬 실험으로 확인)
# - 첫 기동 때 OrientDB 스키마가 올라가 3.18.1로 되돌릴 수 없음 → 직전 db 사본(DB_SNAPSHOT=1) + 승인
# 재실행 안전: 완료 표시가 있으면 건너뜀
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 03-upgrade-mid
require_root
require_vars NEXUS_ADMIN_PASS
skip_if_done upgrade-mid
[ -f "$STATE_DIR/restore.done" ] || die "02-restore 먼저"
setup_nx_auth
: "${MID_JAVA:=8}" "${MID_NEXUS_VERSION:=3.70.5-02}"
: "${MID_NEXUS_URL:=https://download.sonatype.com/nexus/3/nexus-$MID_NEXUS_VERSION-java$MID_JAVA-unix.tar.gz}"

# 설치본은 기동 전에 미리 풀어 둠(중지 시간 단축) → 링크 전환은 승인 후
cur=$(readlink -f "$NEXUS_HOME")
install_nexus "$MID_NEXUS_VERSION" "$MID_NEXUS_URL" "${MID_NEXUS_TARBALL:-}" "$MID_JAVA"
ln -sfn "$cur" "$NEXUS_HOME"; cp /etc/sysconfig/nexus "$STATE_DIR/sysconfig.mid"
printf '# 3.18.1: Java 8\nINSTALL4J_JAVA_HOME_OVERRIDE=%s\n' "$(install_java 8)" > /etc/sysconfig/nexus

confirm "3.18.1 → $MID_NEXUS_VERSION(Java $MID_JAVA) 업그레이드. 첫 기동 시 DB 스키마가 바뀌어 3.18.1로 못 돌아감(사본/재복원으로만)"
nexus_stop
db_snapshot pre-mid
ln -sfn "$INSTALL_BASE/nexus-$MID_NEXUS_VERSION" "$NEXUS_HOME"; cp "$STATE_DIR/sysconfig.mid" /etc/sysconfig/nexus
log "설치본 전환: $NEXUS_HOME → $(readlink -f "$NEXUS_HOME"), $(grep -v '^#' /etc/sysconfig/nexus)"
rm -rf "$DATA_DIR/cache" "$DATA_DIR/tmp"/*   # 이전 버전 번들 캐시 제거(새 버전이 다시 만듦)
nexus_start_wait
case "$(nexus_running_version)" in *"${MID_NEXUS_VERSION%-*}"*) ;; *) die "기동 버전이 다름: $(nexus_running_version)" ;; esac
grep -E 'Upgrade|upgrad' "$DATA_DIR/log/nexus.log" | grep -iE 'complete|upgrading|from' | tail -5 | sed 's/^/  log: /' || true
wait_tasks_idle 3600
inventory_check upgrade-mid
mark_done upgrade-mid
log "다음: ./04-db-migrate.sh (OrientDB → H2)"
