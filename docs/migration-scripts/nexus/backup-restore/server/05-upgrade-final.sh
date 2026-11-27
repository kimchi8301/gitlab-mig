#!/usr/bin/env bash
# 05. 업그레이드 2: 3.70.5(H2) → 3.98.1 (번들 Java 21, Community Edition)
# - 3.71+ 는 OrientDB·Java 8/11 미지원 → 04(H2 전환) 뒤에만 가능
# - 3.70 H2는 이미 H2 2.x 형식이라 export/import 불필요(공식 upgrade paths: 3.69 이전 H2만 해당)
# - 3.85+ 는 업그레이드 뒤 "Repair - Rebuild repository search" 필요(공식 upgrade paths) → 여기서 실행
# - 3.77+ 무라이선스 = Community Edition: 컴포넌트 40,000개·하루 요청 100,000건 초과 시 새 컴포넌트 추가 차단
# 재실행 안전: 완료 표시가 있으면 건너뜀
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 05-upgrade-final
require_root
require_vars NEXUS_ADMIN_PASS
skip_if_done upgrade-final
[ -f "$STATE_DIR/db-h2.done" ] || die "04-db-migrate 먼저"
setup_nx_auth
: "${FINAL_NEXUS_VERSION:=3.98.1-01}"
: "${FINAL_NEXUS_URL:=https://download.sonatype.com/nexus/3/nexus-$FINAL_NEXUS_VERSION-linux-x86_64.tar.gz}"

total=$(awk -F'\t' '{s+=$2} END{print s+0}' "$STATE_DIR/expected/components.tsv" 2>/dev/null || echo 0)
log "컴포넌트 $total 개 / CE 한도 $CE_COMPONENT_LIMIT"
[ "$total" -lt "$CE_COMPONENT_LIMIT" ] || warn "CE 한도 이상 → 3.98.1 CE에서 새 컴포넌트 추가가 막힘(읽기는 됨). Pro 라이선스 또는 정리 필요"

cur=$(readlink -f "$NEXUS_HOME"); cp /etc/sysconfig/nexus "$STATE_DIR/sysconfig.prev"
install_nexus "$FINAL_NEXUS_VERSION" "$FINAL_NEXUS_URL" "${FINAL_NEXUS_TARBALL:-}" bundled
ln -sfn "$cur" "$NEXUS_HOME"; cp "$STATE_DIR/sysconfig.prev" /etc/sysconfig/nexus

confirm "3.70.5 → $FINAL_NEXUS_VERSION 업그레이드(Java 21, CE). H2 스키마가 바뀌어 3.70.5로 못 돌아감(사본으로만)"
nexus_stop
db_snapshot pre-final
ln -sfn "$INSTALL_BASE/nexus-$FINAL_NEXUS_VERSION" "$NEXUS_HOME"; printf '# %s: 번들 JDK 사용\n' "$FINAL_NEXUS_VERSION" > /etc/sysconfig/nexus
log "설치본 전환: $NEXUS_HOME → $(readlink -f "$NEXUS_HOME") (번들 JDK)"
rm -rf "$DATA_DIR/cache" "$DATA_DIR/tmp"/*
nexus_start_wait
case "$(nexus_running_version)" in *"${FINAL_NEXUS_VERSION%-*}"*) ;; *) die "기동 버전이 다름: $(nexus_running_version)" ;; esac

accept_eula
wait_tasks_idle 7200
run_task repository.rebuild-index migration-tgt-rebuild-search '{"repositoryName":"*"}' 7200
inventory_check upgrade-final
mark_done upgrade-final
log "다음: DB_MODE=postgres면 ./06-db-postgres.sh, 아니면 ./07-verify.sh"
