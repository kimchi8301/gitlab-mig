#!/usr/bin/env bash
# 로컬 검증: TRANSFER_MODE=rsync (대상 EC2가 온프렘에 SSH로 접속해 백업 묶음을 pull)
#  1) 소스(mig-gbr-src, run-all.sh source 단계로 만든 CE 17.1.2 모사) 안에서만:
#     온프렘처럼 PermitRootLogin no → 예외 변경(rsync, 전용 계정 gitlab-migration, 게이트, authorized_keys 1줄)
#     → 10-backup(WRITE_FREEZE=1 FREEZE_KEEP_STOPPED=1, EXPORT_GROUP) → 쓰기 중지 확인 → 11-unfreeze → 무변경 지문
#  2) 대상 mig-gitlab-tgt-rsync(새로 만듦, 18185→8880): EC2 쪽 키 생성 → 00(rsync) → 01 → 01r 중단(bwlimit) → 01r 이어받기 → 01r 재실행(건너뜀)
#  3) 게이트 제한(임의 명령·쓰기·묶음 밖·절대경로·셸)·호스트 키 고정 → 02 → 04(17.1.2) → 헬스체크 화이트리스트 → 재실행 → 패키지 고정
#     → 비밀값 노출 검색 → 정리 절차(키·게이트·계정 회수) 후 접속 거부
#  - 03 업그레이드는 전송 방식과 무관해 생략(s3 경로로 RESULT.md에 검증됨)
# 사용: ./run-rsync.sh   (KEEP_TARGET=1 이면 대상 컨테이너를 다시 만들지 않음)
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"
HERE=$(pwd); HOSTPATH=$(pwd -W 2>/dev/null || pwd)
NET=mig-gbr-net SRC=mig-gbr-src TGT=mig-gitlab-tgt-rsync
SB=/BACKUP/gitlab-migration-scripts SU=gitlab-migration
RESULTS="$HERE/results-rsync.tsv"; [ -n "${RESUME:-}" ] || : > "$RESULTS"   # RESUME=1: 소스 백업·쓰기 중지 확인까지 끝난 상태에서 이어서(11-unfreeze부터)
say() { echo "[$(date '+%H:%M:%S')] [run-rsync] $*"; }
rec() { printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$(date '+%F %T')" | tee -a "$RESULTS"; }
dx() { timeout "${DX_TIMEOUT:-300}" docker exec "$@"; }
set -a; . ./.secrets.env; set +a   # VERIFY_PASS 등(값은 출력하지 않음)
export SERVER_ENV=.env.server-rsync.tmp

# 단계 실행: $1=결과 이름 $2=컨테이너 $3=스크립트 $4=타임아웃 [$5=추가 docker exec 옵션]
step() {
  local name=$1 c=$2 s=$3 to=${4:-3600} t0 rc
  t0=$(date +%s); say "실행 $name ($c:$s)"
  if EXTRA_ENV="${5:-}" ./run-step.sh "$c" "$s" "$to" > "$HERE/last-rsync-$name.log" 2>&1; then rc=OK; else rc=FAIL; fi
  rec "$name" "$rc" "$(( $(date +%s) - t0 ))s"
  grep -E 'WARN|ERROR|FAIL |건너뜀|MiB/s|Matched data|Literal data|이어받음|쓰기 중지|cron' "$HERE/last-rsync-$name.log" | head -12 | sed 's/^/    /' || true
  [ "$rc" = OK ] || [ "${ALLOW_FAIL:-0}" = 1 ] || { say "실패: $name → last-rsync-$name.log"; exit 1; }
}
check() { if eval "$2"; then rec "$1" OK "${3:-}"; else rec "$1" FAIL "${3:-}"; [ "${ALLOW_FAIL:-0}" = 1 ] || exit 1; fi; }
cron_on() { DX_TIMEOUT=600 dx $SRC gitlab-rails runner 'puts Sidekiq::Cron::Job.all.count(&:enabled?)' 2>/dev/null | tail -1 | tr -d '\r'; }
puma_state() { dx $SRC sh -c 'gitlab-ctl status puma | cut -d: -f1; true'; }

# ---- 1) 소스 ----
docker inspect $SRC >/dev/null 2>&1 || { say "$SRC 없음 → 먼저 PHASES='setup source' ./run-all.sh"; exit 1; }
if [ "$(docker inspect -f '{{.State.Running}}' $SRC)" != true ]; then
  # 모사 소스는 seed가 만든 끊어진 백업 링크(/var/opt/gitlab/backups → /DATA/backups) 때문에 재기동 시 reconfigure가
  # mkdir에서 실패함(온프렘도 같은 상태면 reconfigure 실패) → 기동 동안만 빈 /DATA/backups 를 두고 기동 후 지워 원래 상태로
  e=work/.empty-dir; mkdir -p "$e"; timeout 60 docker cp "$e/." $SRC:/DATA/backups; rmdir "$e"
  timeout 120 docker start $SRC >/dev/null
fi
say "소스 기동 대기"
for i in $(seq 1 90); do
  [ "$(dx $SRC curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8880/-/readiness 2>/dev/null || true)" = 200 ] && break
  [ "$(docker inspect -f '{{.State.Running}}' $SRC)" = true ] || { docker logs --tail 20 $SRC; say "소스 종료됨"; exit 1; }
  sleep 10
done
dx $SRC sh -c 'd=/DATA/backups; [ -d $d ] && [ -z "$(ls -A $d)" ] && rmdir $d; true'
check source-ready "[ \"\$(dx $SRC curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8880/-/readiness)\" = 200 ] && ! dx $SRC test -e /var/opt/gitlab/backups" "기동 + 백업 링크 끊어진 상태 유지"
fp='sha256sum /etc/gitlab/gitlab.rb /etc/gitlab/gitlab-secrets.json; rpm -q gitlab-ce; readlink /var/opt/gitlab/backups; ls -d /DATA/backups 2>&1; gitlab-ctl status | cut -d: -f1-2; true'
if [ -z "${RESUME:-}" ]; then
timeout 60 docker cp seed-source.sh $SRC:/tmp/seed-source.sh
DX_TIMEOUT=1200 dx -e VERIFY_PASS $SRC bash -c 'sed -i "s/\r$//" /tmp/seed-source.sh && bash /tmp/seed-source.sh && rm -f /tmp/seed-source.sh' > last-rsync-seed.log 2>&1
dx $SRC sh -c "$fp" > .src-fp.before

# 소스 예외 변경(운영에서 승인 받을 항목). 모사 sshd는 온프렘처럼 PermitRootLogin no
rec src-rsync-preinstalled "$(dx $SRC rpm -q rsync >/dev/null 2>&1 && echo yes || echo no)" "모사 소스 설치 전 rsync 유무(온프렘은 rsync 3.2.3 설치돼 있음)"
DX_TIMEOUT=900 dx $SRC bash -c 'rpm -q rsync >/dev/null 2>&1 || dnf -y -q "--setopt=*.skip_if_unavailable=True" install rsync >/dev/null
  [ -f /usr/share/doc/rsync/support/rrsync ] || dnf -y -q "--setopt=*.skip_if_unavailable=True" --setopt=tsflags= reinstall rsync >/dev/null
  printf "PermitRootLogin no\n" > /etc/ssh/sshd_config.d/00-onprem-mock.conf
  pkill -x sshd; sleep 1; /usr/sbin/sshd'
rec src-rsync-version INFO "$(dx $SRC bash -c 'rpm -q rsync; head -1 /usr/share/doc/rsync/support/rrsync' | tr '\n' ' ')"
rec src-permitrootlogin INFO "$(dx $SRC bash -c '/usr/sbin/sshd -T 2>/dev/null | grep -i ^permitrootlogin')"
# 전용 계정(셸은 강제 명령 실행에 필요, 비밀번호 잠김) + 게이트(root 소유, 계정은 읽기·실행만) + 게이트 로그
dx $SRC bash -c "id $SU >/dev/null 2>&1 || useradd -r -m -d /home/$SU -s /bin/bash -c 'GitLab 이관 rsync(강제 명령 전용)' $SU
  mkdir -p $SB /var/log/gitlab-migration"
timeout 60 docker cp ../source/rsync-gate.sh $SRC:$SB/rsync-gate.sh
timeout 60 docker cp ../source/gate.env.sample $SRC:$SB/gate.env
dx $SRC bash -c "sed -i 's/\r$//' $SB/rsync-gate.sh $SB/gate.env; chown -R root:$SU $SB; chmod 750 $SB $SB/rsync-gate.sh; chmod 640 $SB/gate.env
  [ -f /var/log/gitlab-migration/rsync-gate.log ] || install -m 600 -o $SU -g $SU /dev/null /var/log/gitlab-migration/rsync-gate.log"
fi
FP=$(dx $SRC ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}')
{ tr -d '\r' < env.server-rsync.local; echo "SRC_SSH_HOSTKEY_FP=$FP"; } > "$SERVER_ENV"   # run-step.sh가 컨테이너에 넣는 대상 env

if [ -z "${RESUME:-}" ]; then
# 백업 + 쓰기 중지(컷오버 모드: 끝나도 중지 유지) → 확인 → 11-unfreeze(롤백 경로)
c0=$(cron_on); echo "$c0" > work/.cron-before; say "백업 전 켜진 cron: $c0"
step src-10-backup $SRC source/10-backup.sh 3600 "-e WRITE_FREEZE=1 -e FREEZE_KEEP_STOPPED=1 -e EXPORT_GROUP=$SU"
check freeze-order "grep -q 'Sidekiq cron' last-rsync-src-10-backup.log && grep -q 'enqueued=0 busy=0' last-rsync-src-10-backup.log && grep -q '쓰기 중지 완료' last-rsync-src-10-backup.log" "cron 끔 → puma 중지 → 큐 0 → sidekiq 중지 로그"
c1=$(cron_on); ps1=$(puma_state | tr '\n' ' ')
check freeze-kept "[ \"$c1\" = 0 ] && grep -q down <<<'$ps1' && [ \"\$(dx $SRC curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8880/users/sign_in)\" != 200 ]" "백업 뒤 cron 켜진 것 $c0→$c1, puma $ps1, 웹 응답 없음"
fi
c0=$(cat work/.cron-before)
step src-11-unfreeze $SRC source/11-unfreeze.sh 1200
c2=$(cron_on)
check unfreeze-restored "[ \"$c2\" = \"$c0\" ] && [ \"\$(dx $SRC curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8880/users/sign_in)\" = 200 ]" "되돌린 뒤 cron $c2(백업 전 $c0), 로그인 화면 200"
dx $SRC sh -c "$fp" > .src-fp.after
check source-unchanged "cmp -s .src-fp.before .src-fp.after" "gitlab.rb·secrets sha256, rpm, backups 링크 상태, 서비스 상태 전후 동일"
rm -f .src-fp.before .src-fp.after
rm -f work/.cron-before
BID=$(dx $SRC cat /BACKUP/migration/LATEST | tr -d '\r\n')
say "새 묶음: $BID"
check bundle-group-read "dx $SRC bash -c 'runuser -u $SU -- test -r /BACKUP/migration/$BID/SHA256SUMS && runuser -u $SU -- test -r /BACKUP/migration/LATEST && [ \"\$(stat -c %a:%G /BACKUP/migration/$BID)\" = 750:$SU ]'" "묶음 750/640 그룹 $SU"
w=$(dx $SRC bash -c "/usr/sbin/sshd -T | grep -i ^allowusers; true")
rec src-allowusers INFO "${w:-AllowUsers 없음}"

# ---- 2) 대상 ----
if [ "${KEEP_TARGET:-0}" != 1 ]; then
  timeout 120 docker rm -f $TGT >/dev/null 2>&1 || true
  timeout 120 docker run -d --name $TGT --hostname $TGT --network $NET -p 18185:8880 --shm-size 256m \
    --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock \
    -v "$HOSTPATH/cache:/opt/mig-cache:ro" local/mig-nexus-rocky95:1 >/dev/null
  sleep 5
fi
# EC2 쪽 키 생성(README 절차). 비공개 키는 대상 컨테이너 밖으로 나가지 않음
DX_TIMEOUT=900 dx $TGT bash -c 'command -v ssh-keygen >/dev/null || dnf -y -q "--setopt=*.skip_if_unavailable=True" install openssh-clients >/dev/null
  install -d -m 700 /root/.ssh; [ -f /root/.ssh/gitlab-mig ] || ssh-keygen -q -t ed25519 -N "" -C gitlab-migration -f /root/.ssh/gitlab-mig; chmod 600 /root/.ssh/gitlab-mig'
TIP=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" $TGT)
PUB=$(dx $TGT cat /root/.ssh/gitlab-mig.pub)
dx -e L="from=\"$TIP\",command=\"$SB/rsync-gate.sh\",no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc $PUB" -e SU=$SU $SRC bash -c \
  'h=/home/$SU/.ssh; install -d -m 700 -o $SU -g $SU $h; printf "%s\n" "$L" > $h/authorized_keys; chown $SU:$SU $h/authorized_keys; chmod 600 $h/authorized_keys'

step 00-preflight $TGT server/00-preflight.sh 1800
check awscli-not-installed "! dx $TGT sh -c 'command -v aws' >/dev/null" "rsync 모드는 aws cli 설치 안 함"
step 01-install $TGT server/01-install.sh 3600

# 중단 → 이어받기 (묶음을 100KB/s로 받다가 10초 뒤 끊음. 회선 끊김 대역)
say "1차 pull 중단(bwlimit 100KB/s, 10초 뒤 종료)"
ALLOW_FAIL=1 step 01r-interrupted $TGT server/01r-rsync-pull.sh 10 "-e RSYNC_BWLIMIT=100"
# timeout 은 docker exec 만 끊음 → 컨테이너 안 01r·rsync 를 TERM(rsync는 받다 만 파일을 .rsync-partial 에 남김)
dx $TGT bash -c 'pkill -TERM -f "[0]1r-rsync-pull.sh"; pkill -TERM -x rsync; sleep 3; pgrep -x rsync >/dev/null && pkill -KILL -x rsync; true'
part=$(dx $TGT bash -c "find /var/opt/gitlab/backups/.mig-$BID/.rsync-partial -type f -printf '%s\n' 2>/dev/null | sort -n | tail -1")
check rsync-partial-kept "[ \"\${part:-0}\" -gt 0 ]" "중단 뒤 .rsync-partial 에 ${part:-0} bytes 남음"
step 01r-resume $TGT server/01r-rsync-pull.sh 600
m=$(grep -oE 'Matched data: [0-9,]+' last-rsync-01r-resume.log | tr -d , | awk '{s+=$3} END{print s+0}')
check rsync-resume-reused "[ \"$m\" -gt 0 ]" "이어받기 Matched data ${m} bytes(받다 만 부분 재사용)"
check stage-perms "dx $TGT bash -c 'd=/var/opt/gitlab/backups/.mig-$BID; [ \"\$(stat -c %a:%U \$d)\" = 700:root ] && [ -z \"\$(find \$d -type f ! -perm 600)\" ] && [ ! -e \$d/.rsync-partial ]'" "받은 묶음 700/600 root, .rsync-partial 정리"
step 01r-rerun $TGT server/01r-rsync-pull.sh 300
check 01r-rerun-skipped "grep -q '건너뜀' last-rsync-01r-rerun.log"

# ---- 3) 게이트 제한·호스트 키 고정 ----
S="ssh -i /root/.ssh/gitlab-mig -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/var/lib/gitlab-migration/known_hosts.src"
w=$(dx $TGT bash -c "$S $SU@$SRC id 2>&1; echo rc=\$?" | tail -2 | tr '\n' ' ')
check gate-deny-command 'grep -q denied <<<"$w" && grep -q rc=1 <<<"$w"' "임의 명령(id): $w"
w=$(dx $TGT bash -c "echo x > /tmp/w.txt; rsync -e '$S' /tmp/w.txt $SU@$SRC:$BID/ 2>&1 | head -2; echo rc=\${PIPESTATUS[0]}" | tr '\n' ' ')
check gate-deny-write 'grep -qiE "denied|read-only" <<<"$w" && ! dx $SRC test -e /BACKUP/migration/$BID/w.txt' "쓰기(push): ${w:0:140}"
w=$(dx $TGT bash -c "rsync -e '$S' --list-only $SU@$SRC:../ 2>&1 | head -3; echo rc=\${PIPESTATUS[0]}" | tr '\n' ' ')
check gate-deny-outside 'grep -qE "rc=[1-9]" <<<"$w" && ! grep -qE "gitlab-migration-scripts|backups" <<<"$w"' "묶음 밖(../): ${w:0:140}"
w=$(dx $TGT bash -c "rsync -e '$S' $SU@$SRC:/etc/gitlab/gitlab-secrets.json /tmp/x.json 2>&1 | head -2; echo rc=\${PIPESTATUS[0]}; test -e /tmp/x.json && echo GOT; rm -f /tmp/x.json" | tr '\n' ' ')
check gate-deny-absolute 'grep -qE "rc=[1-9]" <<<"$w" && ! grep -q GOT <<<"$w"' "절대경로(/etc/gitlab/gitlab-secrets.json): ${w:0:140}"
w=$(dx $TGT bash -c "$S -t $SU@$SRC 2>&1 | tail -1; echo rc=\$?" | tr '\n' ' ')
check gate-deny-shell 'grep -q denied <<<"$w"' "대화형 셸: ${w:0:100}"
w=$(dx $TGT bash -c "$S root@$SRC list 2>&1 | tail -1; echo rc=\$?" | tr '\n' ' ')
check root-login-denied 'grep -q "Permission denied" <<<"$w"' "root 접속(PermitRootLogin no): ${w:0:100}"
w=$(dx $TGT bash -c "printf '$SRC ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake\n' > /tmp/kh; ssh -i /root/.ssh/gitlab-mig -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/tmp/kh $SU@$SRC list 2>&1 | tail -1; rm -f /tmp/kh")
check hostkey-pinned 'grep -qiE "verification failed|has changed|REMOTE HOST IDENTIFICATION" <<<"$w"' "다른 호스트 키: ${w:0:100}"
w=$(dx $TGT bash -c "f=/opt/gitlab-migration/server/env; sed -i 's/^SRC_SSH_HOSTKEY_FP=.*/SRC_SSH_HOSTKEY_FP=SHA256:wrongwrongwrong/' \$f; cd /opt/gitlab-migration/server; timeout 120 bash ./00-preflight.sh >/tmp/pf.log 2>&1; echo rc=\$?; grep -o '지문 불일치[^(]*' /tmp/pf.log | head -1; rm -f /tmp/pf.log")
check preflight-fp-mismatch 'grep -q rc=1 <<<"$w" && grep -q "지문 불일치" <<<"$w"' "지문이 다르면 00 중단: $(tr '\n' ' ' <<<"$w")"

# ---- 4) 복원·검증 ----
step 02-restore $TGT server/02-restore.sh 7200
check s3-not-used "! grep -qE 's3://|aws s3' last-rsync-02-restore.log && grep -q 'S3 내려받기 없음' last-rsync-02-restore.log" "02 로그에 S3 경로 없음"
check stage-cleaned "! dx $TGT test -e /var/opt/gitlab/backups/.mig-$BID && dx $TGT test -f /var/opt/gitlab/backups/${BID}_gitlab_backup.tar" "복원 후 받은 묶음 삭제(STAGE_CLEANUP=1), tar는 BACKUP_DIR"
check ebs-snapshot-hint "grep -q 'EBS 볼륨 스냅샷' last-rsync-02-restore.log" "02 끝에 스냅샷 권장 안내"
check ssh-hostkeys-default-none "grep -q 'SSH 호스트 키 배치 안 함(SSH_HOST_KEYS=none' last-rsync-02-restore.log && [ \"\$(dx $TGT ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print \$2}')\" != '$FP' ]" "기본 none → 대상 sshd 키는 소스 키로 안 바뀜"
step 04-verify-restored $TGT server/04-verify.sh 1800 "-e EXPECT_VERSION=17.1.2 -e EXPECT_EDITION=ce"
w=$(dx $SRC curl -s -o /dev/null -w '%{http_code}' http://$TGT:8880/-/readiness || true)
wl=$(dx $TGT grep -F monitoring_whitelist /etc/gitlab/gitlab.rb | tail -1)
check monitoring-whitelist '[ "$w" = 200 ] && grep -qF "172.16.0.0/12" <<<"$wl"' "다른 호스트(ALB 대역 흉내)에서 /-/readiness HTTP $w, gitlab.rb: $wl"

say "재실행 안전성"
step rerun-00 $TGT server/00-preflight.sh 900
step rerun-01 $TGT server/01-install.sh 600
step rerun-01r $TGT server/01r-rsync-pull.sh 300
step rerun-02 $TGT server/02-restore.sh 600
check rerun-skipped "grep -q '건너뜀' last-rsync-rerun-01.log && grep -q '건너뜀' last-rsync-rerun-01r.log && grep -q '건너뜀' last-rsync-rerun-02.log"

# 패키지 고정 함수(03 끝에서 호출) 단독 확인: 고정 뒤 일반 dnf는 gitlab 패키지를 거부, 스크립트 방식(--disableexcludes=main)은 허용
rpmf=/opt/mig-cache/gitlab-ee-17.1.2-ee.0.el9.x86_64.rpm
w=$(DX_TIMEOUT=600 dx $TGT bash -c "cd /opt/gitlab-migration/server && . ./lib.sh && STEP_NAME=lock-test && load_env && lock_gitlab_pkg && grep -n gitlab /etc/dnf/dnf.conf
  echo '--- plain'; dnf -y --assumeno install $rpmf 2>&1 | grep -iE 'exclud|filtered|Nothing to do|Operation aborted|Upgrading|Installing' | head -3
  echo '--- disableexcludes'; dnf -y --assumeno --disableexcludes=main install $rpmf 2>&1 | grep -iE 'exclud|filtered|Operation aborted|Upgrading|Installing' | head -3; true")
echo "$w" | sed 's/^/    /'
check pkg-lock "grep -q 'excludepkgs=gitlab-ce,gitlab-ee' <<<\"\$w\" && sed -n '/--- plain/,/--- disable/p' <<<\"\$w\" | grep -qiE 'exclud|filtered|Nothing to do' && sed -n '/--- disableexcludes/,\$p' <<<\"\$w\" | grep -qiE 'Operation aborted|Installing|Upgrading'" "dnf.conf excludepkgs, 일반 dnf 거부·--disableexcludes=main 허용"

# 비밀값·비공개 키 노출
leak=0
dx -e VERIFY_PASS $TGT bash -c 'grep -rlF -- "$VERIFY_PASS" /var/log/gitlab-migration /var/lib/gitlab-migration 2>/dev/null' && leak=1
dx $TGT bash -c 'grep -rl "PRIVATE KEY" /var/log/gitlab-migration /var/lib/gitlab-migration 2>/dev/null' && leak=1
grep -lF -- "$VERIFY_PASS" "$HERE"/last-rsync-*.log >/dev/null 2>&1 && leak=1
grep -l 'PRIVATE KEY' "$HERE"/last-rsync-*.log >/dev/null 2>&1 && leak=1
check secrets-not-logged "[ $leak = 0 ]" "대상 로그·state, 호스트 로그에서 VERIFY_PASS·비공개 키 검색"
dx $SRC tail -8 /var/log/gitlab-migration/rsync-gate.log | cut -c1-150 | sed 's/^/    gate: /'

# ---- 5) 정리 절차(README "정리 절차" 소스 쪽 그대로) → 접속 거부 ----
dx $SRC bash -c "sed -i '/ gitlab-migration\$/d' /home/$SU/.ssh/authorized_keys; rm -rf $SB; userdel -r $SU; rm -f /etc/ssh/sshd_config.d/00-onprem-mock.conf; true"
w=$(dx $TGT bash -c "$S $SU@$SRC list 2>&1 | tail -1; echo rc=\$?" | tr '\n' ' ')
check revoke-denied 'grep -qE "Permission denied|rc=255" <<<"$w"' "회수 후 접속: ${w:0:100}"
rm -f "$SERVER_ENV"
say "결과: $RESULTS"; cat "$RESULTS"
