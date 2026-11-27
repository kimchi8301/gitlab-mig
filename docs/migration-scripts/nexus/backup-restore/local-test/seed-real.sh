#!/usr/bin/env bash
# 로컬 검증 전용: 온프렘 모사(mig-nbr-onprem, 실제 db 구성) hosted 리포에 blob 시드
# - 실제 db에는 컴포넌트 기록이 있으나 blob 파일이 없음 → 이관 후 다운로드·sha1 확인용 실데이터를 hosted 리포에 올림
# - 리포·사용자·권한은 실제 구성 그대로 두고 추가 생성하지 않음(업로드는 components API·docker push만)
# - mig-nbr-tools 안에서 실행. SEED_STAGE=base(사전 동기화 전) | diff(사전 동기화 후 변경분: 컷오버 차분 시험)
# 필요 환경변수: SRC_ADMIN_PASS
set -Eeuo pipefail
S=http://mig-nbr-onprem:8081
REG=mig-nbr-onprem:8080            # 온프렘 docker-registry(hosted) 커넥터 포트
W=/work/seed-real; rm -rf "$W"; mkdir -p "$W"
AUTH="$W/.auth"; (umask 077; printf 'user = "admin:%s"\n' "$SRC_ADMIN_PASS" > "$AUTH")
c() { curl -sS --fail-with-body --max-time 120 -K "$AUTH" "$@"; }
exists() { [ "$(curl -s -o /dev/null -w '%{http_code}' -K "$AUTH" "$S/repository/$1")" = 200 ]; }   # npm·nuget은 HEAD 미지원(400/405)

mvn_up() { # 버전
  local v=$1 p="com/ktng/mig/demo-lib/$1/demo-lib-$1.jar"
  exists "maven-releases/$p" && { echo "있음 $p"; return; }
  mkdir -p "$W/j"; echo "demo-lib $v" > "$W/j/info.txt"; (cd "$W/j" && tar cf "$W/demo-lib-$v.jar" info.txt)
  head -c 3145728 /dev/urandom >> "$W/demo-lib-$v.jar"
  c -X POST "$S/service/rest/v1/components?repository=maven-releases" \
    -F maven2.groupId=com.ktng.mig -F maven2.artifactId=demo-lib -F maven2.version="$v" -F maven2.generate-pom=true \
    -F "maven2.asset1=@$W/demo-lib-$v.jar" -F maven2.asset1.extension=jar
  echo "maven-releases $v"
}
npm_up() { # 버전
  local v=$1
  exists "npm-private/@ktng/hello/-/hello-$v.tgz" && { echo "있음 npm $v"; return; }
  local d="$W/npm-$v/package"; mkdir -p "$d"
  printf '{"name":"@ktng/hello","version":"%s","main":"index.js"}\n' "$v" > "$d/package.json"
  echo "module.exports='hello $v';" > "$d/index.js"
  tar czf "$W/hello-$v.tgz" -C "$W/npm-$v" package
  c -X POST -F "npm.asset=@$W/hello-$v.tgz" "$S/service/rest/v1/components?repository=npm-private"
  echo "npm-private $v"
}
nuget_up() { # 버전 (nupkg = zip + nuspec)
  local v=$1
  exists "nuget-hosted/Ktng.Mig.Demo/$v" && { echo "있음 nuget $v"; return; }
  local d="$W/nuget-$v"; mkdir -p "$d"
  cat > "$d/Ktng.Mig.Demo.nuspec" <<X
<?xml version="1.0"?><package xmlns="http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd"><metadata>
<id>Ktng.Mig.Demo</id><version>$v</version><authors>mig</authors><description>migration test</description></metadata></package>
X
  (cd "$d" && python3 -c "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.write('Ktng.Mig.Demo.nuspec'); z.close()" "$W/Ktng.Mig.Demo.$v.nupkg" 2>/dev/null) \
    || (cd "$d" && jar cf "$W/Ktng.Mig.Demo.$v.nupkg" Ktng.Mig.Demo.nuspec 2>/dev/null) || { echo "nupkg 생성 도구 없음 → nuget 건너뜀"; return; }
  c -X POST -F "nuget.asset=@$W/Ktng.Mig.Demo.$v.nupkg" "$S/service/rest/v1/components?repository=nuget-hosted" && echo "nuget-hosted $v"
}
docker_up() { # 태그
  [ -f /work/images/curl.tar ] || { echo "curl.tar 없음 → docker 건너뜀"; return; }
  local auth; auth=$(printf 'admin:%s' "$SRC_ADMIN_PASS" | base64 -w0)
  (umask 077; printf '{"auths":{"%s":{"auth":"%s"}}}' "$REG" "$auth" > "$W/auth.json")
  timeout 300 skopeo copy --retry-times 3 --authfile "$W/auth.json" --dest-tls-verify=false --format v2s2 \
    docker-archive:/work/images/curl.tar "docker://$REG/ktng/curl:$1"
  echo "docker-registry ktng/curl:$1"
}

if [ "${SEED_STAGE:-base}" = diff ]; then
  # 실행마다 새 버전(사전 동기화 뒤 생긴 데이터가 13 최종 동기화로만 넘어가는지 확인)
  t=$(date +%H%M%S); mvn_up "1.2.$t"; npm_up "1.1.$t"; docker_up "v2-$t"; echo "$t" > /work/seed-real-diff.id
else
  mvn_up 1.0.0; mvn_up 1.1.0; npm_up 1.0.0; nuget_up 1.0.0; docker_up v1
fi
rm -rf "$W"
echo "seed-real(${SEED_STAGE:-base}) 완료"
