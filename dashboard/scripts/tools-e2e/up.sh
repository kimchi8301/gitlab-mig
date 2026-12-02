#!/usr/bin/env bash
# tools-e2e: Jenkins·Nexus 비교·동기화 통합 테스트용 컨테이너 4대를 띄우고 초기 상태를 만든다.
#   source Jenkins 2.346.3(Tomcat, /jenkins) ↔ target Jenkins 2.580.2(Java 21)
#   source Nexus 3.18.1 ↔ target Nexus 3.98.1
# 비밀값은 $E2E_STATE/secrets.env(600)에만 만들고 출력하지 않는다. 실행 결과 접속 정보는 $E2E_STATE/e2e.env 에 쓴다.
# 사용: E2E_STATE=<상태 폴더> bash up.sh   (재실행 시 떠 있는 컨테이너는 그대로 둔다)
set -Eeuo pipefail
# Git Bash: docker exec 의 컨테이너 경로만 변환을 끈다(curl 의 /dev/null 은 변환돼야 함)

HERE="$(cd "$(dirname "$0")" && pwd)"
STATE="${E2E_STATE:?E2E_STATE(상태 폴더)를 지정하세요}"
mkdir -p "$STATE" && chmod 700 "$STATE"
# Git Bash(MSYS_NO_PATHCONV=1)에서는 Windows 네이티브 curl 이 /c/... 경로를 못 읽으므로 C:/... 로 바꾼다
command -v cygpath >/dev/null && STATE=$(cygpath -m "$STATE")

P=mig-jenkins-t2   # Jenkins 컨테이너 접두사
N=mig-nexus-t2     # Nexus 컨테이너 접두사
JS_PORT=${JS_PORT:-18180}; JT_PORT=${JT_PORT:-18190}; NS_PORT=${NS_PORT:-18181}; NT_PORT=${NT_PORT:-18191}
JS_IMAGE=${JS_IMAGE:-mig-jenkins-src:2.346.3}
# 대상 Jenkins: 기본은 2.580.2 이미지를 만든다. E2E_JT_FALLBACK=1 이면 소스 이미지를 한 대 더 쓴다
JT_IMAGE=${JT_IMAGE:-mig-jenkins-e2e-tgt:2.580.2}
NS_IMAGE=${NS_IMAGE:-sonatype/nexus3:3.18.1}; NT_IMAGE=${NT_IMAGE:-sonatype/nexus3:3.98.1}

log() { printf '[up %s] %s\n' "$(date +%H:%M:%S)" "$*"; }
rnd() { openssl rand -hex 16; }

# ---- 비밀값 ----
if [ ! -s "$STATE/secrets.env" ]; then
  umask 077
  {
    echo "SEED_ADMIN_PW=$(rnd)"; echo "SEED_DEV_PW=$(rnd)"; echo "SEED_CRED_PW=$(rnd)"; echo "SEED_CRED_TOKEN=$(rnd)"
    echo "E2E_ADMIN_PW=$(rnd)"; echo "NS_PW=$(rnd)"; echo "NT_PW=$(rnd)"
  } > "$STATE/secrets.env"
fi
set -a; . "$STATE/secrets.env"; set +a

running() { [ "$(timeout 20 docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }

# ---- 컨테이너 ----
if [ "${E2E_JT_FALLBACK:-0}" = 1 ]; then JT_IMAGE=$JS_IMAGE; fi
if ! timeout 20 docker image inspect "$JT_IMAGE" >/dev/null 2>&1 && [ "$JT_IMAGE" = mig-jenkins-e2e-tgt:2.580.2 ]; then
  log "대상 Jenkins 이미지 빌드"
  timeout 900 docker build -q -t "$JT_IMAGE" "$HERE/jenkins-tgt" >/dev/null
fi
running $P-src || { timeout 60 docker rm -f $P-src >/dev/null 2>&1 || true
  timeout 60 docker run -d --name $P-src -p 127.0.0.1:$JS_PORT:8080 -e SEED_ADMIN_PW -e SEED_DEV_PW -e SEED_CRED_PW -e SEED_CRED_TOKEN "$JS_IMAGE" >/dev/null; }
if [ "$JT_IMAGE" = "$JS_IMAGE" ]; then
  running $P-tgt || { timeout 60 docker rm -f $P-tgt >/dev/null 2>&1 || true
    timeout 60 docker run -d --name $P-tgt -p 127.0.0.1:$JT_PORT:8080 -e SEED_ADMIN_PW -e SEED_DEV_PW -e SEED_CRED_PW -e SEED_CRED_TOKEN "$JT_IMAGE" >/dev/null; }
  JT_CTX=/jenkins
else
  running $P-tgt || { timeout 60 docker rm -f $P-tgt >/dev/null 2>&1 || true
    timeout 60 docker run -d --name $P-tgt -p 127.0.0.1:$JT_PORT:8080 -e E2E_ADMIN_PW "$JT_IMAGE" >/dev/null; }
  JT_CTX=""
fi
running $N-src || { timeout 60 docker rm -f $N-src >/dev/null 2>&1 || true
  timeout 60 docker run -d --name $N-src -p 127.0.0.1:$NS_PORT:8081 "$NS_IMAGE" >/dev/null; }
running $N-tgt || { timeout 60 docker rm -f $N-tgt >/dev/null 2>&1 || true
  timeout 60 docker run -d --name $N-tgt -p 127.0.0.1:$NT_PORT:8081 "$NT_IMAGE" >/dev/null; }

JS_URL=http://127.0.0.1:$JS_PORT/jenkins
JT_URL=http://127.0.0.1:$JT_PORT$JT_CTX
NS_URL=http://127.0.0.1:$NS_PORT
NT_URL=http://127.0.0.1:$NT_PORT

# 파일 하나가 있을 때까지 기다린 뒤 내용을 돌려준다
wait_file() { # 컨테이너 경로 최대초
  local i
  for ((i = 0; i < $3; i += 5)); do
    if MSYS_NO_PATHCONV=1 timeout 20 docker exec "$1" test -s "$2" 2>/dev/null; then MSYS_NO_PATHCONV=1 timeout 20 docker exec "$1" cat "$2"; return 0; fi
    sleep 5
  done
  echo "시간 초과: $1:$2" >&2; return 1
}
wait_http() { # URL 기대코드 최대초
  local i code
  for ((i = 0; i < $3; i += 5)); do
    code=$(timeout 10 curl -s -o /dev/null -w '%{http_code}' "$1" || true)
    [ "$code" = "$2" ] && return 0
    sleep 5
  done
  echo "시간 초과: $1 (마지막 코드 $code)" >&2; return 1
}

# curl 인증은 netrc 파일로만 넘긴다(명령줄·출력에 비밀값을 남기지 않음)
netrc() { umask 077; printf 'machine 127.0.0.1 login %s password %s\n' "$2" "$3" > "$STATE/netrc.$1"; }

# ---- Jenkins ----
log "Jenkins 기동 대기"
wait_http "$JS_URL/login" 200 600
JS_TOKEN=$(wait_file $P-src /tmp/seed-admin-token 300)
if [ "$JT_CTX" = /jenkins ]; then
  wait_http "$JT_URL/login" 200 600
  JT_TOKEN=$(wait_file $P-tgt /tmp/seed-admin-token 300)
else
  JT_TOKEN=$(wait_file $P-tgt /var/jenkins_home/e2e-admin-token 600)
  wait_http "$JT_URL/login" 200 600
fi
netrc js admin "$JS_TOKEN"; netrc jt admin "$JT_TOKEN"

# 백업·복원과 같은 조건: 소스 jobs 폴더를 대상 홈에 그대로 옮기고 디스크에서 다시 읽게 한다(첫 실행만)
if [ ! -e "$STATE/jenkins-restored.done" ]; then
  log "소스 jobs 를 대상에 복원(tar)"
  if [ "$JT_CTX" = /jenkins ]; then
    # 대체 모드: 대상도 같은 시드로 만들어져 있으므로 복원하지 않는다
    :
  else
    # 빌드 기록은 빼고(타이머 job이 도는 중이면 tar가 "file changed"로 1을 낸다) 설정만 옮긴다
    { MSYS_NO_PATHCONV=1 timeout 120 docker exec $P-src tar --warning=no-file-changed --exclude='*/builds' -C /var/jenkins_home -cf - jobs || [ $? -eq 1 ]; }       | MSYS_NO_PATHCONV=1 timeout 120 docker exec -i $P-tgt tar -C /var/jenkins_home -xf -
    code=$(timeout 60 curl -s -o /dev/null -w '%{http_code}' --netrc-file "$STATE/netrc.jt" -X POST "$JT_URL/reload")
    log "reload → $code"
    sleep 5; wait_http "$JT_URL/login" 200 300
  fi
  touch "$STATE/jenkins-restored.done"
fi

# ---- Nexus ----
nx() { # netrc 메서드 URL [curl 옵션...]  → 본문 출력, 실패 시 오류
  local n=$1 m=$2 u=$3; shift 3
  timeout 120 curl -sS -f --netrc-file "$STATE/netrc.$n" -X "$m" "$u" "$@"
}
nexus_ready() { # 이름 URL 컨테이너 새비밀번호
  local name=$1 url=$2 c=$3 pw=$4
  log "Nexus $name 기동 대기"
  wait_http "$url/service/rest/v1/status" 200 900
  if [ ! -e "$STATE/$name-pw.done" ]; then
    local init; init=$(wait_file "$c" /nexus-data/admin.password 300)
    netrc "$name" admin "$init"
    printf '%s' "$pw" > "$STATE/$name.newpw"
    nx "$name" PUT "$url/service/rest/v1/security/users/admin/change-password" -H 'Content-Type: text/plain' --data-binary "@$STATE/$name.newpw" 2>/dev/null \
      || nx "$name" PUT "$url/service/rest/beta/security/users/admin/change-password" -H 'Content-Type: text/plain' --data-binary "@$STATE/$name.newpw"
    rm -f "$STATE/$name.newpw"
    touch "$STATE/$name-pw.done"
  fi
  netrc "$name" admin "$pw"
}
nexus_ready ns "$NS_URL" $N-src "$NS_PW"
nexus_ready nt "$NT_URL" $N-tgt "$NT_PW"

# 3.77+ CE: EULA 동의 전에는 /repository 읽기·쓰기가 403
eula=$(nx nt GET "$NT_URL/service/rest/v1/system/eula" 2>/dev/null || true)
if [ -n "$eula" ] && ! grep -q '"accepted" *: *true' <<<"$eula"; then
  # 안내문에 ‘’ 같은 비ASCII 문자가 있어 명령줄 인자로 넘기면 Windows 에서 깨진다 → 파이프로만 넘긴다
  printf '%s' "$eula" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const e=JSON.parse(s);e.accepted=true;process.stdout.write(JSON.stringify(e))})' \
    | nx nt POST "$NT_URL/service/rest/v1/system/eula" -H 'Content-Type: application/json' --data-binary @- >/dev/null
  log "3.98 EULA 동의"
fi

repo_exists() { nx "$1" GET "$2/service/rest/v1/repositories" | grep -q "\"name\" *: *\"$3\""; }
# 3.18: 스크립트 API(3.21.2 전까지 기본 허용)로 저장소를 만든다
groovy18() { # 이름 스크립트
  local body; body=$(node -e 'process.stdout.write(JSON.stringify({name:process.argv[1],type:"groovy",content:process.argv[2]}))' "$1" "$2")
  nx ns DELETE "$NS_URL/service/rest/v1/script/$1" >/dev/null 2>&1 || true
  nx ns POST "$NS_URL/service/rest/v1/script" -H 'Content-Type: application/json' -d "$body" >/dev/null
  nx ns POST "$NS_URL/service/rest/v1/script/$1/run" -H 'Content-Type: text/plain' >/dev/null
}
mk18() { # 이름 형식(raw|npm|maven)
  repo_exists ns "$NS_URL" "$1" && return 0
  local imp='import org.sonatype.nexus.repository.storage.WritePolicy; import org.sonatype.nexus.repository.maven.VersionPolicy; import org.sonatype.nexus.repository.maven.LayoutPolicy;'
  case $2 in
    raw) groovy18 "mk_$1" "$imp repository.createRawHosted('$1','default',false,WritePolicy.ALLOW)" ;;
    npm) groovy18 "mk_$1" "$imp repository.createNpmHosted('$1','default',false,WritePolicy.ALLOW)" ;;
    maven) groovy18 "mk_$1" "$imp repository.createMavenHosted('$1','default',false,VersionPolicy.MIXED,WritePolicy.ALLOW,LayoutPolicy.PERMISSIVE)" ;;
  esac
  log "3.18 저장소 생성: $1($2)"
}
mk98() { # 이름 형식(raw|npm|maven)
  repo_exists nt "$NT_URL" "$1" && return 0
  local extra=''
  [ "$2" = maven ] && extra=',"maven":{"versionPolicy":"MIXED","layoutPolicy":"PERMISSIVE","contentDisposition":"INLINE"}'
  nx nt POST "$NT_URL/service/rest/v1/repositories/$2/hosted" -H 'Content-Type: application/json' \
    -d "{\"name\":\"$1\",\"online\":true,\"storage\":{\"blobStoreName\":\"default\",\"strictContentTypeValidation\":false,\"writePolicy\":\"allow\"}$extra}" >/dev/null
  log "3.98 저장소 생성: $1($2)"
}
for r in raw-e2e raw-scale; do mk18 $r raw; mk98 $r raw; done
mk18 npm-e2e npm; mk98 npm-e2e npm
mk18 raw-srconly raw              # 대상에 없는 저장소
mk18 fmt-x raw; mk98 fmt-x maven  # 형식이 다른 같은 이름 저장소

# ---- 접속 정보 ----
umask 077
cat > "$STATE/e2e.env" <<EOF
JS_URL=$JS_URL
JT_URL=$JT_URL
JS_USER=admin
JT_USER=admin
JS_TOKEN=$JS_TOKEN
JT_TOKEN=$JT_TOKEN
NS_URL=$NS_URL
NT_URL=$NT_URL
NS_USER=admin
NT_USER=admin
NS_PW=$NS_PW
NT_PW=$NT_PW
JS_CONTAINER=$P-src
JT_CONTAINER=$P-tgt
NS_CONTAINER=$N-src
NT_CONTAINER=$N-tgt
EOF
log "준비 완료. 접속 정보: $STATE/e2e.env (비밀값 포함, 출력 금지)"
log "Jenkins source $(timeout 10 curl -sI "$JS_URL/login" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-jenkins"{print $2}') / target $(timeout 10 curl -sI "$JT_URL/login" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-jenkins"{print $2}')"
