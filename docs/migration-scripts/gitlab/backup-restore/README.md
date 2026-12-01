# GitLab 백업·전송(rsync/S3)·복원·단계 업그레이드 이관 스크립트

온프레미스 GitLab CE 17.1.2(Rocky 9.5, <온프렘-GitLab-IP>) → AWS EC2(Rocky 9.5) 이관 스크립트.
방식: **백업 → 전송(rsync 또는 S3) → 같은 버전 복원 → CE→EE 전환 → 공식 stop 단계 업그레이드(→ EE 19.5.4)**. Direct Transfer 방식(`gitlab-dx/`)의 대안. 로컬 검증 결과는 `RESULT.md`.

- 전송 방식 `TRANSFER_MODE`: **`rsync`(프로젝트 결정 — 대상 EC2가 SSH로 소스 묶음을 pull, 아래 "rsync 경로")** | `s3`(기본값, 기존 호환. source/20-upload → S3 → 02가 내려받음)
- 검증 범위(2026-11-26): **백업 → S3 → 복원 → 검증(00~02, 04) → 업그레이드(03, CE 17.1.2 → EE 19.5.4 11단계) → 최종 검증까지 로컬 통과**
- 검증 범위(2026-12-01, rsync): **백업 → rsync pull(중단·이어받기 포함) → 복원 → 검증(00·01·01r·02·04) 로컬 통과**. 03은 전송 방식과 무관해 s3 경로 결과로 갈음

## 구성

```
source/            온프레미스(소스) 또는 점프 서버에서 실행
  env.sample       설정 예시 (cp env.sample env && chmod 600 env)
  10-backup.sh     [승인] 사전 점검(버전·backup_path 링크·용량·/BACKUP 공용 경고) → (WRITE_FREEZE=1) 쓰기 중지 → 백업 직전 수치·HEAD 기록
                   → gitlab-backup create STRATEGY=copy → /etc/gitlab 전체+sshd 호스트 키 tar(600) → SHA256SUMS
  11-unfreeze.sh   쓰기 중지 해제(롤백): puma·sidekiq 기동, 10이 끈 cron만 다시 켬
  20-upload.sh     (s3 모드 전용) sha256 재확인 → aws s3 cp(SSE, 멀티파트·재시도) → 크기 비교. 이미 올라간 파일은 건너뜀
  rsync-gate.sh    (rsync 모드) SSH 강제 명령: rrsync -ro /BACKUP/migration(읽기 전용·묶음 디렉터리 밖 차단) + latest·list만 허용
  gate.env.sample  (rsync 모드) 게이트 설정(묶음 위치·rrsync 경로·nice/ionice·로그)
server/            대상 EC2(Rocky 9.5)에서 root로 번호 순서대로 실행
  env.sample       설정 예시 (TRANSFER_MODE=rsync 권장값)
  lib.sh           공통: 설정 로드, 로그(tee), 단계 기록, 승인, S3, RPM 설치(서명 확인), 응답 대기, 비교 수치, gitlab.rb 생성
  rsync-lib.sh     (rsync 모드) 호스트 키 지문 고정·ssh/rsync 옵션·게이트 호출·원격 파일 목록
  gitlab.rb.tmpl   대상 gitlab.rb 템플릿(온프렘 항목 + env 값)
  00-preflight.sh  OS·CPU·메모리·디스크·tar 복원 옵션 시험·기존 설치 점검, BACKUP_ID 결정
                   s3: aws cli(없으면 설치)·S3 객체 / rsync: rsync·ssh 설치, 호스트 키 지문, 게이트 응답, 원격 묶음 완료·크기, 받는 곳 여유
  01-install.sh    템플릿으로 gitlab.rb 생성 → 백업과 같은 CE 17.1.2 설치
  01r-rsync-pull.sh (rsync 모드) 묶음 pull(이어받기 --partial-dir, RSYNC_BWLIMIT) → SHA256SUMS 확인 → 700/600 → .done
  02-restore.sh    [승인] 묶음 확보(s3: S3 다운로드 / rsync: 01r 사본)·sha256 → secrets·ssl·trusted-certs·SSH 호스트 키 배치 → 소스 gitlab.rb+템플릿
                   → reconfigure → puma·sidekiq 중지 → GITLAB_ASSUME_YES=1 gitlab-backup restore → ANALYZE
                   → reconfigure → start → gitlab:check SANITIZE=true → gitlab:doctor:secrets → 받아 둔 묶음 삭제(STAGE_CLEANUP=1)
  03-upgrade.sh    [승인] CE→EE(같은 버전) → stop 순서대로 설치(18.x 전 git_data_dirs 전환), stop마다 마이그레이션·BBM 완료 대기·소요 기록
                   → 끝나면 gitlab 패키지 고정(dnf excludepkgs). 18.0 전 PostgreSQL 16.5 이상 확인
  04-verify.sh     버전·BBM·수치 19종(소스 백업 직전 값)·프로젝트별 HEAD·웹 로그인·git clone(+fsck)·LFS pull·SSH 호스트 키
local-test/        로컬 Docker 검증 (run-all.sh = s3 경로, run-rsync.sh = rsync 경로)

## "복원할 때 설치가 필요한가?" → 필요함 (같은 버전·에디션을 먼저 설치)

- 백업은 **데이터만** 담음. 패키지(바이너리)·설정·secrets·TLS/SSH 키는 들어가지 않음
  - 공식 문서(backup_gitlab): "The backup Rake task GitLab provides does not store your configuration files." 최소 `/etc/gitlab/gitlab-secrets.json`, `/etc/gitlab/gitlab.rb`, TLS 키·인증서(`/etc/gitlab/ssl`, `/etc/gitlab/trusted-certs`), SSH 호스트 키를 따로 백업하라고 함 → `10-backup.sh`가 `/etc/gitlab` 전체 + `/etc/ssh/ssh_host_*`를 별도 tar(600)로 묶음
  - secrets가 없으면 DB의 암호화 값(CI 변수, 2FA, 토큰, 웹훅 토큰 등)을 복호화하지 못함 → 02가 `gitlab:doctor:secrets`로 확인
- 복원 대상은 **이미 설치된 같은 버전·같은 종류**여야 함
  - 공식 문서(restore_gitlab): "The restore process requires an existing GitLab installation of the same version as the backup.", "You can only restore a backup to exactly the same version and type (CE or EE) of GitLab on which it was created." 다르면 "GitLab version mismatch"로 중단
- 그래서 대상에는 최신판(19.5.4)이 아니라 **CE 17.1.2 설치 → 복원 → EE 전환 → 단계 업그레이드** 순서가 필요함
- 반론: 대상 EC2를 17.1.2부터 10단계 올리는 시간(로컬 실측은 RESULT.md)이 Direct Transfer보다 길 수 있음. 대신 데이터(토큰·배포 키·웹훅·LFS 등)가 빠짐없이 옮겨짐

## 공식 문서 근거 (2026-11-26 확인)

| 항목 | 문서 | 스크립트 반영 |
|---|---|---|
| 백업 범위·STRATEGY=copy | administration/backup_restore/backup_gitlab | 10: STRATEGY=copy, 설정 별도 tar, 여유 공간 ×2.1 점검 |
| 백업 위치 | backup_gitlab(`backup_path` 키가 로컬 위치 결정, 실행 시 변수 `DIRECTORY`는 원격 업로드용) | gitlab.rb는 그대로 두고 끊어진 링크 자리에 임시 링크(아래 "백업 경로") |
| 복원 절차 | administration/backup_restore/restore_gitlab | 02: 위 순서 그대로 |
| CE→EE 전환 | update/convert_to_ee/package | 03: 같은 버전 EE 설치 → reconfigure |
| 특정 버전 설치·skip-auto-backup | update/package | `dnf install gitlab-ee-<ver>-ee.0.el9`, `/etc/gitlab/skip-auto-backup` |
| 업그레이드 stop | update/upgrade_paths | 17.3.7 → 17.5.5 → 17.8.7 → 17.11.7 → 18.2 → 18.5 → 18.8 → 18.11 → 19.2 → 19.5.4 |
| BBM 대기 | update/background_migrations | 19.5+: `gitlab-rake gitlab:background_migrations:wait`(19.5 도입, `timeout`으로 감쌈). 이전: `gitlab-psql`로 `status NOT IN (3, 6)` 0행까지 폴링 |
| git_data_dirs 제거 | update/versions/gitlab_18_changes, omnibus 설정 문서 | 18.0에서 제거 확인 → 03이 18.x 첫 stop 전에 `gitaly['configuration'] = { storage: [{ name: 'default', path: '<경로>/repositories' }] }`로 전환("/repositories 접미사를 붙여야 함") 후 HEAD 재비교 |
| PostgreSQL 자동 업그레이드 | administration/package_information/postgresql_versions | 17.11에서 PG 16, 18.11에서 PG 17(단일 노드) → 03이 18.0 전 PG≥16.5(gitlab_18_changes "at least version 16.5"), 19.0 전 PG≥17 확인 |
| 19.0 차단 요소 | update/versions/gitlab_19_changes | gitlab.rb `mattermost[...]` 남으면 reconfigure 중단 → 03 가드(온프렘은 해당 없음) |
| tar 복원 실패 | gitlab-org/gitlab#587492, MR !245778 | EL9 tar 1.34-9 이상에서 "gtar: .: Cannot unlink: Invalid argument" → 02가 사전 시험 후 대응(아래) |

- 18.x·19.2 패치 번호: packages.gitlab.com `gitlab-ee/el/9/x86_64` 저장소 메타데이터(primary.xml)의 minor별 최신(2026-11-26): 18.2.8, 18.5.7, 18.8.11, 18.11.15, 19.2.11. 최종은 프로젝트 결정값 19.5.4
- 17.1.8 stop: `ci_pipeline_messages`가 150만 행 넘는 인스턴스만 필요(gitlab_17_changes) → 10이 행 수를 backup-meta.env에 남기고 03이 넘으면 중단(온프렘 파이프라인 178개라 해당 없을 것으로 추정)
- BBM status 값: 17.1.2 패키지 소스(`batched_migration.rb`)로 확인 — 0 paused, 1 active, 3 finished, 4 failed, 5 finalizing, 6 finalized

## 실행 순서

### 1) 소스(온프레미스)
```bash
sudo -i
cd /opt/gitlab-migration                  # backup-restore/의 source/·server/를 복사한 위치(source가 ../server/lib.sh를 씀)
cp source/env.sample source/env && chmod 600 source/env && vi source/env
source/10-backup.sh                       # 승인 1: 백업 시작 → /BACKUP/migration/<BACKUP_ID>/
```
- (TRANSFER_MODE=s3) 업로드 방법 A(소스에 aws cli가 있을 때): 소스에서 `source/20-upload.sh`. rsync 모드는 아래 "rsync 경로"
- (TRANSFER_MODE=s3) 업로드 방법 B(소스에 aws cli 없음 — 온프렘 현재 상태): 소스에 패키지를 설치하지 않고 점프 서버 경유
  ```bash
  # 점프 서버(AWS 접근 가능, IAM 역할 또는 AWS_* 환경변수)에서. 온프렘은 PermitRootLogin no → root 대신
  # 아래 "rsync 경로"의 전용 계정·게이트를 그대로 씀(from= 에 점프 서버 IP, 경로는 /BACKUP/migration 기준 상대경로)
  rsync -rt --chmod=D700,F600 -e "ssh -i <전용 키>" gitlab-migration@<온프렘-GitLab-IP>:<BACKUP_ID> /BACKUP/migration/
  echo <BACKUP_ID> > /BACKUP/migration/LATEST
  source/20-upload.sh
  # 업로드 확인 후 점프 서버 사본 삭제(secrets 포함)
  ```
- 업로드 후 소스의 묶음은 보존 정책에 따라 삭제(백업 tar·secrets 포함)

### 2) 대상 EC2 (s3. rsync는 아래 "실행 순서 (rsync)")
```bash
sudo -i
cd /opt/gitlab-migration/server
cp env.sample env && chmod 600 env && vi env    # EXTERNAL_URL(임시 도메인), REPO_DATA_DIR, NGINX_*, S3_*, VERIFY_*
read -rs VERIFY_PASS; export VERIFY_PASS         # 검증 계정 비밀번호(Secrets Manager 등)
./00-preflight.sh
./01-install.sh
./02-restore.sh        # 승인 2: 복원(대상 DB·저장소 덮어씀)
EXPECT_VERSION=17.1.2 EXPECT_EDITION=ce ./04-verify.sh   # 복원 직후 검증
./03-upgrade.sh        # 승인 3: CE→EE + 10단계 업그레이드(로컬 약 4시간). 끊기면 그대로 다시 실행
EXPECT_VERSION=19.5.4 EXPECT_EDITION=ee ./04-verify.sh   # 최종 검증
```
- 03은 오래 걸리므로 `tmux`/`screen` 안에서 실행. 무인 실행은 `AUTO_APPROVE=1`
- 컷오버(DNS 전환, external_url을 `https://gitlab.example.com`으로 바꾸고 reconfigure)는 범위 밖. 컷오버 때는 소스 쓰기 중지(`WRITE_FREEZE=1 FREEZE_KEEP_STOPPED=1 source/10-backup.sh`, 아래 "쓰기 중지") → 전송 → 대상 새로 설치 00~04를 다시 함(백업은 증분 복원 불가)

## 쓰기 중지 (컷오버 최종 백업, source/10-backup.sh `WRITE_FREEZE=1`)

- 이유: 공식 문서(backup_gitlab)는 일관된 백업에 "no pending or running background jobs"를 요구하고, migrate_to_new_server는 Cron 끄기 → Sidekiq 큐 0 → 서비스 중지 → 백업 순서를 씀. CE 17.1.2에는 maintenance mode(EE 기능)가 없음. 운영 중 백업이면 백업 중 들어온 push·MR이 대상에 없고 04 수치·HEAD가 어긋남
- 순서(10이 승인 1 뒤, 수치·HEAD 기록 **전**에 실행)
  1. 켜져 있는 Sidekiq cron만 끔(`Sidekiq::Cron::Job#disable!`). 끈 이름은 `/var/lib/gitlab-migration/freeze-cron-disabled.txt`(600)
  2. `gitlab-ctl stop puma` → 웹·API·git HTTP·git SSH(gitlab-shell → 내부 API) 모두 차단(새 쓰기 없음)
  3. Sidekiq 큐(enqueued)·실행 중(busy) 0까지 대기(`FREEZE_DRAIN_TIMEOUT`, 기본 1800s. 넘으면 중단)
  4. `gitlab-ctl stop sidekiq` → 수치·HEAD 기록 → `gitlab-backup create`
- 끝난 뒤(성공·실패 공통): `FREEZE_KEEP_STOPPED=1`(컷오버)이면 **중지 유지**(소스는 읽기 전용으로 남김, 로그에 WARN), `0`이면 다시 기동하고 끈 cron만 다시 켬
- 롤백(컷오버 포기): `source/11-unfreeze.sh` → puma·sidekiq 기동, 10이 끈 cron만 다시 켬(원래 꺼져 있던 cron은 그대로). 대상 오픈 뒤에는 소스를 다시 열지 않음
- 기본 `WRITE_FREEZE=0`: 리허설은 운영 중 백업(서비스 중지 없음, 시작 때 WARN). 소스 서비스 중지는 예외 변경이므로 컷오버 계획에 승인 받을 것
- 반론: 앞단 Apache vhost만 503으로 돌리면 서비스 중지 없이 막을 수 있으나 8880 직접 호출이 남아 불완전 → puma 중지를 씀

## rsync 경로 (TRANSFER_MODE=rsync, 프로젝트 결정)

대상 EC2가 온프렘 GitLab에 SSH로 접속해 `10-backup.sh`가 만든 묶음(`/BACKUP/migration/<BACKUP_ID>/`)을 직접 pull함. 필요한 네트워크는 **대상 EC2 → 온프렘 TCP 22 하나**. S3·점프 서버·aws cli는 쓰지 않음. 설계는 Nexus rsync 경로(`nexus/backup-restore/`)와 같음(게이트 + rrsync 읽기 전용 + 호스트 키 지문 고정)

### S3 vs rsync 선택 근거

| 기준 | s3 | rsync |
|---|---|---|
| 네트워크 승인 | 점프 서버(또는 소스) → S3 HTTPS 아웃바운드 | **온프렘 인바운드 TCP 22**(출발지 = EC2 사설 IP 하나) |
| 소스 예외 변경 | 없음(점프 경유) 또는 aws cli 설치 | 전용 계정 + authorized_keys 1줄 + 게이트 파일 2개 + 묶음 그룹 읽기(rsync는 온프렘에 3.2.3 설치돼 있음) |
| 전송 홉 | 소스 → 점프(rsync) → S3(업로드) → EC2(다운로드): 90G를 3번 옮김 | 소스 → EC2 1번 |
| 준비물 | 버킷·SSE·버킷 정책·IAM 역할(점프·EC2) | 키 1쌍, 호스트 키 지문 |
| 전송 시간(추정, 90G) | 점프 15~25분 + 업로드 30분~2.5시간 + 내려받기 약 10분 | 회선 속도 1회: 1Gbps 약 15~20분, 100Mbps 약 2시간 |
| 비밀값(secrets·LDAP bind) 경로 | S3에 남음(SSE·버킷 정책 필요), 점프 사본 삭제 필요 | SSH 암호화 전송만, 대상 스테이징 700/600·복원 후 삭제 |
| 이어받기 | 파일 단위 재전송 | 파일 안 이어받기(`--partial-dir`) |
| 사본 보관 | S3 사본으로 재복원·리허설 재사용 | 소스 `/BACKUP/migration` 묶음이 남아 있는 동안 `FORCE=1 ./01r-rsync-pull.sh`로 다시 받음(소스 중지 불필요) |
| 소스 부하 | 점프 rsync 읽기 | 게이트의 nice/ionice + `RSYNC_BWLIMIT` |

- 결정: rsync — 홉이 1개라 전송 시간이 가장 짧고, 버킷·IAM 준비가 없으며, secrets가 S3에 남지 않음
- 반론: 온프렘 인바운드 22 승인과 전용 계정·키 등록(강제 명령으로 제한해도)이 보안 심사에서 막히면 일정이 늦어짐 → 그때는 `TRANSFER_MODE=s3`(점프 서버 경유)로 바꾸면 됨(스크립트는 두 경로 모두 유지)

### 소스 예외 변경 (승인 받을 항목, 정리 절차로 원상복구)

| # | 변경 | 내용 | 원상복구 |
|---|---|---|---|
| 1 | rsync·rrsync | 온프렘은 rsync 3.2.3 설치돼 있음(`rpm -q rsync`로 재확인, 없으면 `dnf install rsync`). rrsync는 `/usr/share/doc/rsync/support/rrsync`(3.2.3=perl, 3.2.4+=python3 → 게이트가 첫 줄 #!의 해석기로 실행). `tsflags=nodocs` 설치면 빠짐 → `dnf reinstall rsync --setopt=tsflags=` | 새로 설치했을 때만 `dnf remove rsync` |
| 2 | 전용 계정 `gitlab-migration` | 온프렘 `PermitRootLogin no` → root 불가. `useradd -r -m -s /bin/bash gitlab-migration`(셸은 강제 명령 실행에 필요, 비밀번호 없음=잠김). `sshd -T \| grep -iE '^allow(users\|groups)'`에 걸리면 추가(sshd 변경 = 별도 예외) | `userdel -r gitlab-migration` |
| 3 | 묶음 그룹 읽기 | 10-backup.sh `EXPORT_GROUP=gitlab-migration` → `/BACKUP/migration`·묶음 디렉터리 750, 파일·LATEST 640(그룹 gitlab-migration). sudo 규칙은 쓰지 않음(sudo rsync는 rrsync 제한을 우회할 여지) | 묶음 삭제 시 함께 사라짐. `/BACKUP/migration` 은 `chgrp root; chmod 700` |
| 4 | 게이트 | `/BACKUP/gitlab-migration-scripts/`(750 root:gitlab-migration)에 `rsync-gate.sh`(750)·`gate.env`(640). 게이트 로그 `/var/log/gitlab-migration/rsync-gate.log`(600, 계정 소유) | `rm -rf /BACKUP/gitlab-migration-scripts`(로그는 보관) |
| 5 | authorized_keys | `~gitlab-migration/.ssh/authorized_keys`(600) 한 줄(아래) | 계정 삭제로 함께 삭제(계정을 남기면 `sed -i '/ gitlab-migration$/d'`) |
| 6 | 방화벽 | 온프렘 인바운드 TCP 22, 출발지 EC2 사설 IP만 | 규칙 회수 |
| 7 | (컷오버) 쓰기 중지 | 위 "쓰기 중지": cron 끔, puma·sidekiq 중지 | 오픈 판정 전 롤백이면 `source/11-unfreeze.sh` |

```
from="<EC2 사설 IP>",command="/BACKUP/gitlab-migration-scripts/rsync-gate.sh",no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc ssh-ed25519 AAAA... gitlab-migration
```
- 게이트가 허용하는 것: `rsync --server --sender`(→ `rrsync -ro /BACKUP/migration`, `..`·밖 경로 거부), `latest`(LATEST 내용), `list`(묶음 ID·크기·완료 여부). 그 밖의 명령·쓰기(push)·대화형 셸은 `denied`
- Nexus와 달리 소스 중지·기동 명령은 게이트에 없음(쓰기 중지는 운영자가 10-backup.sh로 함)
- 호스트 키 지문: 소스에서 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` → 대상 env `SRC_SSH_HOSTKEY_FP=SHA256:...`(대상은 `ssh-keyscan` 결과가 이 지문과 같을 때만 known_hosts 작성, `StrictHostKeyChecking=yes`)

### 실행 순서 (rsync)

```bash
# 대상 EC2 (root): 전용 키 생성 → 공개 키를 소스 담당에게 전달
ssh-keygen -t ed25519 -N "" -C gitlab-migration -f /root/.ssh/gitlab-mig && chmod 600 /root/.ssh/gitlab-mig
# 소스 (root): 위 예외 변경 1~6
useradd -r -m -s /bin/bash -c "GitLab 이관 rsync(강제 명령 전용)" gitlab-migration
install -d -m 750 -o root -g gitlab-migration /BACKUP/gitlab-migration-scripts
install -m 750 -o root -g gitlab-migration source/rsync-gate.sh /BACKUP/gitlab-migration-scripts/
install -m 640 -o root -g gitlab-migration source/gate.env.sample /BACKUP/gitlab-migration-scripts/gate.env
install -d -m 755 /var/log/gitlab-migration && install -m 600 -o gitlab-migration -g gitlab-migration /dev/null /var/log/gitlab-migration/rsync-gate.log
install -d -m 700 -o gitlab-migration -g gitlab-migration ~gitlab-migration/.ssh   # authorized_keys(600, 계정 소유)에 위 한 줄
# 소스: 백업(리허설: 운영 중 / 컷오버: WRITE_FREEZE=1 FREEZE_KEEP_STOPPED=1)
EXPORT_GROUP=gitlab-migration source/10-backup.sh     # 승인 1 → /BACKUP/migration/<BACKUP_ID>/ + LATEST (그룹 읽기)
# 대상 EC2 (root)
cd /opt/gitlab-migration/server
cp env.sample env && chmod 600 env && vi env  # TRANSFER_MODE=rsync, SRC_SSH_HOST, SRC_SSH_HOSTKEY_FP, RSYNC_BWLIMIT(KB/s), EXTERNAL_URL, MONITORING_WHITELIST 등
read -rs VERIFY_PASS; export VERIFY_PASS
./00-preflight.sh       # rsync·ssh 설치, 호스트 키 지문, 게이트 응답, 원격 묶음 완료·크기, 디스크(받는 곳 ≥ 묶음, /var/opt/gitlab ≥ tar×3+10G)
./01-install.sh         # 01r과 동시에 돌려도 됨(다른 셸)
./01r-rsync-pull.sh     # 끊기면 그대로 다시 실행 → 받다 만 파일부터 이어받음. 끝나면 SHA256SUMS 확인
./02-restore.sh         # 승인 2: S3 없이 01r 사본 사용. 성공하면 받아 둔 묶음 삭제(STAGE_CLEANUP=1)
EXPECT_VERSION=17.1.2 EXPECT_EDITION=ce ./04-verify.sh
#   → EBS 스냅샷(아래 "복구 지점")
./03-upgrade.sh         # 승인 3 (s3와 같음). 끝나면 gitlab 패키지 고정
EXPECT_VERSION=19.5.4 EXPECT_EDITION=ee ./04-verify.sh
```
- 받는 곳: `<STAGE_DIR>/.mig-<BACKUP_ID>/`(기본 STAGE_DIR = BACKUP_DIR `/var/opt/gitlab/backups`, 같은 파일시스템이라 tar mv가 즉시 끝남). 700/600·root 소유(`-rt --chmod=D700,F600`, 소스 소유자·권한은 받지 않음)
- sha256 불일치·누락 파일은 01r이 지우고 실패 → 다시 실행하면 그 파일만 다시 받음
- 컷오버: 쓰기 중지 백업(새 BACKUP_ID, LATEST 갱신) → 새 대상에서 00(BACKUP_ID 비우면 LATEST)~04. 다른 BACKUP_ID는 `.done` 이름이 달라 01r이 새로 받음

### 정리 절차 (컷오버·안정화 후 바로)

- 소스(위 표의 원상복구 열): `userdel -r gitlab-migration`(authorized_keys 포함), `rm -rf /BACKUP/gitlab-migration-scripts`(게이트 로그 `/var/log/gitlab-migration/rsync-gate.log`는 보관), `/BACKUP/migration` 그룹·권한 원복, 새로 설치한 rsync만 `dnf remove rsync`, 묶음 `/BACKUP/migration/<BACKUP_ID>`(백업 tar·secrets)는 보존 정책에 따라 삭제
- 방화벽: 온프렘 인바운드 22 규칙 회수
- 대상: `/root/.ssh/gitlab-mig*`, `$STATE_DIR/known_hosts.src` 삭제, env의 `SRC_SSH_*` 비움. `STAGE_CLEANUP=0`으로 남긴 묶음과 `BACKUP_DIR`의 백업 tar는 검증 후 삭제
- 로컬 검증에서 계정·게이트 삭제 후 대상 접속이 `Permission denied`로 거부되는 것까지 확인함

## 복구 지점·BBM 대기 한도·패키지 고정

- **02 직후 EBS 스냅샷(권장)**: 02가 끝에 안내 로그를 남김. 03(10단계, 5~8시간 추정)의 어느 stop에서 실패해도 이 스냅샷으로 볼륨을 만들어 17.1.2 복원 직후로 돌아감(재전송·재복원 1.5~2.5시간 절약). PG 자동 업그레이드가 있는 17.11.7·18.11.15 직후에도 찍으면 되돌아갈 지점이 더 가까워짐(03은 끊긴 곳부터 이어 하므로 03을 멈추고 찍은 뒤 다시 실행). 로컬(Docker)에서는 EBS가 없어 미검증
  ```bash
  aws ec2 create-snapshot --volume-id <데이터 EBS> --description "gitlab <BACKUP_ID> restored 17.1.2" \
    --tag-specifications 'ResourceType=snapshot,Tags=[{Key=Name,Value=gitlab-<BACKUP_ID>-17.1.2}]'
  ```
- **BBM 대기 한도 `BBM_WAIT_TIMEOUT` 기본 14400 → 5400s(1.5시간)로 낮춤**: 로컬 stop별 BBM 실측 최장 1,910s(18.8.11), 다음 1,747s(17.11.7), 나머지 1,322s 이하 → 최장의 약 2.8배. 운영은 MR 9,604·notes 18,085로 소규모라 배치 수가 몇 개 늘어나는 정도(추정). 넘으면 03이 중단만 하고(데이터 영향 없음) 다시 실행하면 그 stop의 BBM 대기부터 이어서 함 → 4시간을 기다린 뒤에야 판단하는 대신 1.5시간마다 판단자가 진행·롤백을 결정. 반론: 운영 데이터 분포에서 한 BBM이 1.5시간을 넘는 게 정상일 수 있음 → 리허설 실측 최장 × 2로 다시 맞출 것
- **업그레이드 뒤 패키지 고정**: 03 끝에서 `/etc/dnf/dnf.conf` [main]에 `excludepkgs=gitlab-ce,gitlab-ee`를 넣고(EE면 gitlab-ce 저장소 파일 삭제) OS 패치(`dnf update`·SSM Patch Manager·골든 AMI 갱신)가 gitlab-ee를 올려 필수 stop(19.8, 19.11 …)을 건너뛰지 않게 함. 스크립트의 설치는 `dnf --disableexcludes=main`을 씀 → 다음 정기 업그레이드도 `dnf --disableexcludes=main install gitlab-ee-<버전>-ee.0.el9`. versionlock 플러그인 대신 dnf 기본 기능을 써서 패키지 추가 없음

## 승인 지점 (3개)

| 단계 | 이유 |
|---|---|
| source/10 백업 시작 전 | 운영 서버 부하·디스크 사용, 임시 백업 링크 생성, (WRITE_FREEZE=1) 쓰기 중지 = 소스 서비스 중지(같은 승인에 합침) |
| server/02 복원 시작 전 | 대상 DB·저장소를 덮어씀(tar 대응이 필요하면 tar.rb 임시 수정도 표시) |
| server/03 업그레이드 시작 전 | 패키지 교체는 되돌리기 어려움(되돌리려면 01부터 다시) |

## 백업 경로 (온프렘 특이 사항)

- 온프렘 상태: gitlab.rb `backup_path` 주석(기본 `/var/opt/gitlab/backups`) → 이 경로가 `/DATA/backups`(없음)를 가리키는 **끊어진 링크** → cron 백업 실패 원인으로 추정
- `gitlab-backup create`(17.1.2)에는 로컬 저장 위치를 바꾸는 실행 옵션이 없음(소스 `lib/backup/options.rb`에서도 확인: BACKUP·STRATEGY·SKIP·DIRECTORY(원격) 등만 있음)
- 그래서 gitlab.rb를 바꾸지 않고 `BACKUP_LINK_FIX=1`이면 **`/DATA/backups` → `/BACKUP/backups` 임시 링크**를 만들고, 끝나면(실패해도) 지움(`BACKUP_LINK_CLEANUP=1`) → 소스 GitLab 설정 무변경, 파일시스템도 원상 복구
- 이 링크는 온프렘 예외 변경 1건으로 변경 기록에 올릴 것. 실행 중 cron(화·목·토 05:30 `/LOG/backup_gitlab.sh`)이 돌면 같은 디스크에 백업을 하나 더 만들려다 디스크가 모자랄 수 있음 → 그 시간대를 피함

## 온프렘 gitlab.rb 이관 항목

| 온프렘 항목(활성 설정) | 온프렘 값 | 대상 처리 | 근거·비고 |
|---|---|---|---|
| `external_url` | https://gitlab.example.com | env `EXTERNAL_URL`(임시 도메인) → 컷오버 때 원래 값 | 소스 값은 빼고 템플릿 값 사용 |
| `nginx['listen_port']`, `listen_https` | 8880, false (앞단 Apache TLS 프록시) | env `NGINX_LISTEN_PORT=8880`, `NGINX_LISTEN_HTTPS=false`. ALB가 TLS 종료 | 소스 줄은 빼고 템플릿 값 |
| `nginx['listen_addresses']` | `['*', '[::]']` | 템플릿 동일 | |
| `nginx['ssl_certificate'(_key)]` | /etc/gitlab/ssl/gitlabtest.example.com.* (listen_https=false라 실제 미사용) | `/etc/gitlab/ssl`은 그대로 배치, nginx 직접 TLS 때만 env `NGINX_SSL_*` | 인증서는 gitlabtest 이름 → 운영 인증서 확인 필요 |
| `nginx['redirect_http_to_https']` | true | `NGINX_SSL_CERT`가 있을 때만 켬 | listen_https=false에선 의미 없음 |
| `git_data_dirs` | default → /DATA/gitlab | env `REPO_DATA_DIR=/DATA/gitlab`로 같은 경로 → 18.x 전에 03이 `gitaly['configuration']` storage(`/DATA/gitlab/repositories`)로 전환 | 18.0에서 제거 |
| `gitlab_rails['ldap_enabled']`, `ldap_servers`(main: AD <온프렘-AD-IP>:389 plain, sAMAccountName) | LDAP 사용자 158명 | 소스 값 그대로 유지(bind 계정·비밀번호 포함, 파일 600). AWS에서 주소가 다르면 env `LDAP_HOST`만 덮어씀 | AWS→온프렘 AD 389 경로(VPN/DX·보안그룹) 필요, 평문 LDAP |
| `gitlab_rails['gitlab_email_*']` | enabled, from/reply_to 개인 메일 주소 | 소스 값 유지 | SMTP 설정 없음(로컬 sendmail) → EC2에 MTA 또는 SES SMTP 설정 필요 |
| `puma['port']` | 9001 | 소스 값 유지 | |
| `sidekiq['metrics_enabled']`, `listen_address` 0.0.0.0:9007, `health_checks_*` | | 소스 값 유지 | 9007은 보안그룹에서 닫을 것 |
| 시간대 `gitlab_rails['time_zone']` | 미설정(UTC) | 미설정 유지, 필요 시 env `GITLAB_TIME_ZONE` | |
| `backup_path` | 미설정(기본) | 대상도 기본 `/var/opt/gitlab/backups` | |
| `letsencrypt` | 미설정 | 템플릿에서 `false`(https external_url인데 앞단 TLS) | |
| 신뢰 프록시 | 미설정 | ALB 대역을 env `TRUSTED_PROXIES`로 | 클라이언트 IP 기록 |
| `/etc/gitlab/gitlab-secrets.json` | | 그대로 배치 | 필수 |
| `/etc/gitlab/ssl`, `trusted-certs`(비어 있음) | | 그대로 배치 | |
| SSH 호스트 키 | `/etc/ssh/ssh_host_*`(sshd 실사용) + `/etc/gitlab/ssh_host_*`(2019) | 기본 `SSH_HOST_KEYS=none`(배치 안 함). git SSH를 NLB로 열 때만 `etc-ssh` | git SSH 사용 거의 없음(gitlab-shell api 2건/30일)·ALB는 22 미지원·온프렘 호스트 개인키를 AWS로 복제하지 않음. 두 키 지문은 10이 기록 |
| 헬스체크 `monitoring_whitelist` | 미설정(127.0.0.0/8) | env `MONITORING_WHITELIST`(ALB 서브넷·VPC 대역) → 템플릿이 `['127.0.0.0/8','::1/128'] + <값>` | 밖에서는 `/-/readiness`가 404 → ALB 헬스체크 실패 방지 |
| gitlab.rb 과거본 7개, `backup/` | | 묶음에만 보관(대상 /etc/gitlab에 풀지 않음) | |

## 재실행 안전성

| 스크립트 | 재실행 동작 |
|---|---|
| 00 | 점검 반복(변경 없음) |
| 01 | `01-install.done` 또는 `02-restore.done`이 있으면 건너뜀. 다른 버전이 설치돼 있으면 중단 |
| 02 | `02-restore.done`이 있으면 건너뜀. 중간 실패 시 다시 실행하면 sha256이 맞는 파일은 다시 받지 않음. 강제는 `FORCE=1`(같은 버전일 때만) |
| 01r | `01r-rsync-pull-<BACKUP_ID>.done` 또는 `02-restore.done`이 있으면 건너뜀. 끊기면 `.rsync-partial`부터 이어받음, sha256 불일치 파일만 다시 받음. 강제는 `FORCE=1` |
| 03 | 현재 설치 버전 이하 stop은 건너뜀. 시작 전 BBM·마이그레이션 완료를 먼저 확인하므로 끊겨도 이어서 진행. git_data_dirs 전환도 이미 됐으면 건너뜀 |
| 04 | 읽기 전용, 반복 가능 |
| source/10 | 실행할 때마다 새 백업(컷오버 직전 최종 백업용). 쓰기 중지 중 다시 실행하면 이미 끈 cron 목록을 유지 |
| source/11 | 쓰기 중지 해제. 이미 기동돼 있으면 그대로, cron 목록이 없으면 cron은 건드리지 않음 |
| source/20 | 같은 크기로 이미 있는 객체는 건너뜀 |

## tar 복원 실패 대응 (EL9 tar 1.34-9 이상)

- 증상: `gitlab-backup restore`가 uploads 단계에서 `gtar: .: Cannot unlink: Invalid argument`로 중단(로컬 재현: tar-1.34-13.el9_8). Rocky 9.5 출시판 tar-1.34-7.el9은 정상
- 원인: RHEL tar 보안 패치(RHEL-136277) 이후 `--unlink-first --recursive-unlink`가 `.` 항목에서 실패(gitlab-org/gitlab#587492). GitLab 상위 수정(MR !245778)은 두 옵션을 지움. 17.1.2에는 없음
- 02 대응(`TAR_RESTORE_WORKAROUND=patch`, 기본): 사전 시험으로 감지되면 **복원하는 동안만** `gitlab-backup-cli/.../utils/tar.rb`에서 두 옵션을 빼고, 끝나면(실패해도) 원본으로 되돌린 뒤 `rpm -V`로 확인. GitLab은 복원 전에 기존 파일을 `backups/tmp`로 옮기므로 두 옵션은 불필요
- 다른 방법: 공식 이슈의 우회책대로 tar를 1.34-7.el9로 내렸다가 복원 후 올림(보안 패치 일시 제거)

## 로그·상태 위치

| 경로 | 내용 |
|---|---|
| `/var/log/gitlab-migration/<시각>-<단계>.log` | 단계별 전체 출력(START/END, OK/FAIL, 소요 시간) |
| `/var/log/gitlab-migration/stages.log` | 단계 결과 한 줄씩 |
| `/var/log/gitlab-migration/approvals.log` | 승인/자동 승인/거부 |
| `/var/log/gitlab-migration/0*-*.out` | reconfigure·gitlab:check·doctor:secrets·ANALYZE 출력 |
| `/var/lib/gitlab-migration/baseline/` | 소스 백업 직전 수치(counts.tsv)·HEAD(refs.tsv)·backup-meta.env |
| `/var/lib/gitlab-migration/upgrade-timings.tsv` | stop별 설치·기동·BBM 소요 시간, PostgreSQL 버전 |
| `/var/lib/gitlab-migration/verify-<에디션>-<버전>.tsv` | 04 결과 |
| `/var/lib/gitlab-migration/*.done` | 완료 표시 |
| `/var/lib/gitlab-migration/known_hosts.src`, `rsync-pull.last` | (rsync) 고정한 소스 호스트 키, 마지막 pull 소요·전송량·속도 |
| `/var/lib/gitlab-migration/freeze-cron-disabled.txt`, `frozen` | (소스) 쓰기 중지 때 끈 cron 이름·중지 상태 |
| `/var/log/gitlab-migration/rsync-gate.log` | (소스) 게이트 요청 기록(출발지 IP·명령·거부) |

## 비밀값 처리

- env 파일에는 비밀값을 넣지 않음(600, 다르면 경고). `VERIFY_PASS`·AWS 키는 환경변수로만
- S3: EC2·점프 서버는 IAM 역할. 버킷 SSE(`S3_SSE`), 퍼블릭 차단, 묶음에 secrets·LDAP bind 비밀번호(gitlab.rb)가 있으므로 버킷 정책으로 이관 역할만 접근
- rsync: 전용 키(EC2 `/root/.ssh/gitlab-mig`, 600)는 EC2 밖으로 나가지 않고 공개 키만 소스에 등록. 받은 묶음(secrets·LDAP bind 비밀번호 포함)은 700/600 root, 복원 뒤 삭제(`STAGE_CLEANUP=1`)
- gitlab.rb 내용은 로그에 쓰지 않음(활성 설정 **키 이름만**). git clone·LFS 확인 비밀번호는 `GIT_ASKPASS`·netrc 임시 파일(600, 종료 시 삭제)로만 전달

## 소요 시간 (로컬 실측 → 운영 예상)

- 로컬: Docker Desktop(24코어·32G 공유), 데이터는 프로젝트 2·LFS 3개(1.8MB) 수준 → 데이터 비례 구간은 의미 없고 고정 비용만 보임
- 운영 예상: 온프렘 4코어·19G, 백업 약 90G(저장소 67G + LFS 21G + DB 약 1G + uploads 41M). **추정**이며 리허설로 실측 필요

| 단계 | 로컬 실측 | 운영 예상(추정) | 근거·전제 |
|---|---|---|---|
| source/10 백업(gitlab-backup create) | 26s (스크립트 전체 68s) | 1~2시간 | 저장소 번들 67G + LFS·uploads gzip(단일 스레드) + 최종 tar 90G 쓰기, 4코어·운영 중 부하 |
| 소스→점프 rsync | (호스트 docker cp) | 15~25분 | 사내 1Gbps 가정 |
| source/20 S3 업로드 + sha256 | 16s | 30분~2.5시간 | 사내→AWS 대역 1Gbps면 약 15~20분, 100Mbps면 약 2시간 + sha256 90G 약 10분 |
| (rsync 모드) server/01r pull + sha256 | 2.6MB 묶음 4s, 1GiB 시험 묶음 14s(102 MiB/s, 같은 호스트 Docker) | 15~25분 + sha256 약 10분 | 사내→AWS 1Gbps 가정. s3의 점프·업로드·내려받기 3구간을 대신함 |
| (컷오버) 쓰기 중지(10의 WRITE_FREEZE) | 73s | 15~30분 | cron 끔·Sidekiq 큐 비움 대기 |
| server/00 preflight | 105~135s | 3~5분 | aws cli·의존 패키지 설치 |
| server/01 CE 17.1.2 설치 | 297~393s | 5~10분 | RPM 약 1G 내려받기 + 첫 reconfigure |
| server/02 복원 전체 | 251~308s (restore 54s) | 1.5~2.5시간 | S3 내려받기 90G(약 10분) + sha256(약 10분) + restore(저장소 67G·LFS 21G 풀기) + ANALYZE + gitlab:check |
| server/04 검증 | 29~35s | 3~10분 | 프로젝트 180개 HEAD 비교(rails runner) |
| 합계(백업 시작~복원 검증) | 약 15분 | 약 4~7시간 | 업그레이드 제외 |
| server/03 업그레이드 11단계(CE→EE + 10 stop) | 약 4시간 4분(14,643s) | 약 5~8시간 | 아래 "업그레이드 단계별 실측". 로컬도 BBM 대기가 67% |
| server/04 최종 검증(19.5.4) | 76s | 5~10분 | |
| **총합(백업 시작~19.5.4 검증)** | 약 4.5시간 | **약 10~16시간** | 업그레이드는 데이터 양보다 BBM 스케줄 대기가 커서 로컬과 차이가 작음(추정) |

### 업그레이드 단계별 실측 (로컬, `upgrade-timings.tsv`)

- 열: 내려받기(cache=`local-test/cache` 재사용, 대기 0s) / 패키지 = dnf로 RPM 풀기(`skip-auto-reconfigure`로 분리) / PG = PostgreSQL 실행 파일 확인 + 자동 업그레이드 / reconfigure = `gitlab-ctl upgrade`의 reconfigure 전체 / 마이그 = 그중 DB 마이그레이션 / 헬스 = readiness·로그인 화면 200 + `db:migrate:status` 미적용 0건 / BBM = batched background migration 완료 대기
- 17.1.2·17.3.7 행: 첫 실행은 dnf가 패키지 스크립트 출력을 끝에 한꺼번에 내보내 구간을 못 나눔 → "패키지" 칸에 reconfigure·마이그레이션 포함. 17.5.5부터 분리 측정
- 17.11.7·18.11.15 마이그 값: PostgreSQL 자동 업그레이드(`gitlab-ctl pg-upgrade`)가 안에서 reconfigure를 돌려 DB 마이그레이션이 PG 칸 시간 안에서 일어남(겹침)
- 19.2.11 행: dnf 설치가 실패(바인드 마운트 읽기 오류, 아래)해 rpm으로 수동 설치 후 03 재실행으로 `gitlab-ctl upgrade`부터 이어감 → 패키지 시간 미기록(다른 stop 기준 약 170s)

| stop | 내려받기 | 패키지 | PG | reconfigure | (마이그) | 재시작 | 헬스 | BBM | 합계 | PostgreSQL | 수치 확인 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| CE→EE 17.1.2 | cache 0s | 291s* | 0s | 10s | 0s | 2s | 67s | 0s | 370s | 14.11 | OK |
| 17.3.7 | cache 0s | 275s* | 0s | 0s | 0s | 6s | 94s | 512s | 888s | 14.11 | OK |
| 17.5.5 | cache 0s | 186s | 1s | 94s | 50s | 2s | 92s | 302s | 702s | 14.11 | OK |
| 17.8.7 | cache 0s | 186s | 1s | 123s | 57s | 2s | 87s | 783s | 1,207s | 14.17 | OK |
| 17.11.7 | cache 0s | 186s | 211s(PG 14→16) | 11s | 63s† | 2s | 91s | 1,747s | 2,283s | 16.8 | OK |
| git_data_dirs → storage 전환 | - | - | - | 166s(reconfigure+재시작+HEAD 비교) | - | - | - | - | 166s | 16.8 | OK |
| 18.2.8 | cache 0s | 178s | 1s | 111s | 52s | 2s | 87s | 331s | 736s(+전환 166s) | 16.10 | OK |
| 18.5.7 | cache 0s | 171s | 1s | 125s | 60s | 1s | 90s | 1,322s | 1,740s | 16.10 | OK |
| 18.8.11 | cache 0s | 165s | 1s | 123s | 60s | 3s | 110s | 1,910s | 2,338s | 16.11 | OK |
| 18.11.15 | cache 0s | 178s | 224s(PG 16→17) | 7s | 63s† | 3s | 112s | 1,128s | 1,676s | 17.10 | OK |
| 19.2.11 | (수동) | 약 170s‡ | 1s | 132s | 61s | 1s | 123s | 691s | 976s(+약 170s) | 17.11 | OK |
| 19.5.4 | cache 0s | 171s | 1s | 129s | 56s | 2s | 135s | 1,097s | 1,561s | 17.11 | OK |
| **합계** | 0s | 약 2,160s | 438s | 1,131s | 522s | 26s | 1,088s | **9,823s** | **14,643s(약 4.1시간)** | | |

- 수치 확인: 단계마다 projects·groups·users·issues·MR·notes·labels·snippets·보호 브랜치·웹훅·배포 키·SSH 키·LFS(개수·바이트)·CI 변수를 소스 기준과 비교. 18.2.8부터 `ci_pipelines`가 `p_ci_pipelines`(파티션)로 바뀌어 그 1건만 수집 실패(ERR) → 대체 SQL 추가 후 해결
- BBM이 오래 걸린 이유: 데이터가 몇 건이어도 BBM은 Sidekiq cron이 몇 분 간격으로 배치를 하나씩 돌림 → 마이그레이션 수에 비례(17.11.7 20건, 18.8.11 약 15건 등). 60분을 넘은 stop은 없음. 가장 긴 stop: 18.8.11 BBM 1,910s(마지막 1건 `BackfillMergeRequestsMergeDataFromMergeRequests`, merge_requests), 17.11.7 BBM 1,747s(시작 시 20건, snippet_statistics·notes·identities 백필 등). 운영에서 오래 걸릴 후보: merge_requests·notes 대상 BBM(MR 9,604·댓글 18,085)

### 운영 업그레이드 예상 (추정)

- 전제: 저장소 67G·LFS 21G는 업그레이드에 영향 없음(파일 그대로). DB 964M, MR 9,604, 댓글 18,085, 이슈 61, 파이프라인 178. EC2는 온프렘과 같은 4코어/19G 가정. RPM은 `RPM_PREFETCH_DIR`로 미리 받음(대기 0)

| 구간 | 로컬 합계 | 운영 예상 | 근거 |
|---|---|---|---|
| 내려받기 | 0s(cache) | 0~15분 | 사전 내려받기면 0. 안 하면 stop당 1~1.5G × 10 |
| 패키지 풀기 | 약 36분 | 40~60분 | 같은 RPM, 디스크 쓰기 위주(EBS gp3 기준) |
| PostgreSQL 자동 업그레이드 2회 | 7분 | 15~30분 | DB 964M 복사(pg_upgrade), 로컬 DB는 수십 MB |
| reconfigure·DB 마이그레이션 | 19분 | 30~60분 | 스키마 마이그레이션은 행 수 영향 작음, MR·notes 인덱스 추가는 늘어남 |
| 헬스체크 | 18분 | 20~30분 | 4코어에서 Puma 기동이 더 느림 |
| BBM 대기 | 2.7시간 | 3~5시간 | 배치 스케줄 간격이 지배. MR·notes 테이블(1만~2만 행)은 배치 몇 개 더 |
| **합계** | **약 4.1시간** | **약 5~8시간** | |

### 주말 컷오버 판단

- 백업~복원 검증 약 4~7시간 + 업그레이드 약 5~8시간 + 최종 검증·DNS 전환 약 1시간 = **약 10~16시간(추정)** → 금요일 밤 쓰기 중지 시작이면 토요일 안에 끝나 **주말 안에 들어감**. 하룻밤(8시간) 안에는 어려움
- 반론: BBM은 운영 데이터 분포에 따라 크게 늘 수 있음 → 리허설(실제 백업으로 이 순서 그대로)로 stop별 시간을 먼저 재야 함
- 단축 방안: 컷오버 전에 리허설한 EC2는 버리고 최종 백업으로 다시 해야 하므로(증분 없음) 단축은 사전 내려받기·EBS 성능 정도

## 로컬 검증 실행

```bash
cd local-test
./run-all.sh                                   # setup source target restore rerun-restore (약 25분)
PHASES="upgrade verify rerun" ./run-all.sh     # 업그레이드 + 19.5.4 검증 + 재실행 확인(로컬 약 4.5시간)
./run-rsync.sh                                 # rsync 경로: 10(쓰기 중지) → 11 → 00·01·01r(중단·이어받기)·02·04 + 게이트·재실행·정리(약 25분)
```
- 컨테이너: `mig-gbr-minio`(S3 대용, 호스트 18180), `mig-gbr-jump`(aws cli 점프), `mig-gbr-src`(CE 17.1.2, 18183→8880), `mig-gbr-tgt`(Rocky 9.5 systemd, 18182→8880)
- rsync 경로: `./run-rsync.sh`(약 25분, `mig-gbr-src`가 있어야 함). 대상은 새 컨테이너 `mig-gitlab-tgt-rsync`(18185→8880). 소스 모사는 `PermitRootLogin no`·전용 계정·게이트·authorized_keys를 컨테이너 안에서만 만들고 끝에 정리 절차대로 지움. `RESUME=1`이면 소스 백업·쓰기 중지 확인 뒤(11-unfreeze)부터 이어서 함. 결과 `results-rsync.tsv`, 로그 `last-rsync-*.log`
- 모사 소스 재기동: seed가 만든 끊어진 백업 링크 때문에 컨테이너 재시작 시 reconfigure가 실패함 → run-rsync.sh가 기동 동안만 빈 `/DATA/backups`를 두고 기동 뒤 지움(온프렘도 이 상태면 `gitlab-ctl reconfigure`가 실패할 수 있음, 아래 운영 위험)
- 소스는 온프렘 구조를 흉내: `source-gitlab.rb.local`(온프렘 gitlab.rb 활성 키와 같은 키, 값은 시험용), git_data_dirs `/DATA/gitlab`, 끊어진 백업 링크, LFS·보호 브랜치·웹훅·배포 키·MR 댓글·LDAP identity(`seed-source.sh`)
- RPM은 `cache/`에 받아 재사용(`fetch-rpms.sh`, packages.gitlab.com 메타데이터 sha256 확인). `cache/`·`.secrets.env`·`*.log`·`*.out`은 `gitlab-dx/.gitignore`의 `docs/migration-scripts/**/local-test/...` 규칙으로 제외됨
