#!/usr/bin/env bash
# 로컬 검증: TRANSFER_MODE=rsync (대상이 온프렘에서 SSH로 직접 pull) — 실제 온프렘 구성(mig-nbr-onprem) 기준
#  1) 소스(모사) 안에서만: openssh-server·rsync 설치, sshd, rsync-gate.sh + gate.env, unexs authorized_keys(from=대상 IP, 강제 명령)
#  2) 대상 mig-nbr-tgt-rsync(18291): 키 생성(EC2 쪽), 00 → 01 → 01r(중단 후 이어받기 1회 포함) → 01r 재실행
#  3) 게이트 제한 확인(쓰기·임의 명령 거부), 마지막 01r 뒤 변경(시드 diff + 시험 파일 삭제) → 01s(중지·pull·비교·재기동) → 02 → 재실행
# 사용: ./run-rsync.sh   (run-real.sh 로 mig-nbr-onprem 이 있어야 함)
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"
HERE=$(pwd)
say() { echo "[$(date '+%H:%M:%S')] [run-rsync] $*"; }
set -a; . ./.secrets.env; set +a
export NEXUS_ADMIN_PASS=$SRC_ADMIN_PASS SRC_PASS=$SRC_ADMIN_PASS P=$SRC_ADMIN_PASS   # 비밀값은 argv 에 넣지 않음(-e 이름만)
SRC=mig-nbr-onprem; TGT=mig-nbr-tgt-rsync; SB=/BACKUP/nexus-migration-scripts
RESULTS="$HERE/results-rsync.tsv"; : > "$RESULTS"
rec() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" | tee -a "$RESULTS"; }
run_in() { # $1=결과 이름 $2=스크립트 [K=V...]
  local name=$1 s=$2 t0 rc; shift 2
  local extra=(); for kv in "$@"; do extra+=(-e "$kv"); done
  t0=$(date +%s)
  if timeout "${STEP_TIMEOUT:-3600}" docker exec -e SRC_PASS -e NEXUS_ADMIN_PASS "${extra[@]}" $TGT bash "/opt/nexus-migration/$s" > "$HERE/last-rsync-$name.log" 2>&1; then rc=OK; else rc=FAIL; fi
  rec "$name" "$rc" "$(( $(date +%s) - t0 ))s"
  grep -E 'WARN|ERROR|불일치|Matched data|Literal data|중단 시간|목록 일치' "$HERE/last-rsync-$name.log" | head -8 | sed 's/^/    /' || true
  [ "$rc" = OK ] || [ "${ALLOW_FAIL:-0}" = 1 ] || { say "실패: $name → last-rsync-$name.log"; exit 1; }
}

# ---- 1) 소스(모사) sshd·게이트 (컨테이너 안에서만) ----
docker start $SRC >/dev/null
[ "$(docker exec $SRC curl -s -o /dev/null -w '%{http_code}' http://localhost:8081/service/rest/v1/status)" = 200 ] || { say "소스 미기동"; exit 1; }
rec src-rsync-preinstalled "$(docker exec $SRC rpm -q rsync >/dev/null 2>&1 && echo yes || echo "no(설치 필요)")" "온프렘 모사(Rocky 9.5 컨테이너) 설치 전 상태"
timeout 900 docker exec $SRC bash -c 'rpm -q openssh-server rsync >/dev/null 2>&1 || dnf -y -q "--setopt=*.skip_if_unavailable=True" install openssh-server rsync >/dev/null; [ -f /usr/share/doc/rsync/support/rrsync ] || dnf -y -q "--setopt=*.skip_if_unavailable=True" --setopt=tsflags= reinstall rsync >/dev/null; ssh-keygen -A >/dev/null; systemctl enable --now sshd >/dev/null 2>&1; systemctl is-active sshd'
docker exec $SRC mkdir -p $SB /BACKUP/nexus-migration/log
docker cp ../source/rsync-gate.sh $SRC:$SB/rsync-gate.sh >/dev/null
docker exec $SRC bash -c "cat > $SB/gate.env <<'EOF'
GATE_DATA_DIR=/DATA/UNEXS/sonatype-work/nexus3
GATE_STOP_CMD=\"/APP/UNEXS/nexus-3.18.1-01/bin/nexus stop\"
GATE_START_CMD=\"/APP/UNEXS/nexus-3.18.1-01/bin/nexus start\"
GATE_ALLOW_STOP=1
GATE_LOG=/BACKUP/nexus-migration/log/rsync-gate.log
EOF
chown unexs:unexs $SB/rsync-gate.sh $SB/gate.env /BACKUP/nexus-migration/log; chmod 755 $SB/rsync-gate.sh; chmod 600 $SB/gate.env
touch /BACKUP/nexus-migration/log/rsync-gate.log; chown unexs:unexs /BACKUP/nexus-migration/log/rsync-gate.log"
FP=$(docker exec $SRC ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}')

# ---- 2) 대상 ----
if [ "${KEEP_TARGET:-0}" != 1 ]; then
  docker rm -f $TGT >/dev/null 2>&1 || true
  docker run -d --name $TGT --hostname $TGT --network mig-nbr-net -p 18291:8081 \
    --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock local/mig-nexus-rocky95:1 >/dev/null
  sleep 5
  docker exec $TGT mkdir -p /opt/mig-cache /opt/nexus-migration
  docker cp cache/nexus-3.18.1-01-unix.tar.gz $TGT:/opt/mig-cache/ >/dev/null
fi
docker cp ../server/. $TGT:/opt/nexus-migration/ >/dev/null
{ cat env.target-rsync; echo "SRC_SSH_HOSTKEY_FP=$FP"; } > .env.rsync.tmp
docker cp .env.rsync.tmp $TGT:/opt/nexus-migration/env >/dev/null; rm -f .env.rsync.tmp
docker exec $TGT bash -c 'chmod 600 /opt/nexus-migration/env; chmod 755 /opt/nexus-migration/*.sh'
# EC2 쪽 키 생성(README 절차). 비공개 키는 대상 컨테이너 밖으로 나가지 않음
timeout 900 docker exec $TGT bash -c 'command -v ssh-keygen >/dev/null || dnf -y -q "--setopt=*.skip_if_unavailable=True" install openssh-clients rsync >/dev/null; mkdir -p -m 700 /root/.ssh; [ -f /root/.ssh/nexus-mig ] || ssh-keygen -q -t ed25519 -N "" -C nexus-migration -f /root/.ssh/nexus-mig; chmod 600 /root/.ssh/nexus-mig'
TIP=$(docker inspect -f '{{(index .NetworkSettings.Networks "mig-nbr-net").IPAddress}}' $TGT)
PUB=$(docker exec $TGT cat /root/.ssh/nexus-mig.pub)
docker exec -e L="from=\"$TIP\",command=\"$SB/rsync-gate.sh\",no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc $PUB" $SRC bash -c \
  'install -d -m 700 -o unexs -g unexs /home/unexs/.ssh; printf "%s\n" "$L" > /home/unexs/.ssh/authorized_keys; chown unexs:unexs /home/unexs/.ssh/authorized_keys; chmod 600 /home/unexs/.ssh/authorized_keys'

run_in 00-preflight 00-preflight.sh
run_in 01-install 01-install.sh

# 이어받기 시험용 큰 파일(소스 blob 디렉터리 안, Nexus가 모르는 고아 파일. 최종 전에 지워 --delete 도 확인)
docker exec $SRC bash -c 'd=/DATA/UNEXS/sonatype-work/nexus3/blobs/default/content/vol-99/chap-99; mkdir -p $d; [ -f $d/rsync-resume-test.bytes ] || head -c 314572800 /dev/urandom > $d/rsync-resume-test.bytes; chown -R unexs:unexs /DATA/UNEXS/sonatype-work/nexus3/blobs/default/content/vol-99'
say "1차 pull 중단(대역폭 5MB/s, 20초 뒤 종료)"
ALLOW_FAIL=1 STEP_TIMEOUT=25 run_in 01r-interrupted 01r-rsync-presync.sh RSYNC_BWLIMIT=5000   # FAIL이 정상(의도한 중단)
# timeout 은 docker exec 만 끊음 → 컨테이너 안 rsync 를 TERM(회선 끊김 대역). rsync 는 받다 만 파일을 .rsync-partial 에 남김
docker exec $TGT bash -c 'pkill -TERM -f "[0]1r-rsync-presync.sh"; pkill -TERM -x rsync; sleep 3; pgrep -x rsync >/dev/null && pkill -KILL -x rsync; true'
part=$(docker exec $TGT bash -c 'find /data/nexus/blobs -path "*/.rsync-partial/*" -type f -printf "%s\n" | sort -n | tail -1')
rec rsync-partial-kept "$( [ "${part:-0}" -gt 0 ] && echo OK || echo FAIL)" "중단 뒤 .rsync-partial 파일 ${part:-0} bytes"
run_in 01r-resume 01r-rsync-presync.sh
m=$(grep -oE 'Matched data: [0-9,]+' "$HERE/last-rsync-01r-resume.log" | tr -d , | awk '{s+=$3} END{print s+0}')
rec rsync-resume-reused "$( [ "$m" -gt 0 ] && echo OK || echo FAIL)" "이어받기 Matched data ${m} bytes(받다 만 부분 재사용)"
run_in 01r-rerun 01r-rsync-presync.sh

# 게이트 제한
w=$(docker exec $TGT bash -c 'f=/opt/nexus-migration/env; . $f; ssh -i $SRC_SSH_KEY -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/var/lib/nexus-migration/known_hosts.src unexs@mig-nbr-onprem id 2>&1; echo "rc=$?"' | tail -2 | tr '\n' ' ')
rec gate-deny-command "$(grep -q denied <<<"$w" && echo OK || echo FAIL)" "임의 명령(id): $w"
w=$(docker exec $TGT bash -c 'echo x > /tmp/w.txt; . /opt/nexus-migration/env; rsync -e "ssh -i $SRC_SSH_KEY -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/var/lib/nexus-migration/known_hosts.src" /tmp/w.txt unexs@mig-nbr-onprem:db/ 2>&1 | head -2; echo "rc=${PIPESTATUS[0]}"' | tr '\n' ' ')
rec gate-deny-write "$(grep -qiE 'denied|not allowed|read-only|sending to read-only' <<<"$w" && echo OK || echo FAIL)" "쓰기 시도: ${w:0:150}"
w=$(docker exec $TGT bash -c '. /opt/nexus-migration/env; rsync -e "ssh -i $SRC_SSH_KEY -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/var/lib/nexus-migration/known_hosts.src" --list-only unexs@mig-nbr-onprem:../../../../etc/ 2>&1 | head -2; echo "rc=${PIPESTATUS[0]}"' | tr '\n' ' ')
rec gate-deny-outside "$(grep -qE 'rc=[1-9]' <<<"$w" && ! grep -q passwd <<<"$w" && echo OK || echo FAIL)" "data dir 밖(../../etc): ${w:0:150}"
w=$(docker exec $TGT bash -c 'printf "mig-nbr-onprem ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake\n" > /tmp/kh; . /opt/nexus-migration/env; ssh -i $SRC_SSH_KEY -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/tmp/kh unexs@mig-nbr-onprem nexus-status 2>&1 | tail -1; rm -f /tmp/kh')
rec hostkey-pinned "$(grep -qiE 'verification failed|key for .* has changed|No ED25519 host key|REMOTE HOST IDENTIFICATION' <<<"$w" && echo OK || echo FAIL)" "다른 호스트 키: ${w:0:120}"

# ---- 3) 컷오버 ----
say "마지막 pull 뒤 변경: 시드 diff + 시험 파일 삭제"
docker exec mig-nbr-tools mkdir -p /work/images
docker exec mig-nbr-tools test -f /work/images/curl.tar || docker cp ../../local-test/cache/curl.tar mig-nbr-tools:/work/images/curl.tar >/dev/null
docker cp seed-real.sh mig-nbr-tools:/work/seed-real.sh >/dev/null
timeout 900 docker exec -e SRC_ADMIN_PASS -e SEED_STAGE=diff mig-nbr-tools bash /work/seed-real.sh | grep -vE 'Copying|Getting|Writing' | sed 's/^/    /'
LATE=$(docker exec mig-nbr-tools cat /work/seed-real-diff.id)
docker exec $SRC rm -rf /DATA/UNEXS/sonatype-work/nexus3/blobs/default/content/vol-99
src_hash() { docker exec $SRC bash -c 'cd /APP/UNEXS/nexus-3.18.1-01 && find bin etc -type f -exec sha256sum {} + | sort; cd /DATA/UNEXS/sonatype-work/nexus3 && find etc keystores -type f -exec sha256sum {} + | sort'; }
src_hash > .rsync-src-before
run_in 01s-rsync-final 01s-rsync-final.sh
src_hash > .rsync-src-after
rec source-config-unchanged "$(cmp -s .rsync-src-before .rsync-src-after && echo OK || echo FAIL)" "설치본 bin·etc + data etc·keystores sha256 동일"; rm -f .rsync-src-before .rsync-src-after
rec source-up "$( [ "$(docker exec $SRC curl -s -o /dev/null -w '%{http_code}' http://localhost:8081/service/rest/v1/status)" = 200 ] && echo OK || echo FAIL)" "01s 뒤 소스 재기동"
rec delete-propagated "$(docker exec $TGT test -e /data/nexus/blobs/default/content/vol-99/chap-99/rsync-resume-test.bytes && echo FAIL || echo OK)" "소스에서 지운 시험 파일이 대상에서도 지워짐(RSYNC_DELETE=1)"
run_in 02-restore 02-restore.sh
o=$(docker exec -e P -e V="1.2.$LATE" $TGT bash -c 'curl -s -o /dev/null -w "%{http_code}" -u "admin:$P" "http://localhost:8081/repository/maven-releases/com/ktng/mig/demo-lib/$V/demo-lib-$V.jar"')
rec late-change-maven "$( [ "$o" = 200 ] && echo OK || echo FAIL)" "demo-lib 1.2.$LATE(마지막 01r 뒤 업로드) HTTP $o (3.18.1)"
rec s3-not-used "$(grep -q 's3://' "$HERE/last-rsync-02-restore.log" && echo FAIL || echo OK)" "02 로그에 S3 경로 없음"
say "재실행 안전성"
for s in 00-preflight 01-install 01r-rsync-presync 01s-rsync-final 02-restore; do run_in "rerun-$s" "$s.sh"; done
# 비밀값·키 노출
leak=0
for v in "$SRC_ADMIN_PASS"; do V="$v" docker exec -e V $TGT bash -c 'grep -rlF -- "$V" /var/log/nexus-migration /var/lib/nexus-migration 2>/dev/null' && leak=1; done
docker exec $TGT bash -c 'grep -rl "PRIVATE KEY" /var/log/nexus-migration /var/lib/nexus-migration 2>/dev/null' && leak=1
grep -lE "PRIVATE KEY|$SRC_ADMIN_PASS" "$HERE"/last-rsync-*.log >/dev/null 2>&1 && leak=1
rec secrets-not-logged "$([ $leak = 0 ] && echo OK || echo FAIL)" "로그·state에서 비밀번호·비공개 키 검색"
docker exec $SRC tail -5 /BACKUP/nexus-migration/log/rsync-gate.log | sed 's/^/    gate: /' | cut -c1-140
say "결과: $RESULTS"
