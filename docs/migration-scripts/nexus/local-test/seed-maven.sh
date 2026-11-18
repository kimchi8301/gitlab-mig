#!/usr/bin/env bash
# 로컬 검증 전용: maven 컨테이너에서 mig-nexus-src로 release·snapshot 배포 (mvn deploy:deploy-file)
# 필요 환경변수: SRC_ADMIN_PASS
set -Eeuo pipefail
S=http://mig-nexus-src:8081/repository
W=/tmp/seed-maven; mkdir -p "$W"; cd "$W"
cat > settings.xml <<'X'
<settings><servers>
 <server><id>src</id><username>admin</username><password>${env.SRC_ADMIN_PASS}</password></server>
</servers></settings>
X
mkjar() { mkdir -p "$W/j"; echo "$1" > "$W/j/info.txt"; (cd "$W/j" && jar cf "$W/$2" info.txt); }
dep() { # repoId version groupId artifactId [classifier]
  local repo=$1 v=$2 g=$3 a=$4
  code=$(curl -s -o /dev/null -w '%{http_code}' -u "admin:$SRC_ADMIN_PASS" "$S/$repo/${g//.//}/$a/$v/maven-metadata.xml")
  case "$v" in *-SNAPSHOT) ;; *) code2=$(curl -s -o /dev/null -w '%{http_code}' -u "admin:$SRC_ADMIN_PASS" "$S/$repo/${g//.//}/$a/$v/$a-$v.pom"); [ "$code2" = 200 ] && { echo "skip $g:$a:$v"; return; } ;; esac
  mkjar "$a $v" main.jar; mkjar "$a $v src" src.jar
  mvn -B -q -s settings.xml deploy:deploy-file -Durl="$S/$repo" -DrepositoryId=src \
    -Dfile=main.jar -DgroupId="$g" -DartifactId="$a" -Dversion="$v" -Dpackaging=jar \
    -Dfiles=src.jar -Dclassifiers=sources -Dtypes=jar
}
if [ "${SEED_STAGE:-base}" = diff ]; then   # 차분 시험용 추가분
  dep maven-releases 1.2.0 com.example demo-lib
  dep maven-snapshots 2.1.0-SNAPSHOT com.example demo-lib
  echo "maven diff seed 완료"; exit 0
fi
dep maven-releases 1.0.0 com.example demo-lib
dep maven-releases 1.1.0 com.example demo-lib
dep maven-releases 0.9.0 com.example.sub util
dep maven-snapshots 2.0.0-SNAPSHOT com.example demo-lib
sleep 2
dep maven-snapshots 2.0.0-SNAPSHOT com.example demo-lib
dep maven-snapshots 0.1.0-SNAPSHOT com.example.sub util
echo "maven seed 완료"
