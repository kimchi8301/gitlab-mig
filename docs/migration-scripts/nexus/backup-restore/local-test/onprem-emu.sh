#!/usr/bin/env bash
# 로컬 검증 전용: 실제 온프레미스 설치본·db 사본으로 "온프렘 모사" 소스(mig-nbr-onprem) 구성
#  - Rocky 9.5 + systemd 컨테이너, 호스트 포트 18287
#  - 설치본: 공식 3.18.1 tarball을 /APP/UNEXS 에 풀고 oprem-참고의 bin·etc(vmoptions·nexus.rc·jetty·karaf)를 덮어씀
#  - data dir: vmoptions -Dkaraf.data=../sonatype-work/nexus3 → /APP/UNEXS/sonatype-work/nexus3
#    실제 데이터가 /DATA/UNEXS(261G)에 있어 /APP/UNEXS/sonatype-work → /DATA/UNEXS/sonatype-work 링크로 가정(운영에서 readlink -f로 확인)
#  - db/etc/keystores/orient: oprem-참고 사본(가동 중 복사본, WAL 포함). blob 없음 → 기동 후 hosted 리포에 시드
#  - 로컬 사본에서만 admin 비밀번호 해시를 .secrets.env 의 SRC_ADMIN_PASS 로 바꿈(실제 비밀번호를 모르므로). 원본 파일은 읽기만
#  - 실행 계정 unexs(가정. nexus.rc run_as_user 가 비어 있어 실제 계정은 ps로 확인 필요)
# 사용: ./onprem-emu.sh   (FORCE=1: 컨테이너 다시 만듦)
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"
say() { echo "[$(date '+%H:%M:%S')] [onprem-emu] $*"; }
set -a; . ./.secrets.env; set +a
ONPREM="../../../../oprem-참고/nexus_backup-20261125"
[ -d "$ONPREM/sonatype-work/nexus3/db" ] || { echo "온프렘 사본 없음: $ONPREM" >&2; exit 1; }
CT=mig-nbr-onprem
I=/APP/UNEXS/nexus-3.18.1-01
D=/DATA/UNEXS/sonatype-work/nexus3

if [ "${FORCE:-0}" = 1 ]; then docker rm -f $CT >/dev/null 2>&1 || true; docker volume rm mig-nbr-onprem-data >/dev/null 2>&1 || true; fi
if docker inspect $CT >/dev/null 2>&1; then
  docker start $CT >/dev/null; say "이미 있음 → 기동만"
else
  docker volume create mig-nbr-onprem-data >/dev/null
  docker run -d --name $CT --hostname kcwkopwunexs1-emu --network mig-nbr-net -p 18287:8081 \
    -v mig-nbr-onprem-data:/DATA --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
    --tmpfs /run --tmpfs /run/lock local/mig-nexus-rocky95:1 >/dev/null
  sleep 5
  say "Java 8(Rocky 저장소)·계정·디렉터리"
  timeout 900 docker exec $CT bash -c 'for i in 1 2 3; do dnf -y -q --setopt=*.skip_if_unavailable=True install java-1.8.0-openjdk-headless procps-ng tar gzip unzip jq >/dev/null && break; sleep 10; done && rpm -q java-1.8.0-openjdk-headless >/dev/null && useradd -r -m -d /home/unexs unexs && mkdir -p /APP/UNEXS /DATA/UNEXS/sonatype-work /BACKUP'
  docker cp cache/nexus-3.18.1-01-unix.tar.gz $CT:/tmp/n.tgz >/dev/null
  timeout 300 docker exec $CT bash -c "tar -xzf /tmp/n.tgz -C /APP/UNEXS nexus-3.18.1-01 && rm -f /tmp/n.tgz"
  say "온프렘 bin·etc 덮어쓰기"
  docker cp "$ONPREM/APP/UNEXS/nexus-3.18.1-01/bin/." $CT:$I/bin/ >/dev/null
  docker cp "$ONPREM/APP/UNEXS/nexus-3.18.1-01/etc/." $CT:$I/etc/ >/dev/null
  say "실제 db·etc·keystores 사본 복사 ($(du -sh "$ONPREM/sonatype-work" | cut -f1))"
  docker exec $CT mkdir -p $D
  docker cp "$ONPREM/sonatype-work/nexus3/." $CT:$D/ >/dev/null
  docker exec $CT bash -c "ln -sfn /DATA/UNEXS/sonatype-work /APP/UNEXS/sonatype-work && mkdir -p $D/{log,tmp,blobs} && chown -R unexs:unexs /APP/UNEXS /DATA/UNEXS && chmod +x $I/bin/nexus"

  # admin 비밀번호(로컬 사본만): Shiro SHA-512, 1024회, salt 16B
  say "로컬 사본 admin 비밀번호 재설정(orient console)"
  HASH=$(SRC_ADMIN_PASS="$SRC_ADMIN_PASS" python -I -c '
import hashlib,os,base64
p=os.environ["SRC_ADMIN_PASS"].encode(); s=os.urandom(16)
h=hashlib.sha512(s+p).digest()
for _ in range(1023): h=hashlib.sha512(h).digest()
print("$shiro1$SHA-512$1024$%s$%s"%(base64.b64encode(s).decode(),base64.b64encode(h).decode()))')
  printf 'CONNECT PLOCAL:%s/db/security admin admin;\nUPDATE user SET password="%s", status="active" UPSERT WHERE id="admin";\nDISCONNECT;\n' "$D" "$HASH" > .emu-orient.sql
  unset HASH
  docker cp .emu-orient.sql $CT:/tmp/o.sql >/dev/null; rm -f .emu-orient.sql
  timeout 600 docker exec $CT bash -c "cd $I && runuser -u unexs -- java -jar lib/support/nexus-orient-console.jar /tmp/o.sql > /tmp/o.log 2>&1; rc=\$?; rm -f /tmp/o.sql; grep -iE 'updated|error|exception' /tmp/o.log | head -5; exit \$rc"
  # 온프렘은 nexus.rc run_as_user 가 비어 있고 systemd 단위 여부 미확인 → bin/nexus start/stop 를 감싼 단위로 모사
  docker exec $CT bash -c "cat > /etc/systemd/system/unexs-nexus.service <<EOF
[Unit]
Description=Nexus 3.18.1 (온프렘 모사)
[Service]
Type=forking
User=unexs
LimitNOFILE=65536
ExecStart=$I/bin/nexus start
ExecStop=$I/bin/nexus stop
TimeoutStartSec=600
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload && systemctl enable -q unexs-nexus"
  # aws cli: 운영 소스에 없을 수 있음 → 모사에서는 root 아닌 사용자 경로(/BACKUP/aws-cli)에 설치해 "소스 설정 무변경" 설치 방식 검증
  docker cp cache/awscli-exe-linux-x86_64.zip $CT:/tmp/awscli.zip >/dev/null
  timeout 600 docker exec $CT bash -c "cd /tmp && unzip -q -o awscli.zip && ./aws/install -i /BACKUP/aws-cli -b /BACKUP/aws-cli/bin >/dev/null && rm -rf /tmp/aws /tmp/awscli.zip && /BACKUP/aws-cli/bin/aws --version"
fi
say "기동"
docker exec $CT systemctl start unexs-nexus
for i in $(seq 1 120); do
  [ "$(docker exec $CT curl -s -o /dev/null -w '%{http_code}' http://localhost:8081/service/rest/v1/status)" = 200 ] && { say "기동 완료 (${i}x5s)"; exit 0; }
  sleep 5
done
say "기동 실패 → docker exec $CT tail $D/log/nexus.log"; exit 1
