#!/usr/bin/env bash
# 로컬 전체 검증 (Windows Git Bash/Linux 호스트, Docker 필요)
#  setup   : 네트워크·MinIO(S3 대용)·점프 컨테이너(aws cli)·버킷
#  source  : 소스 CE 17.1.2(mig-gbr-src) 기동 + 시드 → source/10-backup.sh(소스) → 묶음을 점프로 옮겨 source/20-upload.sh
#  target  : 대상 Rocky 9.5 systemd(mig-gbr-tgt) 새로 만들기 → server/00·01
#  restore : server/02 → 04(복원 직후 CE 17.1.2 검증). 기존 대상 컨테이너에서 실행
#  upgrade : server/03-upgrade.sh (CE→EE 17.1.2 → … → 19.5.4, 수 시간)
#  verify  : server/04-verify.sh (EE 19.5.4 기대)
#  rerun-restore : 00~02 재실행(건너뛰기) + 저장소 위치·tar.rb 원복·systemd 재시작 + 04(17.1.2)
#  rerun   : 00~03 재실행(건너뛰기 확인) + 04(19.5.4)
# 사용: ./run-all.sh                 (전체)
#       PHASES="upgrade verify rerun" ./run-all.sh   (일부)
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"
HERE=$(pwd); HOSTPATH=$(pwd -W 2>/dev/null || pwd)
PHASES=${PHASES:-"setup source target restore rerun-restore"}   # 업그레이드는 PHASES="upgrade verify rerun"으로 따로
say() { echo "[$(date '+%H:%M:%S')] [run-all] $*"; }
has() { [[ " $PHASES " == *" $1 "* ]]; }
RESULTS="$HERE/results.tsv"; touch "$RESULTS"
NET=mig-gbr-net SRC=mig-gbr-src TGT=mig-gbr-tgt JUMP=mig-gbr-jump MINIO=mig-gbr-minio
SRC_RPMS="ce:17.1.2"

# 단계 실행 + 결과 기록. $1=이름 $2=컨테이너 $3=스크립트 $4=타임아웃 [$5=추가 env]
step() {
  local name=$1 c=$2 s=$3 to=${4:-3600} t0 rc
  t0=$(date +%s); say "실행 $name ($c:$s)"
  if EXTRA_ENV="${5:-}" ./run-step.sh "$c" "$s" "$to" > "$HERE/last-$name.log" 2>&1; then rc=OK; else rc=FAIL; fi
  printf '%s\t%s\t%ss\t%s\n' "$name" "$rc" "$(( $(date +%s) - t0 ))" "$(date '+%F %T')" | tee -a "$RESULTS"
  grep -E 'WARN|ERROR|FAIL |건너뜀' "$HERE/last-$name.log" | head -12 | sed 's/^/    /' || true
  [ "$rc" = OK ]
}
check() { # $1=이름 $2=명령(성공=OK)
  if eval "$2"; then printf '%s\tOK\t-\t%s\n' "$1" "$(date '+%F %T')" | tee -a "$RESULTS"
  else printf '%s\tFAIL\t-\t%s\n' "$1" "$(date '+%F %T')" | tee -a "$RESULTS"; return 1; fi
}

# ---- 비밀값(로컬 전용, 무작위, 600) ----
if [ ! -f .secrets.env ]; then
  rnd() { head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
  (umask 077; printf 'MINIO_ROOT_USER=mig%s\nMINIO_ROOT_PASSWORD=M%s\nVERIFY_PASS=V%sx\n' "$(rnd | head -c 8)" "$(rnd)" "$(rnd)" > .secrets.env)
fi
set -a; . ./.secrets.env; set +a

if has setup; then
  : > "$RESULTS"
  docker network inspect $NET >/dev/null 2>&1 || docker network create $NET >/dev/null
  docker image inspect local/mig-gbr-minio:1 >/dev/null 2>&1 || timeout 1800 docker build -t local/mig-gbr-minio:1 minio-image
  docker image inspect local/mig-nexus-rocky95:1 >/dev/null 2>&1 || { echo "local/mig-nexus-rocky95:1 없음(nexus/local-test/target-image로 빌드)"; exit 1; }
  docker image inspect local/gitlab-ce-rocky95:17.1.2 >/dev/null 2>&1 || timeout 3600 docker build -t local/gitlab-ce-rocky95:17.1.2 ../../../../gitlab-dx/source-rocky
  [ "${SKIP_FETCH:-0}" = 1 ] || timeout 7200 ./fetch-rpms.sh $SRC_RPMS $(for v in 17.1.2 $(grep -E '^UPGRADE_PATH=' env.server.local | cut -d'"' -f2); do printf 'ee:%s ' "$v"; done)
  docker inspect $MINIO >/dev/null 2>&1 || docker run -d --name $MINIO --network $NET -p 18180:9000 \
    -e MINIO_ROOT_USER -e MINIO_ROOT_PASSWORD -v mig-gbr-minio-data:/data local/mig-gbr-minio:1 >/dev/null
  docker start $MINIO >/dev/null
  docker inspect $JUMP >/dev/null 2>&1 || docker run -d --name $JUMP --hostname $JUMP --network $NET rockylinux/rockylinux:9.5 sleep infinity >/dev/null
  docker start $JUMP >/dev/null
  docker exec $JUMP mkdir -p /opt/gitlab-migration
  docker cp ../server $JUMP:/opt/gitlab-migration/ >/dev/null
  timeout 900 docker exec $JUMP bash -c 'sed -i "s/\r$//" /opt/gitlab-migration/server/lib.sh; cd /opt/gitlab-migration/server && . ./lib.sh && init_step jump-awscli && install_awscli' > last-jump-awscli.log 2>&1
  timeout 120 docker exec -e AWS_ACCESS_KEY_ID="$MINIO_ROOT_USER" -e AWS_SECRET_ACCESS_KEY="$MINIO_ROOT_PASSWORD" $JUMP bash -c \
    'for i in $(seq 1 30); do aws --endpoint-url http://mig-gbr-minio:9000 --region us-east-1 s3 ls >/dev/null 2>&1 && break; sleep 2; done
     aws --endpoint-url http://mig-gbr-minio:9000 --region us-east-1 s3 ls s3://mig-gbr-backup >/dev/null 2>&1 || aws --endpoint-url http://mig-gbr-minio:9000 --region us-east-1 s3 mb s3://mig-gbr-backup'
  check setup-minio-bucket "timeout 60 docker exec -e AWS_ACCESS_KEY_ID=$MINIO_ROOT_USER -e AWS_SECRET_ACCESS_KEY=$MINIO_ROOT_PASSWORD $JUMP aws --endpoint-url http://mig-gbr-minio:9000 --region us-east-1 s3 ls s3://mig-gbr-backup >/dev/null"
fi

if has source; then
  if ! docker inspect $SRC >/dev/null 2>&1; then
    docker run -d --name $SRC --hostname $SRC --network $NET -p 18183:8880 --shm-size 256m \
      -e GITLAB_OMNIBUS_CONFIG="$(tr -d '\r' < source-gitlab.rb.local)" \
      local/gitlab-ce-rocky95:17.1.2 >/dev/null
  fi
  docker start $SRC >/dev/null
  say "소스 기동 대기"
  for i in $(seq 1 120); do
    [ "$(docker exec $SRC curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8880/-/readiness 2>/dev/null)" = 200 ] && break
    [ "$(docker inspect -f '{{.State.Running}}' $SRC)" = true ] || { docker logs --tail 30 $SRC; echo "소스 컨테이너 종료됨"; exit 1; }
    sleep 10
  done
  check source-ready "[ \"\$(docker exec $SRC curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8880/-/readiness)\" = 200 ]"
  docker cp seed-source.sh $SRC:/tmp/seed-source.sh
  timeout 1200 docker exec -e VERIFY_PASS $SRC bash -c 'sed -i "s/\r$//" /tmp/seed-source.sh && bash /tmp/seed-source.sh && rm -f /tmp/seed-source.sh' > last-seed.log 2>&1
  tail -2 last-seed.log
  check source-no-awscli "! docker exec $SRC sh -c 'command -v aws' >/dev/null"
  # 소스 무변경 확인용 지문(설정 파일·패키지·백업 링크 상태). 10-backup이 임시 링크를 만들었다 지우므로 전후가 같아야 함
  fp='sha256sum /etc/gitlab/gitlab.rb /etc/gitlab/gitlab-secrets.json; rpm -q gitlab-ce; readlink /var/opt/gitlab/backups; ls -d /DATA/backups 2>&1; true'
  docker exec $SRC sh -c "$fp" > src-fingerprint.before
  step src-10-backup $SRC source/10-backup.sh 3600
  docker exec $SRC sh -c "$fp" > src-fingerprint.after
  check source-unchanged "diff -q src-fingerprint.before src-fingerprint.after >/dev/null"
  # 점프 서버로 옮김(호스트 경유). 비밀값이 든 묶음이라 옮긴 뒤 호스트 사본은 지움
  BID=$(docker exec $SRC cat /BACKUP/migration/LATEST)
  rm -rf work/export; mkdir -p work/export
  docker cp "$SRC:/BACKUP/migration/$BID" work/export/
  docker exec $JUMP mkdir -p /BACKUP/migration
  docker cp "work/export/$BID" "$JUMP:/BACKUP/migration/"
  rm -rf work/export
  docker exec $JUMP sh -c "chmod 700 /BACKUP/migration /BACKUP/migration/$BID; chmod 600 /BACKUP/migration/$BID/*; echo $BID > /BACKUP/migration/LATEST"
  step src-20-upload $JUMP source/20-upload.sh 3600
  step src-20-upload-rerun $JUMP source/20-upload.sh 600
fi

if has target; then
  docker rm -f $TGT >/dev/null 2>&1 || true
  docker run -d --name $TGT --hostname $TGT --network $NET -p 18182:8880 --shm-size 256m \
    --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock \
    -v "$HOSTPATH/cache:/opt/mig-cache:ro" local/mig-nexus-rocky95:1 >/dev/null
  sleep 5
  say "PID 1: $(docker exec $TGT ps -p 1 -o comm=), systemd: $(docker exec $TGT systemctl is-system-running || true)"
  step 00-preflight $TGT server/00-preflight.sh 1800
  step 01-install   $TGT server/01-install.sh 3600
fi

if has restore; then
  step 02-restore   $TGT server/02-restore.sh 7200
  step 04-verify-restored $TGT server/04-verify.sh 1800 "-e EXPECT_VERSION=17.1.2 -e EXPECT_EDITION=ce"
fi

if has upgrade; then
  step 03-upgrade $TGT server/03-upgrade.sh 28800
  docker exec $TGT cat /var/lib/gitlab-migration/upgrade-timings.tsv | sed 's/^/    /'
fi

if has verify; then
  step 04-verify-final $TGT server/04-verify.sh 1800 "-e EXPECT_VERSION=19.5.4 -e EXPECT_EDITION=ee"
fi

if has rerun-restore; then   # 업그레이드 없이 복원까지의 재실행 안전성(00~02 건너뛰기) + 저장소 위치 + systemd 재시작 + 04
  step 00-rerun $TGT server/00-preflight.sh 1800
  step 01-rerun $TGT server/01-install.sh 600
  step 02-rerun $TGT server/02-restore.sh 600
  check rerun-skipped "grep -q '건너뜀' last-01-rerun.log && grep -q '건너뜀' last-02-rerun.log"
  check repo-path-git-data-dirs "docker exec $TGT sh -c '[ \$(ls -d /DATA/gitlab/repositories/@hashed/*/*/*.git | wc -l) -ge 2 ] && grep -q /DATA/gitlab/repositories /var/opt/gitlab/gitaly/config.toml'"
  check tar-rb-pristine "! docker exec $TGT sh -c 'rpm -V gitlab-ce | grep -q utils/tar.rb'"
  say "systemd 재시작 확인"
  check systemd-restart "timeout 900 docker exec $TGT bash -c 'systemctl restart gitlab-runsvdir && for i in \$(seq 1 90); do [ \"\$(curl -s -o /dev/null -w %{http_code} http://127.0.0.1:8880/-/readiness)\" = 200 ] && exit 0; sleep 10; done; exit 1'"
  step 04-verify-rerun $TGT server/04-verify.sh 1800 "-e EXPECT_VERSION=17.1.2 -e EXPECT_EDITION=ce"
fi

if has rerun; then
  step 00-rerun $TGT server/00-preflight.sh 1800
  step 01-rerun $TGT server/01-install.sh 600
  step 02-rerun $TGT server/02-restore.sh 600
  step 03-rerun $TGT server/03-upgrade.sh 3600
  check rerun-skipped "grep -q '건너뜀' last-01-rerun.log && grep -q '건너뜀' last-02-rerun.log && grep -q '모든 stop 완료' last-03-rerun.log"
  say "systemd 재시작 확인"
  check systemd-restart "timeout 900 docker exec $TGT bash -c 'systemctl restart gitlab-runsvdir && for i in \$(seq 1 90); do [ \"\$(curl -s -o /dev/null -w %{http_code} http://127.0.0.1:8880/-/readiness)\" = 200 ] && exit 0; sleep 10; done; exit 1'"
  step 04-verify-rerun $TGT server/04-verify.sh 1800 "-e EXPECT_VERSION=19.5.4 -e EXPECT_EDITION=ee"
fi
say "결과: $RESULTS"; cat "$RESULTS"
