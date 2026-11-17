#!/usr/bin/env bash
# 05 검증 (가이드 9장): 소스 사전 확인(00) 결과와 새 Jenkins를 비교
#  - item(job·폴더) 목록·유형, 다음 빌드 번호·마지막 빌드 번호(이력), 뷰·사용자 수
#  - 플러그인 로드 실패·Manage Old Data 0건, 빌드 대기·실행기 0 유지
#  - 자격증명 수·복호화 값 해시(소스 해시가 있으면 비교), 내장 사용자 비밀번호 로그인
#  - 시험 빌드(VERIFY_BUILD_JOBS): 큐 비우기 → 대기 잠시 해제 → 빌드 시작 → 즉시 다시 대기 → 번호가 이어지는지
# 승인 없음(배포 job은 VERIFY_BUILD_JOBS에 넣지 말 것). 재실행 안전(시험 빌드는 매번 1회씩 늘어남).
. "$(dirname "$0")/lib.sh"
load_env; need_root
stage_begin 05-verify
have_api || die "TARGET_API_USER / TARGET_API_TOKEN 필요 (이관된 관리자 계정의 API 토큰)"
P="$REF_DIR/preflight"
[ -f "$P/expected.env" ] || die "00-preflight 결과 없음"
. "$P/expected.env"
jenkins_active || die "jenkins가 실행 중이 아님 (04 먼저)"
wait_jenkins_up 60

R="$LOG_DIR/$(date +%Y%m%d-%H%M%S)-${ENV_NAME}-verify.txt"
FAILS=0
row() { # 결과 항목 기댓값 실제값
  printf '%-5s | %-28s | 기대 %-12s | 실제 %s\n' "$1" "$2" "$3" "$4" | tee -a "$R"
  [ "$1" = FAIL ] && FAILS=$((FAILS+1)); return 0
}
chk() { if [ "$2" = "$3" ]; then row PASS "$@"; else row FAIL "$@"; fi; } # 항목 기대 실제 → 같으면 PASS
echo "# 검증 결과 ($ENV_NAME, $(ts)) 소스 $VERSION → 대상 $(rpm -q --qf '%{VERSION}' jenkins)" > "$R"

OUT=$(jgroovy "$(cat "$SERVER_DIR/groovy/inventory.groovy")") || die "inventory 조회 실패"
echo "$OUT" > "$R.inventory"
val() { echo "$OUT" | awk -F'\t' -v k="$1" '$1==k{print $2}'; }

# 1) item 목록·이력
sed -e 's#^jobs/##' -e 's#/jobs/#/#g' -e 's#/branches/#/#g' "$P/source-jobs.txt" \
  | awk -F'\t' '{print $1"\t"$3"\t"$4}' | sort > "$R.src-items"
echo "$OUT" | awk -F'\t' '$1=="ITEM"{print $2"\t"$4"\t"$5}' | sort > "$R.tgt-items"
chk "item 수(job+폴더)" "$(wc -l < "$R.src-items")" "$(wc -l < "$R.tgt-items")"
# comm -3: 한쪽에만 있는 줄 (diffutils 없이 coreutils만 사용)
d=$(comm -3 <(cut -f1 "$R.src-items") <(cut -f1 "$R.tgt-items") | sed 's/^\t/대상만:/; t; s/^/소스만:/' | tr '\n' ' ')
if [ -z "$d" ]; then row PASS "item 이름 일치" "-" "-"; else row FAIL "item 이름 일치" "-" "$d"; fi
# 대상 번호가 소스보다 작으면 이력 손실(FAIL). 같으면 PASS, 크면 시험 빌드로 늘어난 것(재실행 시)
d=$(awk -F'\t' 'NR==FNR{n[$1]=$2; l[$1]=$3; next}
  ($1 in n){ sn=(n[$1]=="-")?0:n[$1]; tn=($2=="-")?0:$2; sl=(l[$1]=="-")?0:l[$1]; tl=($3=="-")?0:$3
    if (tn+0 < sn+0 || tl+0 < sl+0) printf "%s(소스 %s/%s→대상 %s/%s) ", $1, n[$1], l[$1], $2, $3 }' \
  "$R.src-items" "$R.tgt-items")
same=$(comm -12 "$R.src-items" "$R.tgt-items" | wc -l)
if [ -z "$d" ]; then row PASS "다음 빌드 번호·마지막 빌드" "소스 이상" "같음 ${same}건, 나머지는 시험 빌드로 증가"
else row FAIL "다음 빌드 번호·마지막 빌드" "소스 이상" "작아짐: $d"; fi
for t in project flow-definition maven2-moduleset; do
  n=$(awk -F'\t' -v t="$t" '$2==t' "$P/source-jobs.txt" | wc -l)
  [ "$n" -gt 0 ] || continue
  cls=$(case $t in project) echo FreeStyleProject;; flow-definition) echo WorkflowJob;; maven2-moduleset) echo MavenModuleSet;; esac)
  chk "유형 $cls" "$n" "$(echo "$OUT" | awk -F'\t' -v c="$cls" '$1=="ITEM" && $3==c' | wc -l)"
done

# 2) 뷰·사용자·노드
chk "뷰 수(최상위)" "$VIEWS" "$(val VIEWS)"
chk "사용자 수" "$USERS" "$(val USERS)"
row INFO "노드(새로 만든 것만)" "-" "$(val NODES)"

# 3) 플러그인·격리 상태
chk "플러그인 로드 실패" 0 "$(val FAILED_PLUGINS)"
chk "Manage Old Data" 0 "$(val OLD_DATA)"
# 컷오버(06) 뒤에는 빌드 대기가 풀려 있어야 정상
EXP_QUIET=true; [ -f "$STATE_DIR/06-cutover.done" ] && EXP_QUIET=false
chk "빌드 대기(quiet down)" "$EXP_QUIET" "$(val QUIET)"
chk "내장 노드 실행기" 0 "$(val EXECUTORS)"
row INFO "Script Approval 대기" "-" "$(val PENDING_SCRIPTS)"

# 4) 자격증명
CH=$(jgroovy "$(cat "$SERVER_DIR/groovy/cred-hashes.groovy")") || die "자격증명 조회 실패"
echo "$CH" | sort > "$R.tgt-creds"
chk "자격증명 수(전역)" "$CREDENTIALS" "$(grep -c . "$R.tgt-creds" || true)"
if grep -qP '\t-$' "$R.tgt-creds"; then row FAIL "자격증명 복호화" "값 있음" "빈 값: $(grep -P '\t-$' "$R.tgt-creds" | cut -f1 | tr '\n' ' ')"
else row PASS "자격증명 복호화" "값 있음" "전부 값 있음"; fi
if [ -s "$P/source-cred-hashes.txt" ]; then
  d=$(comm -3 <(sort "$P/source-cred-hashes.txt") "$R.tgt-creds" | sed 's/^\t//' | cut -f1 | sort -u | tr '\n' ' ')
  if [ -z "$d" ]; then row PASS "자격증명 값(소스 해시 비교)" "일치" "일치"
  else row FAIL "자격증명 값(소스 해시 비교)" "일치" "불일치 id: $d"; fi
else
  row INFO "자격증명 값(소스 해시 비교)" "-" "소스 해시 없음(SRC_URL·SRC_API_TOKEN 미설정) → 시험 빌드로 확인"
fi

# 5) 로그인 (내장 사용자 비밀번호. 2.479 Spring Security 6·2.516 비밀번호 처리 변경 영향)
if [ -n "${VERIFY_LOGIN_USER:-}" ] && [ -n "${VERIFY_LOGIN_PASSWORD:-}" ]; then
  who=$(curl -s -m 30 -u "$VERIFY_LOGIN_USER:$VERIFY_LOGIN_PASSWORD" "$TARGET_URL/whoAmI/api/json" || true)
  echo "$who" | grep -q "\"name\":\"$VERIFY_LOGIN_USER\"" && echo "$who" | grep -q '"authenticated":true' \
    && row PASS "비밀번호 로그인" "$VERIFY_LOGIN_USER" "인증됨" || row FAIL "비밀번호 로그인" "$VERIFY_LOGIN_USER" "실패"
  bad=$(curl -s -o /dev/null -w '%{http_code}' -m 30 -u "$VERIFY_LOGIN_USER:wrong-$RANDOM" "$TARGET_URL/whoAmI/api/json" || true)
  chk "잘못된 비밀번호 거부" 401 "$bad"
else
  row INFO "비밀번호 로그인" "-" "VERIFY_LOGIN_USER/VERIFY_LOGIN_PASSWORD 미설정 → 생략"
fi
who=$(curl -s -m 30 -u "$TARGET_API_USER:$TARGET_API_TOKEN" "$TARGET_URL/whoAmI/api/json" || true)
echo "$who" | grep -q '"authenticated":true' && row PASS "API 토큰 인증(이관된 토큰)" "$TARGET_API_USER" "인증됨" \
  || row FAIL "API 토큰 인증(이관된 토큰)" "$TARGET_API_USER" "실패"

# 6) 시험 빌드
if [ -n "${VERIFY_BUILD_JOBS:-}" ]; then
  list=$(for j in $VERIFY_BUILD_JOBS; do printf "'%s'," "$j"; done)
  BO=$(jgroovy "def JOBS = [${list%,}]
$(cat "$SERVER_DIR/groovy/verify-build.groovy")") || die "시험 빌드 호출 실패"
  echo "$BO" >> "$R.inventory"
  echo "$BO" | { grep -E '^(INFO|ERROR)' || true; } | while read -r l; do log "$l"; done
  for j in $VERIFY_BUILD_JOBS; do
    line=$(echo "$BO" | awk -F'\t' -v n="$j" '$1=="BUILD" && $2==n')
    # exp = 빌드 직전 nextBuildNumber (첫 실행이면 소스 값과 같음 → 위 이력 비교에서 확인)
    num=$(echo "$line" | cut -f3); res=$(echo "$line" | cut -f4); exp=$(echo "$line" | cut -f5)
    chk "시험 빌드 $j 결과" SUCCESS "${res:-없음}"
    chk "시험 빌드 $j 번호(이어짐)" "$exp" "${num:-없음}"
  done
  chk "시험 빌드 후 빌드 대기 상태 유지" "$EXP_QUIET" "$(echo "$BO" | awk -F'\t' '$1=="QUIET"{print $2}')"
else
  row INFO "시험 빌드" "-" "VERIFY_BUILD_JOBS 미설정 → 생략"
fi

log "검증 보고서: $R (FAIL ${FAILS}건)"
rm -f "$R.src-items" "$R.tgt-items" "$R.tgt-creds"
[ "$FAILS" -eq 0 ] || { stage_end FAIL; exit 1; }
mark_done 05-verify
stage_end OK
