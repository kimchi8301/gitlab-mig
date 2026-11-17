#!/usr/bin/env bash
# 07. 컷오버: (승인) → 최종 차분 복사(05) → 검증(06) → 전환 안내 출력
# DNS·Jenkins 설정 전환 자체는 스크립트가 하지 않음(사내 DNS/설정 저장소 권한 필요) → 안내 목록으로 남김
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 07-cutover
DIR="$(cd "$(dirname "$0")" && pwd)"

log "컷오버 전 확인 (가이드 6장):"
log "  1) Jenkins 배포·업로드 잡 일시 중지"
log "  2) 3.18.1 쓰기 중지 공지 완료 (소스 설정은 바꾸지 않음)"
log "  3) 직전 리허설(05·06) 결과 OK"
confirm "컷오버 시작: 최종 차분 복사 후 검증, 통과 시 DNS/클라이언트 설정 전환 진행"

# 승인은 위에서 받았으므로 하위 단계는 자동 승인(로그에 AUTO_APPROVED로 남음)
log "최종 차분 복사 (05-copy)"
AUTO_APPROVE=1 "$DIR/05-copy.sh" || die "05-copy 실패 → 전환 중단 (3.18.1은 그대로라 영향 없음)"
log "검증 (06-verify)"
"$DIR/06-verify.sh" || die "06-verify 실패 → 전환 중단, 결과 파일 확인"

ts_now=$(ts)
echo "$ts_now" > "$STATE_DIR/cutover-ready"
cat <<EOF
[$ts_now] [07-cutover] 최종 차분·검증 통과. 이제 수동 전환:
  - DNS(또는 Jenkins settings.xml · Gradle · npm .npmrc · docker 레지스트리 주소)를 $TGT_URL 쪽으로 전환
  - 전환 후 테스트 잡: 빌드 → 신규 Nexus 업로드 → 서비스 서버 다운로드
  - 테스트 OK면 Jenkins 잡 재개
  - 롤백: DNS·URL만 원복 (3.18.1은 변경 없음). 전환 후 신규에만 올라간 산출물은 롤백 시 재업로드/재빌드
  - 3.18.1은 1~2주 읽기 전용 유지 후 폐기
EOF
mark_done 07-cutover
