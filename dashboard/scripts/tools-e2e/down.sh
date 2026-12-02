#!/usr/bin/env bash
# tools-e2e: up.sh 가 만든 컨테이너 4대를 지우고 상태 폴더(비밀값·netrc·접속 정보)를 지운다.
# 사용: E2E_STATE=<상태 폴더> bash down.sh   (KEEP_IMAGE=1 이 아니면 대상 Jenkins 이미지도 지움)
set -Eeuo pipefail
STATE="${E2E_STATE:?E2E_STATE(상태 폴더)를 지정하세요}"
for c in mig-jenkins-t2-src mig-jenkins-t2-tgt mig-nexus-t2-src mig-nexus-t2-tgt; do
  timeout 120 docker rm -f -v "$c" >/dev/null 2>&1 && echo "삭제: $c" || true
done
if [ "${KEEP_IMAGE:-0}" != 1 ]; then
  timeout 120 docker image rm mig-jenkins-e2e-tgt:2.580.2 >/dev/null 2>&1 && echo "삭제: 이미지 mig-jenkins-e2e-tgt:2.580.2" || true
fi
rm -rf "$STATE" && echo "삭제: $STATE"
