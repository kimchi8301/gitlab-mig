#!/usr/bin/env bash
# 05. 콘텐츠 복사 (재실행 = 차분만): 소스 3.18.1 → 신규 Nexus
#  - maven release·npm·raw: 소스 다운로드 → components API 업로드
#  - maven snapshot: 경로 PUT → 'Rebuild Maven repository metadata' 태스크 실행
#  - docker: skopeo sync (태그 단위, 네임스페이스 유지, 다이제스트 같으면 건너뜀, OCI 형식은 건너뛰고 기록)
# 차분 판정: 대상 리포 asset 목록(경로)을 한 번에 받아 없는 경로만 복사 → 요청 수 절약(CE 하루 100,000건)
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 05-copy
require_cmds curl jq skopeo sha1sum
setup_src_auth; setup_tgt_auth
: "${COPY_LIMIT:=0}"
: "${SKOPEO_RETRY:=3}"
: "${SRC_DOCKER_SCHEME:=http}"; : "${TGT_DOCKER_SCHEME:=http}"
: "${SRC_DOCKER_TLS_VERIFY:=true}"; : "${TGT_DOCKER_TLS_VERIFY:=true}"
: "${ONLY_REPOS:=}"   # 쉼표 구분. 비우면 repos.json의 hosted 전체

R="$CONFIG_DIR/repos.json"; [ -f "$R" ] || die "$R 없음"
tgt_writable || die "대상 Nexus가 응답하지 않음"
RUN=$(mktemp_dir)
US=$'\x1f'   # 목록 구분자(빈 필드가 합쳐지지 않게 탭 대신 사용)
FAILED="$STATE_DIR/copy-failed.tsv"; : > "$FAILED"
SUMMARY="$STATE_DIR/copy-summary.tsv"; : > "$SUMMARY"
uploaded_total=0

# ---- 계획 표시 + 승인 ----
mapfile -t HOSTED < <(jq -r --arg only "$ONLY_REPOS" '.[] | select(.type=="hosted")
   | select($only=="" or (.payload.name as $n | $only|split(",")|index($n)))
   | [.payload.name, .format, (.payload.maven.versionPolicy // "-")] | @tsv' "$R")
[ ${#HOSTED[@]} -gt 0 ] || die "복사할 hosted 리포 없음"
log "복사 대상 hosted 리포 ${#HOSTED[@]}개: $(printf '%s\n' "${HOSTED[@]}" | cut -f1,2 | tr '\t' '/' | paste -sd, -)"
[ ! -f "$STATE_DIR/inventory/src-counts.tsv" ] || log "소스 컴포넌트(00 집계): $(awk -F'\t' '$3=="hosted"{s+=$4} END{print s+0}' "$STATE_DIR/inventory/src-counts.tsv")개"
log "COPY_LIMIT=$COPY_LIMIT (0=무제한)"
confirm "대량 복사 시작: 소스(GET만) → 대상 업로드. 대상 리포에 쓰기 발생"

limit_reached() { [ "$COPY_LIMIT" -gt 0 ] && [ "$uploaded_total" -ge "$COPY_LIMIT" ]; }

# ---- 파일 기반 포맷 ----
is_skip_path() { # 체크섬·메타데이터는 대상이 생성
  case "$1" in *.md5|*.sha1|*.sha256|*.sha512|*/maven-metadata.xml|maven-metadata.xml) return 0 ;; esac; return 1
}

download() { # $1=repo $2=path $3=out $4=sha1(기대값, 비어도 됨)
  local code
  code=$(src_curl -o "$3" -w '%{http_code}' "$SRC_URL/repository/$1/$(urlpath "$2")") || code=000
  [ "$code" = 200 ] || { echo "download HTTP $code"; return 1; }
  if [ -n "$4" ] && [ "$4" != null ]; then
    [ "$(sha1sum "$3" | awk '{print $1}')" = "$4" ] || { echo "sha1 불일치"; return 1; }
  fi
}

upload_component() { # $1=repo, 나머지: curl -F 인자들
  local repo=$1; shift
  local out code; out="$RUN/up.out"
  code=$(tgt_curl -o "$out" -w '%{http_code}' -X POST "$@" "$TGT_URL/service/rest/v1/components?repository=$(urlpath "$repo")") || code=000
  [[ "$code" == 2* ]] || { echo "components API HTTP $code: $(head -c 300 "$out")"; return 1; }
}

put_path() { # $1=repo $2=path $3=file
  local code
  code=$(tgt_curl -o "$RUN/put.out" -w '%{http_code}' --upload-file "$3" "$TGT_URL/repository/$1/$(urlpath "$2")") || code=000
  [[ "$code" == 2* ]] || { echo "PUT HTTP $code: $(head -c 300 "$RUN/put.out")"; return 1; }
}

fail() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$FAILED"; warn "실패 $1 $2: $3"; }

# maven release 컴포넌트 1개 업로드 (rows: "compid\tgroup\tname\tversion\tpath\tsha1" 여러 줄)
flush_maven_release() {
  local repo=$1 rows=$2 g a v path sha i=1 args=() files=() fname rest cls ext msg
  [ -n "$rows" ] || return 0
  IFS=$US read -r _ g a v _ _ <<<"$(head -1 <<<"$rows")"
  args=(--form-string "maven2.groupId=$g" --form-string "maven2.artifactId=$a" --form-string "maven2.version=$v" --form-string "maven2.generate-pom=false")
  local puts=()
  while IFS=$US read -r _ _ _ _ path sha; do
    local f="$RUN/f$i"
    if ! msg=$(download "$repo" "$path" "$f" "$sha"); then fail "$repo" "$path" "$msg"; continue; fi
    fname=${path##*/}
    if [[ "$fname" == "$a-$v"* ]]; then
      rest=${fname#"$a-$v"}
      if [[ "$rest" == -* ]]; then cls=${rest#-}; cls=${cls%%.*}; ext=${rest#*.}; else cls=""; ext=${rest#.}; fi
      args+=(-F "maven2.asset$i=@$f" --form-string "maven2.asset$i.extension=$ext")
      [ -z "$cls" ] || args+=(--form-string "maven2.asset$i.classifier=$cls")
      files+=("$path"); i=$((i+1))
    else
      puts+=("$path|$f")   # 표준 파일명 아님 → 경로 PUT
    fi
  done <<<"$rows"
  if [ ${#files[@]} -gt 0 ]; then
    if msg=$(upload_component "$repo" "${args[@]}"); then
      uploaded_total=$((uploaded_total + ${#files[@]})); n_up=$((n_up + ${#files[@]}))
    else
      for path in "${files[@]}"; do fail "$repo" "$path" "$msg"; done
    fi
  fi
  local p
  for p in "${puts[@]:-}"; do
    [ -n "$p" ] || continue
    if msg=$(put_path "$repo" "${p%%|*}" "${p#*|}"); then uploaded_total=$((uploaded_total+1)); n_up=$((n_up+1)); need_rebuild=1
    else fail "$repo" "${p%%|*}" "$msg"; fi
  done
  local k; for ((k=1; k<i; k++)); do rm -f "$RUN/f$k"; done
  for p in "${puts[@]:-}"; do [ -z "$p" ] || rm -f "${p#*|}"; done
}

run_rebuild_metadata() { # $1=repo
  local repo=$1 name="migration-rebuild-metadata-$1" id body st t=0
  id=$(tgt_api GET "/v1/tasks?type=repository.maven.rebuild-metadata" | jq -r --arg n "$name" '.items[]|select(.name==$n)|.id' | head -1)
  if [ -z "$id" ]; then
    body=$(jq -cn --arg n "$name" --arg r "$repo" '{type:"repository.maven.rebuild-metadata", name:$n, enabled:true,
            alertEmail:null, notificationCondition:"FAILURE", frequency:{schedule:"manual"},
            properties:{repositoryName:$r, groupId:"", artifactId:"", baseVersion:"", rebuildChecksums:"false", cascadeRebuild:"true"}}')
    id=$(tgt_api POST /v1/tasks "$body" | jq -r .id)
    log "태스크 생성: $name ($id)"
  fi
  tgt_api POST "/v1/tasks/$id/run" >/dev/null
  log "메타데이터 재빌드 실행: $repo"
  sleep 2
  while :; do
    st=$(tgt_api GET "/v1/tasks/$id")
    [ "$(jq -r .currentState <<<"$st")" = RUNNING ] || break
    sleep 3; t=$((t+3)); [ "$t" -lt 3600 ] || die "재빌드 태스크 1시간 초과: $repo"
  done
  log "재빌드 결과: $(jq -r '"\(.lastRunResult) (\(.lastRun))"' <<<"$st")"
  [ "$(jq -r .lastRunResult <<<"$st")" = OK ] || fail "$repo" "(rebuild-metadata)" "$(jq -r .lastRunResult <<<"$st")"
}

copy_files_repo() { # $1=repo $2=format $3=versionPolicy
  local repo=$1 fmt=$2 vp=$3 src="$RUN/$1.src.lst" tgt="$RUN/$1.tgt.txt" miss="$RUN/$1.miss.lst"
  n_up=0; need_rebuild=0
  paginate src "/v1/components?repository=$(urlpath "$repo")" \
    | jq -r '.id as $c | .group as $g | .name as $n | .version as $v | .assets[] | [$c, ($g // ""), $n, $v, .path, (.checksum.sha1 // "")] | join("\u001f")' > "$src.all"
  # 대상: 경로+sha1 (3.98은 경로 앞에 / 가 붙음). 경로가 있어도 sha1이 다르면(소스에서 덮어쓴 파일) 다시 복사
  paginate tgt "/v1/assets?repository=$(urlpath "$repo")" | jq -r '[(.path | ltrimstr("/")), (.checksum.sha1 // "")] | join("\u001f")' | sort -u > "$tgt"
  : > "$src"
  while IFS=$US read -r c g n v p s; do is_skip_path "$p" || printf '%s\n' "$c$US$g$US$n$US$v$US$p$US$s" >> "$src"; done < "$src.all"
  awk -F"$US" -v OFS="$US" 'FILENAME==ARGV[1]{p[$1]=1; ps[$1 OFS $2]=1; next}
       !($5 in p) {print; next}
       ($6 != "" && !(($5 OFS $6) in ps)) {print > "/dev/stderr"; print}' "$tgt" "$src" 2> "$miss.changed" | sort -t"$US" -k1,1 -s > "$miss"
  local total_src total_miss n_chg; total_src=$(wc -l < "$src"); total_miss=$(wc -l < "$miss"); n_chg=$(wc -l < "$miss.changed")
  log "[$repo] 소스 파일 $total_src, 복사 필요 $total_miss (그중 대상과 sha1 다름 $n_chg)"
  [ "$n_chg" -eq 0 ] || warn "[$repo] 소스에서 덮어쓴 것으로 보이는 파일 ${n_chg}개 → 다시 올림(대상 writePolicy가 ALLOW_ONCE면 실패로 기록): $(cut -d"$US" -f5 "$miss.changed" | head -3 | paste -sd, -)"

  if [ "$fmt" = maven2 ]; then
    local cur="" rows="" c g n v p s msg
    while IFS=$US read -r c g n v p s; do
      limit_reached && { warn "COPY_LIMIT 도달 → 중단(다음 실행에서 이어감)"; break; }
      if [ "$vp" = SNAPSHOT ] || [[ "$p" == *-SNAPSHOT/* ]]; then
        if msg=$(download "$repo" "$p" "$RUN/snap" "$s") && msg=$(put_path "$repo" "$p" "$RUN/snap"); then
          uploaded_total=$((uploaded_total+1)); n_up=$((n_up+1)); need_rebuild=1
        else fail "$repo" "$p" "$msg"; fi
        continue
      fi
      if [ "$c" != "$cur" ]; then flush_maven_release "$repo" "${rows%$'\n'}"; rows=""; cur=$c; fi
      rows+="$c$US$g$US$n$US$v$US$p$US$s"$'\n'
    done < "$miss"
    flush_maven_release "$repo" "${rows%$'\n'}"
    rm -f "$RUN/snap"
    [ "$need_rebuild" = 0 ] || run_rebuild_metadata "$repo"
  else
    # 업로드 파일명은 고정(npm은 .tgz 확장자 검사). 원래 이름은 --form-string으로 넘김(; , 등 특수문자 안전)
    local c g n v p s msg f="$RUN/asset.tgz"
    while IFS=$US read -r c g n v p s; do
      limit_reached && { warn "COPY_LIMIT 도달 → 중단(다음 실행에서 이어감)"; break; }
      if ! msg=$(download "$repo" "$p" "$f" "$s"); then fail "$repo" "$p" "$msg"; continue; fi
      case "$fmt" in
        npm) msg=$(upload_component "$repo" -F "npm.asset=@$f") || { fail "$repo" "$p" "$msg"; continue; } ;;
        raw) local dir=${p%/*}; [ "$dir" = "$p" ] && dir="/"
             msg=$(upload_component "$repo" --form-string "raw.directory=$dir" -F "raw.asset1=@$f" --form-string "raw.asset1.filename=${p##*/}") || { fail "$repo" "$p" "$msg"; continue; } ;;
      esac
      uploaded_total=$((uploaded_total+1)); n_up=$((n_up+1))
    done < "$miss"
    rm -f "$f"
  fi
  printf '%s\t%s\tsrc_files=%s\tto_copy=%s\tchanged=%s\tuploaded=%s\n' "$repo" "$fmt" "$total_src" "$total_miss" "$n_chg" "$n_up" >> "$SUMMARY"
  log "[$repo] 업로드 $n_up"
}

# ---- docker ----
# 리포별 레지스트리: DOCKER_REPO_MAP="리포|소스host:port|대상host:port;..." (docker hosted가 1개면 SRC/TGT_DOCKER_REGISTRY 사용)
docker_endpoints() { # $1=repo → "src tgt"
  local repo=$1 m
  if [ -n "${DOCKER_REPO_MAP:-}" ]; then
    m=$(tr ';' '\n' <<<"$DOCKER_REPO_MAP" | awk -F'|' -v r="$repo" '$1==r{print $2" "$3}')
    [ -n "$m" ] && { echo "$m"; return; }
  fi
  [ "$(jq '[.[]|select(.type=="hosted" and .format=="docker")]|length' "$R")" -le 1 ] || die "docker hosted 리포가 여러 개 → DOCKER_REPO_MAP 지정 필요"
  require_vars SRC_DOCKER_REGISTRY TGT_DOCKER_REGISTRY
  echo "$SRC_DOCKER_REGISTRY $TGT_DOCKER_REGISTRY"
}

ACCEPT='application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json'
manifest_info() { # $1=src|tgt $2=base $3=img $4=tag → "digest mediaType" (없으면 빈 문자열)
  local h; h=$("$1"_curl -s -o "$RUN/mf.json" -D - -H "Accept: $ACCEPT" "$2/v2/$3/manifests/$4" | tr -d '\r') || true
  grep -q '^HTTP/[0-9.]* 200' <<<"$h" || { echo ""; return; }
  echo "$(sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: //p' <<<"$h") $(jq -r '.mediaType // .config.mediaType // "unknown"' "$RUN/mf.json")"
}

copy_docker_repo() { # $1=repo
  local repo=$1 ep sreg treg sbase tbase authf img tag ns si ti n_skip=0 n_oci=0 n_cp=0 n_tags=0
  ep=$(docker_endpoints "$repo"); sreg=${ep% *}; treg=${ep#* }
  sbase="$SRC_DOCKER_SCHEME://$sreg"; tbase="$TGT_DOCKER_SCHEME://$treg"
  authf=$(SRC_DOCKER_REGISTRY=$sreg TGT_DOCKER_REGISTRY=$treg make_registry_authfile)
  local oci_list="$STATE_DIR/docker-skipped-oci.tsv"; grep -v "^$repo"$'\t' "$oci_list" 2>/dev/null > "$RUN/oci.keep" || true; cp "$RUN/oci.keep" "$oci_list"
  for img in $(src_curl --fail "$sbase/v2/_catalog?n=100000" | jq -r '.repositories[]'); do
    ns=$(dirname "$img"); [ "$ns" = . ] && ns=""
    for tag in $(src_curl --fail "$sbase/v2/$img/tags/list" | jq -r '.tags[]?'); do
      n_tags=$((n_tags+1))
      limit_reached && { warn "COPY_LIMIT 도달 → docker 중단"; break 2; }
      si=$(manifest_info src "$sbase" "$img" "$tag")
      [ -n "$si" ] || { fail "$repo" "$img:$tag" "소스 매니페스트 조회 실패"; continue; }
      case "${si#* }" in *oci*) n_oci=$((n_oci+1)); printf '%s\t%s\t%s\t%s\n' "$repo" "$img" "$tag" "${si#* }" >> "$oci_list"
                               warn "OCI 형식 건너뜀: $img:$tag (가이드 4.4)"; continue ;; esac
      ti=$(manifest_info tgt "$tbase" "$img" "$tag")
      if [ -n "$ti" ] && [ "${ti%% *}" = "${si%% *}" ]; then n_skip=$((n_skip+1)); continue; fi
      if timeout 3600 skopeo sync --src docker --dest docker --retry-times "$SKOPEO_RETRY" --preserve-digests \
           --src-authfile "$authf" --dest-authfile "$authf" \
           --src-tls-verify="$SRC_DOCKER_TLS_VERIFY" --dest-tls-verify="$TGT_DOCKER_TLS_VERIFY" \
           "$sreg/$img:$tag" "$treg${ns:+/$ns}" > "$RUN/skopeo.log" 2>&1; then
        ti=$(manifest_info tgt "$tbase" "$img" "$tag")
        if [ "${ti%% *}" = "${si%% *}" ]; then n_cp=$((n_cp+1)); uploaded_total=$((uploaded_total+1)); log "docker 복사: $img:$tag ${si%% *}"
        else fail "$repo" "$img:$tag" "복사 후 다이제스트 불일치 (src ${si%% *}, tgt ${ti%% *})"; fi
      else
        fail "$repo" "$img:$tag" "skopeo: $(tail -2 "$RUN/skopeo.log" | tr '\n' ' ')"
      fi
    done
  done
  printf '%s\tdocker\ttags=%s\tcopied=%s\tskipped_same=%s\tskipped_oci=%s\n' "$repo" "$n_tags" "$n_cp" "$n_skip" "$n_oci" >> "$SUMMARY"
  log "[$repo] docker 태그 $n_tags: 복사 $n_cp, 동일해서 건너뜀 $n_skip, OCI 건너뜀 $n_oci"
}

# ---- 실행 ----
for row in "${HOSTED[@]}"; do
  IFS=$'\t' read -r repo fmt vp <<<"$row"
  limit_reached && break
  case "$fmt" in
    maven2|npm|raw) copy_files_repo "$repo" "$fmt" "$vp" ;;
    docker) copy_docker_repo "$repo" ;;
    *) warn "[$repo] $fmt 포맷은 자동 복사 미지원 → 건너뜀"; printf '%s\t%s\tunsupported\n' "$repo" "$fmt" >> "$SUMMARY" ;;
  esac
done

log "요약 ($SUMMARY):"; sed 's/^/  /' "$SUMMARY"
nf=$(wc -l < "$FAILED")
if [ "$nf" -gt 0 ]; then
  die "실패 ${nf}건 → $FAILED 확인 후 재실행(차분만 다시 시도)"
fi
limit_reached && warn "COPY_LIMIT($COPY_LIMIT)로 일부만 복사됨 → 다시 실행 필요"
mark_done 05-copy
