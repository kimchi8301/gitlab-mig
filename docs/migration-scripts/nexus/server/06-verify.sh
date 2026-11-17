#!/usr/bin/env bash
# 06. 검증: 기동 로그, 리포별 컴포넌트 수, 파일 경로+sha1 전수 비교, docker 다이제스트, group 경유 다운로드,
#     maven SNAPSHOT 메타데이터, 업로드/다운로드 시험(임시 raw 리포), 사용자 로그인
# 결과: $STATE_DIR/verify-<시각>.tsv. FAIL이 하나라도 있으면 종료 코드 1
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 06-verify
require_cmds curl jq skopeo sha1sum
setup_src_auth; setup_tgt_auth
: "${SRC_DOCKER_SCHEME:=http}"; : "${TGT_DOCKER_SCHEME:=http}"
R="$CONFIG_DIR/repos.json"; [ -f "$R" ] || die "$R 없음"
RUN=$(mktemp_dir)
OUT="$STATE_DIR/verify-$(date +%Y%m%d-%H%M%S).tsv"; : > "$OUT"
nfail=0
res() { # 항목 결과 상세
  printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$OUT"
  [ "$2" = FAIL ] && nfail=$((nfail+1))
  log "$(printf '%-5s %s — %s' "$2" "$1" "$3")"
  return 0
}
is_skip_path() { case "$1" in *.md5|*.sha1|*.sha256|*.sha512|*/maven-metadata.xml|maven-metadata.xml) return 0 ;; esac; return 1; }

# ---- 기동 ----
tgt_writable && res "기동/쓰기 가능" OK "$TGT_URL" || res "기동/쓰기 가능" FAIL "$TGT_URL 응답 없음"
s=$(grep -m1 -o 'Started Sonatype Nexus.*' "$DATA_DIR/log/nexus.log" 2>/dev/null || true)
[ -n "$s" ] && res "기동 로그" OK "$s" || res "기동 로그" FAIL "nexus.log에 Started Sonatype Nexus 없음"

# ---- hosted 리포: 수량 + 파일 비교 ----
OCI="$STATE_DIR/docker-skipped-oci.tsv"
while IFS=$'\t' read -r repo fmt; do
  sc=$(paginate src "/v1/components?repository=$(urlpath "$repo")" | wc -l)
  tc=$(paginate tgt "/v1/components?repository=$(urlpath "$repo")" | wc -l)
  case "$fmt" in
    maven2|npm|raw)
      [ "$sc" = "$tc" ] && res "수량 $repo" OK "src $sc = tgt $tc" || res "수량 $repo" FAIL "src $sc ≠ tgt $tc"
      paginate src "/v1/assets?repository=$(urlpath "$repo")" | jq -r '[(.path|ltrimstr("/")), (.checksum.sha1 // "")]|@tsv' | sort > "$RUN/s.all"
      paginate tgt "/v1/assets?repository=$(urlpath "$repo")" | jq -r '[(.path|ltrimstr("/")), (.checksum.sha1 // "")]|@tsv' | sort > "$RUN/t.all"
      # 비교 제외: 체크섬·maven-metadata.xml(대상이 생성), npm 패키지 메타데이터(대상이 재생성 → tgz만 비교)
      for x in s t; do
        while IFS=$'\t' read -r p h; do
          is_skip_path "$p" && continue
          [ "$fmt" = npm ] && [[ "$p" != */-/* ]] && continue
          printf '%s\t%s\n' "$p" "$h"
        done < "$RUN/$x.all" > "$RUN/$x"
      done
      miss=$(comm -23 "$RUN/s" "$RUN/t" | wc -l)
      [ "$miss" -eq 0 ] && res "파일 sha1 $repo" OK "$(wc -l < "$RUN/s")개 경로·sha1 일치" \
                        || res "파일 sha1 $repo" FAIL "대상에 없거나 sha1 다름 ${miss}건: $(comm -23 "$RUN/s" "$RUN/t" | cut -f1 | head -3 | paste -sd, -)"
      ;;
    docker)
      no=$(awk -F'\t' -v r="$repo" '$1==r' "$OCI" 2>/dev/null | wc -l)
      [ "$((sc - no))" = "$tc" ] && res "수량 $repo" OK "src $sc(OCI 제외 $no) → tgt $tc" || res "수량 $repo" FAIL "src $sc - OCI $no ≠ tgt $tc"
      [ "$no" -eq 0 ] || res "docker OCI 미이관 $repo" WARN "$(awk -F'\t' -v r="$repo" '$1==r{print $2":"$3}' "$OCI" | paste -sd, -) (가이드 4.4, 별도 방안 필요)"
      ;;
    *)
      [ "$sc" -eq 0 ] && res "수량 $repo" OK "src 0 ($fmt, 이관 대상 없음)" || res "수량 $repo" FAIL "$fmt 미지원 포맷에 src ${sc}개 남음 → 별도 이관 필요"
      ;;
  esac
done < <(jq -r '.[]|select(.type=="hosted")|[.payload.name,.format]|@tsv' "$R")

# ---- docker 다이제스트 (v2 태그 전수) ----
if [ -n "${SRC_DOCKER_REGISTRY:-}" ] && [ -n "${TGT_DOCKER_REGISTRY:-}" ]; then
  A='application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json'
  dg() { "$1"_curl -s -o /dev/null -D - -I -H "Accept: $A" "$2/v2/$3/manifests/$4" | tr -d '\r' | sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: //p'; }
  sb="$SRC_DOCKER_SCHEME://$SRC_DOCKER_REGISTRY"; tb="$TGT_DOCKER_SCHEME://$TGT_DOCKER_REGISTRY"
  ok=0; bad=();
  for img in $(src_curl --fail "$sb/v2/_catalog?n=100000" | jq -r '.repositories[]'); do
    for tag in $(src_curl --fail "$sb/v2/$img/tags/list" | jq -r '.tags[]?'); do
      grep -qP "\t\Q$img\E\t\Q$tag\E\t" "$OCI" 2>/dev/null && continue
      a=$(dg src "$sb" "$img" "$tag"); b=$(dg tgt "$tb" "$img" "$tag")
      if [ -n "$a" ] && [ "$a" = "$b" ]; then ok=$((ok+1)); else bad+=("$img:$tag"); fi
    done
  done
  [ ${#bad[@]} -eq 0 ] && res "docker 다이제스트" OK "${ok}개 태그 일치(네임스페이스 포함)" || res "docker 다이제스트" FAIL "불일치/누락: ${bad[*]}"
  # 실제 pull 동작 (첫 v2 태그 1개를 skopeo로 대상에서 읽기)
  first=$(src_curl --fail "$sb/v2/_catalog?n=100000" | jq -r '.repositories[]' | while read -r i; do t=$(src_curl --fail "$sb/v2/$i/tags/list" | jq -r '.tags[0]? // empty'); grep -qP "\t\Q$i\E\t\Q$t\E\t" "$OCI" 2>/dev/null || { echo "$i:$t"; break; }; done)
  if [ -n "$first" ]; then
    af=$(make_registry_authfile)
    if timeout 300 skopeo inspect --authfile "$af" --tls-verify="${TGT_DOCKER_TLS_VERIFY:-true}" "docker://$TGT_DOCKER_REGISTRY/$first" > /dev/null 2>"$RUN/sk.err"; then
      res "docker pull(inspect) 대상" OK "$TGT_DOCKER_REGISTRY/$first"
    else res "docker pull(inspect) 대상" FAIL "$(tail -1 "$RUN/sk.err")"; fi
  fi
fi

# ---- group 경유 다운로드 ----
while IFS=$'\t' read -r grp gfmt members; do
  checked=0
  for m in $(tr ',' ' ' <<<"$members"); do
    jq -e --arg m "$m" 'any(.[]; .payload.name==$m and .type=="hosted")' "$R" >/dev/null || continue
    # 체크섬·메타데이터 제외(npm은 group이 메타데이터를 합쳐 내용이 달라짐 → tgz만)
    p=$(paginate tgt "/v1/assets?repository=$(urlpath "$m")" | jq -r '.path|ltrimstr("/")' \
        | while read -r x; do is_skip_path "$x" && continue; [ "$gfmt" = npm ] && [[ "$x" != */-/* ]] && continue; echo "$x"; break; done)
    [ -n "$p" ] || continue
    h1=$(tgt_curl --fail "$TGT_URL/repository/$m/$(urlpath "$p")" | sha1sum | cut -d' ' -f1)
    code=$(tgt_curl -o "$RUN/g" -w '%{http_code}' "$TGT_URL/repository/$grp/$(urlpath "$p")")
    h2=$(sha1sum "$RUN/g" | cut -d' ' -f1)
    [ "$code" = 200 ] && [ "$h1" = "$h2" ] && res "group 다운로드 $grp" OK "$m/$p" || res "group 다운로드 $grp" FAIL "$m/$p → HTTP $code, sha1 ${h1:0:8}/${h2:0:8}"
    checked=1; break
  done
  [ "$checked" = 1 ] || res "group 다운로드 $grp" SKIP "hosted 멤버에 파일 없음"
done < <(jq -r '.[]|select(.type=="group")|[.payload.name, .format, (.payload.group.memberNames|join(","))]|@tsv' "$R")

# ---- maven SNAPSHOT 해석 (재빌드된 maven-metadata.xml) ----
while IFS= read -r repo; do
  p=$(paginate tgt "/v1/assets?repository=$(urlpath "$repo")" | jq -r '.path|ltrimstr("/")' | grep -m1 -E -- '-SNAPSHOT/[^/]+\.pom$' || true)
  [ -n "$p" ] || { res "SNAPSHOT 메타데이터 $repo" SKIP "SNAPSHOT 없음"; continue; }
  md="${p%/*}/maven-metadata.xml"
  if tgt_curl --fail -o "$RUN/md.xml" "$TGT_URL/repository/$repo/$(urlpath "$md")" && grep -q '<snapshotVersion>' "$RUN/md.xml"; then
    res "SNAPSHOT 메타데이터 $repo" OK "$md"
  else res "SNAPSHOT 메타데이터 $repo" FAIL "$md 없음 또는 snapshotVersion 없음 → rebuild-metadata 태스크 확인"; fi
done < <(jq -r '.[]|select(.type=="hosted" and .format=="maven2" and .payload.maven.versionPolicy!="RELEASE")|.payload.name' "$R")

# ---- 업로드/다운로드 시험 (임시 raw hosted, 끝나면 삭제) ----
VR=zz-migration-verify
bs=$(jq -r '[.[].payload.storage.blobStoreName // "default"][0]' "$R")
tgt_api GET /v1/repositories | jq -e --arg n "$VR" 'any(.[]; .name==$n)' >/dev/null || \
  tgt_api POST /v1/repositories/raw/hosted "$(jq -cn --arg n "$VR" --arg b "$bs" '{name:$n, online:true, storage:{blobStoreName:$b, strictContentTypeValidation:false, writePolicy:"ALLOW"}}')" >/dev/null
echo "verify $(date +%s) $RANDOM" > "$RUN/up.txt"
c1=$(tgt_curl -o /dev/null -w '%{http_code}' --upload-file "$RUN/up.txt" "$TGT_URL/repository/$VR/verify/up.txt")
c2=$(tgt_curl -o "$RUN/down.txt" -w '%{http_code}' "$TGT_URL/repository/$VR/verify/up.txt")
if [ "$c1" = 201 ] && [ "$c2" = 200 ] && cmp -s "$RUN/up.txt" "$RUN/down.txt"; then res "업로드/다운로드" OK "PUT $c1, GET $c2, 내용 일치"
else res "업로드/다운로드" FAIL "PUT $c1, GET $c2"; fi
tgt_api DELETE "/v1/repositories/$VR" >/dev/null || warn "임시 리포 $VR 삭제 실패"

# ---- 사용자 로그인 (초기 비밀번호로 생성된 사용자) ----
if [ -n "${USER_INITIAL_PASSWORD:-}" ] && [ -f "$CONFIG_DIR/users.json" ]; then
  for u in $(jq -r '.[].userId' "$CONFIG_DIR/users.json"); do
    af=$(_curl_auth_file "$u" "$USER_INITIAL_PASSWORD")
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 -K "$af" "$TGT_URL/service/rest/v1/repositories")
    case "$code" in
      200) res "로그인 $u" OK "초기 비밀번호 인증 200" ;;
      401) res "로그인 $u" WARN "401 (비밀번호가 이미 재설정됐으면 정상)" ;;
      *)   res "로그인 $u" FAIL "HTTP $code" ;;
    esac
  done
fi

log "결과 파일: $OUT"
[ "$nfail" -eq 0 ] || die "FAIL ${nfail}건"
mark_done 06-verify
