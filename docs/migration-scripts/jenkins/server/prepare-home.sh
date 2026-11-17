#!/usr/bin/env bash
# 격리 스크립트 (가이드 7.1). rsync 직후 실행. 04(첫 기동)·06(컷오버)에서 호출하며 단독 실행도 가능.
#  - 내장 노드 실행기 0, queue.xml 제거, quiet down 상태로 기동(init.groovy.d)
#  - job assignedNode를 매핑표대로 변경 (NODE_LABEL_MAP_FILE)
#  - 소유자 jenkins, secrets 키 존재 확인
# rsync --delete가 매번 되돌리므로 매번 다시 실행해야 함. 재실행 안전.
if [ -z "${STAGE:-}" ]; then
  . "$(dirname "$0")/lib.sh"; load_env; need_root; stage_begin prepare-home; STANDALONE=1
fi
JH="$JENKINS_HOME"
jenkins_active && die "prepare-home은 Jenkins 정지 상태에서만 실행"
[ -f "$JH/config.xml" ] || die "$JH/config.xml 없음 (02 먼저)"

sed -i 's#<numExecutors>[0-9]*</numExecutors>#<numExecutors>0</numExecutors>#' "$JH/config.xml"
grep -q '<numExecutors>0</numExecutors>' "$JH/config.xml" || die "config.xml에 numExecutors 항목이 없음 → 수동 확인"
log "격리: 내장 노드 실행기 0"

rm -f "$JH/queue.xml" "$JH/queue.xml.bak"
log "격리: queue.xml 제거"

install -d -o jenkins -g jenkins "$JH/init.groovy.d"
cat > "$JH/init.groovy.d/00-migration-quiet-down.groovy" <<'G'
// 이관 격리용(prepare-home.sh가 생성). 컷오버(06) 끝에 지움. 남아 있으면 기동할 때마다 빌드 대기 상태가 됨
jenkins.model.Jenkins.get().doQuietDown()
G
log "격리: init.groovy.d/00-migration-quiet-down.groovy 생성"

if [ -n "${NODE_LABEL_MAP_FILE:-}" ]; then
  [ -f "$NODE_LABEL_MAP_FILE" ] || die "NODE_LABEL_MAP_FILE 없음: $NODE_LABEL_MAP_FILE"
  while read -r old new _; do
    case "$old" in ''|'#'*) continue;; esac
    [ -n "$new" ] || die "매핑표 형식 오류: '$old' (기존노드 새라벨)"
    cnt=$(find "$JH/jobs" -name config.xml -not -path '*/builds/*' -print0 \
      | { xargs -0 -r grep -l "<assignedNode>${old}</assignedNode>" || true; } | wc -l)
    find "$JH/jobs" -name config.xml -not -path '*/builds/*' -print0 \
      | xargs -0 -r sed -i "s#<assignedNode>${old}</assignedNode>#<assignedNode>${new}</assignedNode>#"
    log "격리: assignedNode $old → $new (${cnt}건)"
  done < "$NODE_LABEL_MAP_FILE"
fi

chown -R jenkins:jenkins "$JH"
chmod 700 "$JH/secrets"
test -s "$JH/secrets/master.key" && test -s "$JH/secrets/hudson.util.Secret" \
  || die "secrets/master.key 또는 hudson.util.Secret 없음 → 그대로 기동하면 자격증명이 깨짐"
[ -d "$JH/nodes" ] && [ -n "$(ls -A "$JH/nodes" 2>/dev/null)" ] && log "참고: $JH/nodes 에 노드 $(ls "$JH/nodes" | wc -l)개 (새로 만든 에이전트인지 확인)"
log "prepare-home 완료"
if [ "${STANDALONE:-0}" = 1 ]; then stage_end OK; fi
