#!/usr/bin/env bash
# 로컬 검증 전용: 차분 복사 시험용으로 소스(mig-nexus-src)에 npm·raw·docker 추가분 적재 (mig-nexus-tools 안에서 실행)
set -Eeuo pipefail
S=http://mig-nexus-src:8081; REG=mig-nexus-src:8083; W=/work/seed-diff; mkdir -p "$W/npm/package"
c() { curl -sS --fail-with-body --max-time 120 -u "admin:$SRC_ADMIN_PASS" "$@"; }
printf '{"name":"@demo/hello","version":"1.2.0","main":"index.js"}\n' > "$W/npm/package/package.json"
echo "module.exports='hello 1.2.0';" > "$W/npm/package/index.js"
tar czf "$W/hello-1.2.0.tgz" -C "$W/npm" package
[ "$(curl -s -o /dev/null -w '%{http_code}' -u "admin:$SRC_ADMIN_PASS" -I "$S/repository/npm-hosted/@demo/hello/-/hello-1.2.0.tgz")" = 200 ] || \
  c -X POST -F "npm.asset=@$W/hello-1.2.0.tgz" "$S/service/rest/v1/components?repository=npm-hosted"
echo "diff file" > "$W/raw.txt"; c -X PUT --upload-file "$W/raw.txt" "$S/repository/raw-hosted/docs/diff-added.txt" -o /dev/null
printf '{"auths":{"%s":{"auth":"%s"}}}' "$REG" "$(printf 'admin:%s' "$SRC_ADMIN_PASS" | base64 -w0)" > "$W/auth.json"
skopeo copy --authfile "$W/auth.json" --dest-tls-verify=false --format v2s2 docker-archive:/work/images/nginx.tar "docker://$REG/lib/nginx:diff"
rm -f "$W/auth.json"
echo "diff seed 완료"
