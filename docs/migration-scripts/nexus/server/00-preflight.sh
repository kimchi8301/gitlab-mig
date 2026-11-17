#!/usr/bin/env bash
# 00. 사전 점검: 도구 설치, 소스 접근, 리포·사용자·역할 수집, 컴포넌트 수 집계, CE 한도 경고,
#     docker 매니페스트 형식 확인, 04에서 쓸 설정 초안(repos/roles/users.json) 생성
# 소스에는 GET(및 UI 조회용 읽기 RPC)만 보냄. 재실행 안전(초안이 이미 있으면 *.draft.json으로만 새로 씀)
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 00-preflight

# ---- 도구 ----
missing=()
for c in curl jq skopeo tar cmp; do command -v "$c" >/dev/null 2>&1 || missing+=("$c"); done
if [ ${#missing[@]} -gt 0 ]; then
  [ "$(id -u)" -eq 0 ] || die "도구 없음: ${missing[*]} (root로 실행하면 dnf로 설치)"
  log "도구 설치: ${missing[*]}"
  pk=(); for c in "${missing[@]}"; do case "$c" in curl) pk+=(curl-minimal) ;; cmp) pk+=(diffutils) ;; *) pk+=("$c") ;; esac; done
  timeout 900 dnf -y install "${pk[@]}"
fi
log "skopeo: $(skopeo --version)"

setup_src_auth
INV="$STATE_DIR/inventory"; mkdir -p "$INV" "$CONFIG_DIR"

# ---- 소스 접근·버전 ----
hdr=$(src_curl -I -o /dev/null -D - "$SRC_URL/service/rest/v1/status" | tr -d '\r')
ver=$(echo "$hdr" | sed -n 's/^[Ss]erver: Nexus\/\([^ ]*\).*/\1/p')
log "소스 버전: ${ver:-알 수 없음} ($(echo "$hdr" | head -1))"
[[ "$ver" == 3.18.* ]] || warn "소스 버전이 3.18.x가 아님 → 가이드 전제와 다름, 결과 검토 필요"
code=$(src_curl -o /dev/null -w '%{http_code}' "$SRC_URL/service/rest/beta/security/users")
[ "$code" = 200 ] || die "소스 인증/권한 실패(HTTP $code). SRC_USER에 nx-users-read 등 읽기 권한 필요"

# ---- 리포 목록·상세 ----
src_curl --fail "$SRC_URL/service/rest/v1/repositories" > "$INV/src-repositories.json"
ed=$(src_extdirect coreui_Repository read null)
if [ "$(echo "$ed" | jq -r '.result.success // false')" = true ]; then
  echo "$ed" | jq '.result.data' > "$INV/src-repositories-detail.json"
  log "리포 상세 조회 OK (UI 읽기 RPC)"
else
  die "리포 상세 조회 실패(coreui_Repository read). SRC_USER에 nx-repository-admin-*-*-read 필요: $(echo "$ed" | head -c 300)"
fi
log "리포 수: $(jq length "$INV/src-repositories.json") ($(jq -r 'group_by(.format+"/"+.type)|map("\(.[0].format)/\(.[0].type)=\(length)")|join(", ")' "$INV/src-repositories.json"))"

# ---- 컴포넌트 수 (hosted·proxy 모두 집계, CE 한도는 전체 기준) ----
: > "$INV/src-counts.tsv"
total=0; hosted_total=0
while IFS=$'\t' read -r name fmt type; do
  [ "$type" = group ] && continue
  n=$(paginate src "/v1/components?repository=$(urlpath "$name")" | wc -l)
  printf '%s\t%s\t%s\t%s\n' "$name" "$fmt" "$type" "$n" >> "$INV/src-counts.tsv"
  total=$((total + n)); [ "$type" = hosted ] && hosted_total=$((hosted_total + n))
  log "  $name ($fmt/$type): $n"
done < <(jq -r '.[] | [.name,.format,.type] | @tsv' "$INV/src-repositories.json")
log "컴포넌트 합계: 전체 $total, hosted $hosted_total (CE 한도 $CE_COMPONENT_LIMIT)"
if [ "$hosted_total" -gt "$CE_COMPONENT_LIMIT" ]; then
  warn "hosted 컴포넌트가 CE 한도 초과 → 정리 또는 Pro 검토 후 진행 (가이드 1.2)"
elif [ "$total" -gt $((CE_COMPONENT_LIMIT * 8 / 10)) ]; then
  warn "proxy 캐시 포함 전체가 CE 한도의 80% 초과 → proxy 캐시가 다시 쌓이면 한도에 닿을 수 있음"
fi

# ---- 이관 불가 포맷 ----
unsup=$(jq -r '.[] | select(.type=="hosted") | select(.format as $f | ["maven2","npm","raw","docker"] | index($f) | not) | "\(.name)(\(.format))"' "$INV/src-repositories.json" | paste -sd, -)
[ -z "$unsup" ] || warn "05에서 자동 복사하지 않는 hosted 포맷: $unsup → 별도 방안 필요"

# ---- 보안: 사용자·역할·privilege ----
src_curl --fail "$SRC_URL/service/rest/beta/security/users" > "$INV/src-users.json"
r=$(src_extdirect coreui_Role read null)
[ "$(echo "$r" | jq -r '.result.success // false')" = true ] || die "역할 조회 실패(nx-roles-read 필요)"
echo "$r" | jq '.result.data' > "$INV/src-roles.json"
p=$(src_extdirect coreui_Privilege read '[{"page":1,"start":0,"limit":100000}]')
echo "$p" | jq '[.result.data[] | select(.readOnly != true)]' > "$INV/src-custom-privileges.json"
log "로컬 사용자 $(jq '[.[]|select(.source=="default" and (.userId|IN("admin","anonymous")|not))]|length' "$INV/src-users.json")명(admin 제외), 외부(LDAP 등) 사용자 $(jq '[.[]|select(.source!="default")]|length' "$INV/src-users.json")명, 사용자 정의 역할 $(jq '[.[]|select(.readOnly!=true)]|length' "$INV/src-roles.json")개"
ncp=$(jq length "$INV/src-custom-privileges.json")
[ "$ncp" -eq 0 ] || warn "사용자 정의 privilege ${ncp}개 → 04가 만들지 않음, $INV/src-custom-privileges.json 보고 UI/API로 먼저 생성"

# ---- docker 매니페스트 형식 ----
: > "$INV/src-docker-tags.tsv"
if [ -n "${SRC_DOCKER_REGISTRY:-}" ]; then
  sch="${SRC_DOCKER_SCHEME:-http}"
  cat_json=$(src_curl --fail "$sch://$SRC_DOCKER_REGISTRY/v2/_catalog?n=100000") || die "소스 docker 레지스트리 접근 실패: $SRC_DOCKER_REGISTRY"
  oci=0; v2=0
  for img in $(echo "$cat_json" | jq -r '.repositories[]'); do
    for tag in $(src_curl --fail "$sch://$SRC_DOCKER_REGISTRY/v2/$img/tags/list" | jq -r '.tags[]?'); do
      mt=$(src_curl --fail -H 'Accept: application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json' \
           "$sch://$SRC_DOCKER_REGISTRY/v2/$img/manifests/$tag" | jq -r '.mediaType // .config.mediaType // "unknown"')
      case "$mt" in *oci*) oci=$((oci+1)); kind=oci ;; *) v2=$((v2+1)); kind=v2 ;; esac
      printf '%s\t%s\t%s\t%s\n' "$img" "$tag" "$kind" "$mt" >> "$INV/src-docker-tags.tsv"
    done
  done
  log "docker 태그: v2 $v2개, OCI $oci개"
  [ "$oci" -eq 0 ] || warn "OCI 형식 태그 ${oci}개는 3.18.1 Content-Type 문제로 skopeo 복사 불가(가이드 4.4) → 05가 건너뛰고 목록 기록: $(awk -F'\t' '$3=="oci"{print $1":"$2}' "$INV/src-docker-tags.tsv" | paste -sd, -)"
else
  log "SRC_DOCKER_REGISTRY 비어 있음 → docker 점검 생략"
fi

# ---- 04용 설정 초안 ----
# 리포 상세(3.18.1 UI 데이터) → 신규 REST 생성 본문. '_'로 시작하는 키는 04가 무시(검토 메모)
jq '
  def d($k; $dv): if type=="object" and has($k) and .[$k] != null then .[$k] else $dv end;
  def st: .attributes.storage // {};
  def base: {name, online: d("online"; true),
             storage: ({blobStoreName: (st.blobStoreName // "default"),
                        strictContentTypeValidation: (st | d("strictContentTypeValidation"; true))}
                       + (if .type=="hosted" then {writePolicy: (st.writePolicy // "ALLOW")} else {} end))};
  def proxyp: {proxy: {remoteUrl: .attributes.proxy.remoteUrl,
                       contentMaxAge: (.attributes.proxy.contentMaxAge // 1440),
                       metadataMaxAge: (.attributes.proxy.metadataMaxAge // 1440)},
               negativeCache: {enabled: (.attributes.negativeCache | d("enabled"; true)),
                               timeToLive: (.attributes.negativeCache.timeToLive // 1440)},
               httpClient: {blocked: (.attributes.httpclient.connection | d("blocked"; false)),
                            autoBlock: (.attributes.httpclient.connection | d("autoBlock"; true))}};
  def fmtp: if .format=="maven2" then
              (if .type=="group" then {} else {maven: {versionPolicy: (.attributes.maven.versionPolicy // "RELEASE"),
                                                       layoutPolicy: (.attributes.maven.layoutPolicy // "STRICT"),
                                                       contentDisposition: "INLINE"}} end)
            elif .format=="docker" then
              {docker: ({v1Enabled: (.attributes.docker | d("v1Enabled"; false)),
                         forceBasicAuth: (.attributes.docker | d("forceBasicAuth"; true))}
                        + (if .attributes.docker.httpPort then {httpPort: .attributes.docker.httpPort} else {} end)
                        + (if .attributes.docker.httpsPort then {httpsPort: .attributes.docker.httpsPort} else {} end))}
              + (if .type=="proxy" then {dockerProxy: {indexType: (.attributes.dockerProxy.indexType // "REGISTRY"),
                                                      indexUrl: .attributes.dockerProxy.indexUrl}} else {} end)
            elif .format=="nuget" and .type=="proxy" then
              {nugetProxy: {queryCacheItemMaxAge: (.attributes.nugetProxy.queryCacheItemMaxAge // 3600),
                            nugetVersion: (if (.attributes.proxy.remoteUrl // "" | test("v3")) then "V3" else "V2" end)}}
            elif .format=="raw" then {raw: {contentDisposition: "ATTACHMENT"}}
            else {} end;
  def known: ["storage","proxy","negativeCache","httpclient","group","maven","docker","dockerProxy","nugetProxy","cleanup"];
  map({format: .format, type: .type,
       payload: (base + fmtp
                 + (if .type=="proxy" then proxyp else {} end)
                 + (if .type=="group" then {group: {memberNames: .attributes.group.memberNames}} else {} end)),
       _unmapped_attributes: (.attributes | with_entries(select(.key as $k | known | index($k) | not))),
       _review: ((if .type=="proxy" and (.attributes.httpclient.authentication != null) then ["proxy 원격 인증 정보는 이관 안 됨 → payload.httpClient.authentication 직접 입력"] else [] end)
                 + (if .format=="docker" then ["docker 커넥터 포트(httpPort) 확인"] else [] end)
                 + (if (.format | IN("maven2","npm","raw","docker","nuget","pypi","yum","apt","helm","rubygems","r","conda","go","gitlfs","cocoapods","conan","p2") | not) then ["신규 Nexus 미지원 포맷일 수 있음"] else [] end))})
  | sort_by(if .type=="hosted" then 0 elif .type=="proxy" then 1 else 2 end)
' "$INV/src-repositories-detail.json" > "$INV/repos.draft.json"

jq '[.[] | select(.readOnly != true) | {id, name, description, privileges, roles}]' "$INV/src-roles.json" > "$INV/roles.draft.json"
jq '[.[] | select(.source=="default" and (.userId | IN("admin","anonymous") | not))
         | {userId, firstName, lastName, emailAddress, status, roles}]' "$INV/src-users.json" > "$INV/users.draft.json"

for f in repos roles users; do
  if [ -f "$CONFIG_DIR/$f.json" ]; then
    if ! cmp -s "$INV/$f.draft.json" "$CONFIG_DIR/$f.json"; then
      log "$CONFIG_DIR/$f.json 이미 있음(수정본 유지). 새 초안과 차이 있음 → $INV/$f.draft.json 비교"
    fi
  else
    cp "$INV/$f.draft.json" "$CONFIG_DIR/$f.json"
    log "초안 생성: $CONFIG_DIR/$f.json (04 실행 전 검토)"
  fi
done
nrev=$(jq '[.[] | select((._review|length)>0 or (._unmapped_attributes|length)>0)] | length' "$CONFIG_DIR/repos.json")
[ "$nrev" -eq 0 ] || warn "repos.json에 검토 메모(_review/_unmapped_attributes) 있는 리포 ${nrev}개"
log "인벤토리: $INV"
mark_done 00-preflight
