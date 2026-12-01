#!/usr/bin/env bash
# [대상] 검증: 버전·BBM·수치(소스 백업 직전 값과 비교)·프로젝트 HEAD·로그인·git clone·LFS pull·SSH 호스트 키
#  - 복원 직후(17.1.2)와 업그레이드 후(19.5.4) 모두 실행 가능. 읽기 전용(대상 데이터 변경 없음)
#  - 결과: $STATE_DIR/verify-<에디션>-<버전>.tsv, 하나라도 FAIL이면 종료 코드 1
#  - users_total은 업그레이드 중 GitLab이 내부 봇 사용자를 만들 수 있어 참고값(INFO)으로만 비교
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 04-verify
require_root
require_vars VERIFY_USER VERIFY_PASS VERIFY_PROJECT
base="$STATE_DIR/baseline"
[ -f "$base/counts.tsv" ] || die "기준 수치 없음: $base/counts.tsv (02-restore가 백업 묶음에서 복사해 둠)"

cur=$(installed_gitlab)
OUT="$STATE_DIR/verify-${cur// /-}.tsv"
printf 'check\tresult\tdetail\n' > "$OUT"
nfail=0
res() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$OUT"; log "$2 $1: $3"; [ "$2" != FAIL ] || nfail=$((nfail+1)); }

# ---- 버전·상태 ----
if [ -n "${EXPECT_VERSION:-}" ]; then
  want="${EXPECT_EDITION:-$(installed_edition)} $EXPECT_VERSION"
  [ "$cur" = "$want" ] && res version OK "$cur" || res version FAIL "현재 $cur, 기대 $want"
else res version INFO "$cur"; fi
wait_ready
rails_ver=$(cat /opt/gitlab/embedded/service/gitlab-rails/VERSION)
res rails_version INFO "$rails_ver, PostgreSQL $(psql_q 'SHOW server_version')"
pend=$(psql_q "SELECT count(*) FROM batched_background_migrations WHERE status NOT IN (3, 6)")
[ "$pend" = 0 ] && res bbm_pending OK 0 || res bbm_pending FAIL "$pend"

# ---- 수치 비교 ----
d=$(mktemp_dir)
collect_counts > "$d/counts.tsv"
while IFS=$'\t' read -r k v; do
  t=$(awk -F'\t' -v k="$k" '$1==k{print $2}' "$d/counts.tsv")
  if [ "$k" = users_total ]; then res "count_$k" INFO "소스 $v, 대상 $t"
  elif [ "$v" = ERR ]; then res "count_$k" INFO "소스에서 수집 실패, 대상 $t"
  elif [ "$v" = "$t" ]; then res "count_$k" OK "$v"
  else res "count_$k" FAIL "소스 $v, 대상 $t"; fi
done < "$base/counts.tsv"

# ---- 프로젝트별 기본 브랜치 HEAD ----
if [ -f "$base/refs.tsv" ]; then
  timeout 1800 gitlab-rails runner "$REFS_RUBY" > "$d/refs.tsv"
  if diff <(sort "$base/refs.tsv") <(sort "$d/refs.tsv") > "$d/refs.diff"; then
    res refs OK "$(wc -l < "$base/refs.tsv")개 프로젝트 HEAD 일치"
  else
    res refs FAIL "불일치 $(grep -c '^[<>]' "$d/refs.diff")줄"; sed 's/^/    /' "$d/refs.diff" | head -20
  fi
else res refs INFO "기준 refs.tsv 없음(SNAPSHOT_REFS=0)"; fi

# ---- 로그인(웹 로그인 폼) ----
jar=$(mktemp_secret); page=$(mktemp_secret); pwf=$(mktemp_secret)
printf '%s' "$VERIFY_PASS" > "$pwf"   # 비밀번호는 명령줄 인자 대신 파일로(프로세스 목록 노출 방지)
# external_url이 https면 세션 쿠키에 Secure가 붙어 curl이 http 주소로는 저장·전송하지 않음
# → 응답 헤더의 Set-Cookie를 직접 읽어 Cookie 헤더로 넘김(앞단 TLS 종료 구성과 같은 요청을 흉내: X-Forwarded-Proto https)
hdr=$(mktemp_secret)
xfp=(); [[ "$EXTERNAL_URL" == https://* ]] && xfp=(-H 'X-Forwarded-Proto: https')
cookies() { grep -i '^set-cookie:' "$hdr" | sed -E 's/^[Ss]et-[Cc]ookie: *([^;]+).*/\1/' | tr -d '\r' | paste -sd';' -; }
curl -ks "${xfp[@]}" -D "$hdr" --max-time 30 -o "$page" "$GITLAB_LOCAL_URL/users/sign_in"
ck=$(cookies)
tok=$(grep -oE 'name="authenticity_token" value="[^"]+"' "$page" | head -1 | sed -E 's/.*value="([^"]+)"/\1/')
loc=$(curl -ks "${xfp[@]}" -H "Cookie: $ck" -D "$hdr" --max-time 60 -o /dev/null -w '%{http_code} %{redirect_url}' \
  --data-urlencode "authenticity_token=$tok" --data-urlencode "user[login]=$VERIFY_USER" \
  --data-urlencode "user[password]@$pwf" --data-urlencode "user[remember_me]=0" \
  "$GITLAB_LOCAL_URL/users/sign_in")
ck=$(cookies)
api=$(curl -ks "${xfp[@]}" -H "Cookie: $ck" --max-time 30 "$GITLAB_LOCAL_URL/api/v4/user" | grep -oE '"username":"[^"]+"' | head -1 || true)
if [[ "$loc" == 302* ]] && [[ "$loc" != *sign_in* ]] && [ "$api" = "\"username\":\"$VERIFY_USER\"" ]; then
  res login OK "$VERIFY_USER (세션으로 /api/v4/user 확인)"
else res login FAIL "응답 '$loc', api '$api'"; fi

# ---- git clone (HTTP, 비밀번호는 GIT_ASKPASS로만 전달) ----
GIT=/opt/gitlab/embedded/bin/git
ask=$(mktemp_secret)
printf '#!/bin/sh\ncase "$1" in Username*) printf "%%s" "$VERIFY_USER";; *) printf "%%s" "$VERIFY_PASS";; esac\n' > "$ask"; chmod 700 "$ask"
if GIT_ASKPASS="$ask" GIT_TERMINAL_PROMPT=0 VERIFY_USER="$VERIFY_USER" VERIFY_PASS="$VERIFY_PASS" \
   timeout 600 "$GIT" -c http.sslVerify=false -c credential.helper= clone -q "$GITLAB_LOCAL_URL/$VERIFY_PROJECT.git" "$d/clone"; then
  head=$("$GIT" -C "$d/clone" rev-parse HEAD)
  want=$(awk -F'\t' -v p="$VERIFY_PROJECT" '$1==p{print $3}' "$base/refs.tsv" 2>/dev/null || true)
  if [ -z "$want" ] || [ "$want" = "$head" ]; then res clone OK "$VERIFY_PROJECT HEAD $head${want:+ (소스와 일치)}"
  else res clone FAIL "HEAD $head, 소스 $want"; fi
  "$GIT" -C "$d/clone" fsck --no-progress >/dev/null 2>&1 && res clone_fsck OK "git fsck 통과" || res clone_fsck FAIL "git fsck 오류"
else res clone FAIL "$VERIFY_PROJECT clone 실패"; fi

# ---- LFS pull (LFS batch API download → 내려받은 내용의 sha256이 oid와 같은지) ----
#  - git-lfs 클라이언트가 하는 요청과 같음(POST <프로젝트>.git/info/lfs/objects/batch, operation=download)
#  - 대상 서버에 git-lfs를 설치하지 않으려고 curl로 수행. 인증은 netrc 임시 파일(600)
LFS_P="${VERIFY_LFS_PROJECT:-$VERIFY_PROJECT}"
lfs_rows=$(psql_q "SELECT o.oid, o.size FROM lfs_objects o JOIN lfs_objects_projects lp ON lp.lfs_object_id = o.id
  JOIN routes r ON r.source_type = 'Project' AND r.source_id = lp.project_id WHERE r.path = '$LFS_P' ORDER BY o.id LIMIT ${VERIFY_LFS_MAX:-5}")
if [ -z "$lfs_rows" ]; then res lfs_pull INFO "$LFS_P 에 LFS 객체 없음"
else
  host=$(echo "$GITLAB_LOCAL_URL" | sed -E 's#^https?://([^/:]+).*#\1#')
  nrc=$(mktemp_secret); printf 'machine %s login %s password %s\n' "$host" "$VERIFY_USER" "$VERIFY_PASS" > "$nrc"
  objs=$(echo "$lfs_rows" | awk -F'\t' '{printf "%s{\"oid\":\"%s\",\"size\":%s}", (NR>1?",":""), $1, $2}')
  resp=$(curl -ks --netrc-file "$nrc" --max-time 60 -H 'Accept: application/vnd.git-lfs+json' -H 'Content-Type: application/vnd.git-lfs+json' \
    -d "{\"operation\":\"download\",\"transfers\":[\"basic\"],\"objects\":[$objs]}" "$GITLAB_LOCAL_URL/$LFS_P.git/info/lfs/objects/batch" || true)
  nok=0; nall=0
  while IFS=$'\t' read -r oid size; do
    nall=$((nall+1))
    href=$(echo "$resp" | tr -d '\n' | grep -oE "\"oid\":\"$oid\"[^}]*\"download\":\{\"href\":\"[^\"]+\"" | grep -oE 'href":"[^"]+' | cut -d'"' -f3 | head -1 || true)
    [ -n "$href" ] || continue
    # href는 external_url 기준 → 이 서버 주소로 바꿔 요청
    href=$(echo "$href" | sed -E "s#^https?://[^/]+#${GITLAB_LOCAL_URL%/}#")
    got=$(curl -ks --netrc-file "$nrc" --max-time 600 "$href" | sha256sum | cut -d' ' -f1)
    [ "$got" = "$oid" ] && nok=$((nok+1))
  done <<< "$lfs_rows"
  [ "$nok" = "$nall" ] && res lfs_pull OK "$LFS_P LFS 객체 ${nok}/${nall}개 내려받기·sha256 일치" \
    || res lfs_pull FAIL "$LFS_P LFS ${nok}/${nall}개만 일치 (batch 응답 앞부분: $(echo "$resp" | head -c 200))"
fi

# ---- SSH 호스트 키 (소스 sshd 키와 같은지) ----
want_fp=$(. "$base/backup-meta.env"; echo "${SRC_SSH_ED25519_FP:-}")
[ "$SSH_HOST_KEYS" = etc-gitlab ] && want_fp=$(. "$base/backup-meta.env"; echo "${SRC_GITLAB_SSH_ED25519_FP:-}")
got_fp=$(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null | awk '{print $2}' || true)
if [ "$SSH_HOST_KEYS" = none ] || [ -z "$want_fp" ] || [ "$want_fp" = - ]; then res ssh_host_key INFO "비교 안 함(SSH_HOST_KEYS=$SSH_HOST_KEYS, 소스 지문 ${want_fp:-없음})"
elif [ "$got_fp" = "$want_fp" ]; then res ssh_host_key OK "ed25519 $got_fp (소스와 같음)"
else res ssh_host_key FAIL "대상 $got_fp, 소스 $want_fp"; fi

log "결과 파일: $OUT"
{ column -t -s $'\t' "$OUT" 2>/dev/null || cat "$OUT"; } | sed 's/^/    /'
[ "$nfail" = 0 ] || die "검증 실패 ${nfail}건"
