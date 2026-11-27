# Nexus 3.18.1 → 3.98.1 이관: 백업·S3·복원·업그레이드 방식

기존 `nexus/server/`(REST로 설정 재구성 + 콘텐츠 복사)와 다른 방식임. 소스 data dir을 통째로 옮겨 같은 버전(3.18.1)으로 복원한 뒤, 대상에서 공식 업그레이드 경로(3.18.1 → 3.70.5 → OrientDB→H2 → 3.98.1)를 밟음.

- 기준: 실제 온프렘 정보 `C:\00.project\KTG\oprem-참고\`(설치본 `APP/UNEXS/nexus-3.18.1-01`, db 사본, `nexus_repositories.json`, `기본정보.md`)
- 로컬 검증 결과·운영 위험: `RESULT.md`
- 검증 범위: 백업(s3sync·tar·hot) → S3 → 3.18.1 복원·재실행은 실제 온프렘 db로 확인. 3.70.5·H2·3.98.1 업그레이드도 실제 db로 완주(1회차 07 시험 설정 실패 → 재실행 통과). PostgreSQL(06)은 시드 데이터로만 확인. 261G 규모 시간·실제 AWS는 미검증(RESULT.md)

## 흐름 (온프렘 권장: s3sync)

```
[온프렘 KCWKOPWUNEXS1, 3.18.1]          [S3 s3://<버킷>/<접두사>/]          [AWS EC2 Rocky 9.5]
source/00 사전 확인(배치·디스크·방식)                                     server/00 사전 점검 → 01 설치(3.18.1+Java 8)
source/12 사전 동기화(가동 중, 여러 번) ──→ sync/blobs/ ───────────────→ 01b blob 미리 받기(여러 번)
  ── 컷오버: 쓰기 중지 ──
source/13 [승인] 중지 → 메타 tar + blob 차분 → 재기동 → <ID>/nexus-meta.tar …, LATEST
                                                                          02 [승인] 복원(메타 + blob 차분) → 3.18.1 기동
                                                                          03 [승인] 3.70.5 → 04 OrientDB→H2
                                                                          05 [승인] 3.98.1(CE, Java 21) → (06 H2→PostgreSQL) → 07 검증
```

- 다른 백업 방식(같은 server/ 로 복원)
  - tar(`10-cold-backup` → `20-upload`): 중지 → data dir 전체 tar. `/BACKUP` 여유가 data dir보다 클 때만. 온프렘은 불가(199G < 261G)
  - hot(`11-hot-backup` → `20-upload`): Export databases 태스크 `.bak` + blob. 무중단 리허설용. 온프렘은 `HOT_BLOBS=s3sync`(blob을 tar 대신 S3 sync)
- 전송 방식 `TRANSFER_MODE=s3`(기본, 위 흐름) | `rsync`(대상 EC2가 온프렘에서 SSH로 직접 pull, 아래 "rsync 경로")

## 구성

```
source/            온프렘에서 root로 실행 (로그·상태는 /BACKUP/nexus-migration 아래 → 소스 시스템 경로 무변경)
  env.sample       온프렘 실제 값 기준 기본값
  lib.sh, nexus-inventory.sh   server/ 와 같은 파일
  src-layout.sh    배치 확인: vmoptions -Dkaraf.data → data dir(readlink -f), nexus.rc run_as_user, 중지·기동 명령, aws 경로
  00-inventory.sh  배치·디스크·방식 추천 + REST 수치 수집
  12-presync.sh    blob → S3 sync/blobs (가동 중, 대역폭 제한·nice/ionice, --delete)
  13-final-sync.sh [승인] 수치 → 중지 → 메타 tar(blob 제외) + blob 목록 + 차분 sync → 재기동 → 20 업로드
  10-cold-backup.sh, 11-hot-backup.sh, 20-upload.sh   tar·hot 방식
  rsync-gate.sh, gate.env.sample   (rsync) SSH 강제 명령: rrsync 읽기 전용 + 중지·기동·목록 명령만 허용
server/            AWS EC2에서 root로 번호 순서대로 실행
  00-preflight.sh  패키지·aws cli·S3(LATEST 또는 sync/)·디스크·RAM
  01-install.sh    3.18.1 tarball(sha1) + Java 8 + nexus 사용자 + data dir + systemd (기동 안 함)
  01b-prefetch-blobs.sh  (s3sync) sync/blobs → $DATA_DIR/blobs. 컷오버 전에 여러 번
  rsync-lib.sh     (rsync) 호스트 키 지문 고정·ssh/rsync 옵션·게이트 호출·목록 비교
  01r-rsync-presync.sh  (rsync) 가동 중 blobs/ pull. vol-* 디렉터리 병렬·bwlimit·이어받기(--partial-dir). 여러 번
  01s-rsync-final.sh    (rsync) [승인] 소스 수치 → 게이트로 소스 중지 → 소스 목록 → data dir 전체 차분 pull → 목록 비교 → 소스 재기동
  02-restore.sh    [승인] 내려받기·sha256 → 배치(cold/hot/s3sync) → OrientDB 직접 집계(CE 한도) → 3.18.1 기동 → 수치 비교
  03-upgrade-mid.sh   [승인] 3.70.5(java8 빌드)
  04-db-migrate.sh    Export databases → nexus-db-migrator-3.70.5 --migration_type=h2 → datastore 켜고 기동
  05-upgrade-final.sh [승인] 3.98.1(번들 Java 21) → EULA → Rebuild repository search
  06-db-postgres.sh   DB_MODE=postgres만: migrator-3.98.1(Java 25로 실행) h2_to_postgres → EULA 재동의
  07-verify.sh        수치·sha1, 로그인, 업로드/다운로드, CE 한도, 상태 점검
local-test/        로컬 Docker 검증 (아래 "로컬 검증")
```

## 실행 순서

### 1. 소스(온프렘) — 사전 (가동 중, T-7 ~ T-1)

```bash
sudo -i; mkdir -p /BACKUP/nexus-migration-scripts && cd /BACKUP/nexus-migration-scripts   # source/ 복사
cp env.sample env && chmod 600 env && vi env      # S3_BUCKET, (필요시) SRC_DATA_DIR·SRC_RUN_AS_USER
export SRC_PASS=... AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... AWS_SESSION_TOKEN=...   # 임시 자격증명
./00-inventory.sh       # data dir 실제 경로(/DATA/UNEXS 링크 여부)·실행 계정·중지 명령·추천 방식 확인
./12-presync.sh         # 1차: 261G 전체(대역폭 상한 S3_MAX_BANDWIDTH). 이후 매일/컷오버 직전 다시 → 차분만
```

- aws cli가 없을 때(소스 설정 변경 없이)
  - 권장: root 없이 사용자 경로 설치 `unzip awscli-exe-linux-x86_64.zip && ./aws/install -i /BACKUP/aws-cli -b /BACKUP/aws-cli/bin` (공식 zip, 시스템 경로 무변경). `src_layout`이 `/BACKUP/aws-cli/bin/aws`를 자동으로 씀(로컬 검증 방식)
  - 그것도 안 되면 점프 서버 경유: 점프 서버가 소스 data dir을 읽기 전용으로 마운트(NFS/sshfs)해 `SRC_DATA_DIR`를 그 경로로 두고 12·13의 S3 부분을 점프 서버에서 실행. 중지·기동은 `NEXUS_STOP_CMD="ssh root@소스 ..."`. 로컬 tar 방식은 `/BACKUP` 여유 부족으로 불가
- 리허설(무중단, 선택): 운영팀이 UI에서 `Admin - Export databases for backup` 태스크를 1회 생성(Backup location `/BACKUP/nexus-migration/db-export`, 수동) → `HOT_BLOBS=s3sync TASK_PASS=... ./11-hot-backup.sh && ./20-upload.sh` → 대상 `BACKUP_ID=<hot ID> ./02-restore.sh`로 DB 마이그레이션 시간 실측
  - 태스크 생성은 소스 예외 변경(설정 추가 1건). 실행 계정 권한 `nx-tasks-read`, `nx-tasks-run`

### 2. 대상(AWS EC2) — 사전

```bash
sudo -i; cd /opt/nexus-migration                  # server/ 복사
cp env.sample env && chmod 600 env && vi env      # S3_*, DATA_DIR(전용 EBS), JVM_HEAP, DB_MODE
./00-preflight.sh       # 컷오버 전이면 "LATEST 없음(최종 동기화 전)" WARN 후 계속
./01-install.sh
./01b-prefetch-blobs.sh # 12 뒤마다 다시 → 컷오버 때 받을 차분을 줄임
```

### 3. 컷오버

```bash
# 소스: Jenkins 잡·배포 중지(쓰기 중지) 확인 후
./13-final-sync.sh      # 승인 1. 중단 = 중지 + 메타 tar + blob 차분 + 재기동. 끝나면 소스는 다시 떠 있음(롤백 대비)
# 대상
export NEXUS_ADMIN_PASS=...   # 소스 admin 비밀번호(복원 후 그대로 살아 있음)
./02-restore.sh         # 승인 2
./03-upgrade-mid.sh     # 승인 3
./04-db-migrate.sh
./05-upgrade-final.sh   # 승인 4
./06-db-postgres.sh     # DB_MODE=postgres일 때만. export PG_PASS=...
./07-verify.sh
# → DNS/ALB 전환(nexus 도메인, docker 포트 8080·8090~8093)
```

- 재실행 안전: `$STATE_DIR/<단계>.done`이 있으면 건너뜀, `FORCE=1`이면 다시. 12·01b는 매번 차분만 처리
- 무인 실행: `AUTO_APPROVE=1` (승인마다 `AUTO_APPROVED` 로그 + `approvals.log`)
- 업그레이드 단계 직전마다 `db`·`etc` 사본(`$DATA_DIR/../nexus-db-snapshots/<단계>`). 운영은 EBS 스냅샷 병행

## rsync 경로 (TRANSFER_MODE=rsync)

### S3 vs rsync 선택 기준

| 기준 | s3 (기본) | rsync |
|---|---|---|
| 네트워크 승인 | 온프렘 → S3 아웃바운드(HTTPS)만 | **온프렘 인바운드 22(SSH) 승인 필요**(출발지 = EC2 IP 하나) |
| 소스 예외 변경 | aws cli 사용자 경로 설치(/BACKUP/aws-cli) | rsync 패키지(없으면 설치) + authorized_keys 1줄 + 게이트 스크립트 |
| 대역폭·속도 | S3 경유 2단계(올리고 내려받기). 같은 리전 내려받기는 빠름 | 한 번에 EC2로. 회선 속도 = 전송 속도. 차분은 rsync가 블록 단위로 계산 |
| 사본 보관 | **S3에 사본이 남음**(재복원·리허설 재사용, 비용 발생) | 사본 없음 → 받은 직후 **EBS 스냅샷**으로 대신 |
| 이어받기·검증 | 파일 단위 재전송, 목록(경로·크기) 비교 | 파일 안 이어받기(--partial-dir), 목록 비교 |
| 소스 부하 | aws cli 대역폭 상한 + nice/ionice | --bwlimit + 게이트의 nice/ionice |

- 권장: 인바운드 SSH 승인이 빨리 나면 rsync(단순·사본 불필요), 승인이 어렵거나 S3 사본 보관이 필요하면 s3
- 반론: rsync는 S3 같은 독립 사본이 없어 EBS 스냅샷을 빠뜨리면 재복원 때 소스를 다시 중지해야 함

### 소스 예외 변경 (승인 받을 항목)

1. rsync 설치 여부: **Rocky 9 최소 설치(Core 그룹)에는 rsync가 없음**(`dnf group info core` 실제 확인). 소스에서 `rpm -q rsync` → 없으면 `dnf install rsync`(소스 패키지 추가 = 예외 변경). rsync over SSH는 양쪽 모두 rsync 필요
2. rrsync: rsync 3.2.x 패키지 `/usr/share/doc/rsync/support/rrsync`(python3 스크립트). `tsflags=nodocs`로 설치된 시스템은 빠짐(컨테이너에서 실제 확인) → `ls` 로 확인, 없으면 `dnf reinstall rsync --setopt=tsflags=`
3. 전송 계정: Nexus 실행 계정(온프렘은 `run_as_user` 비어 있음 → 00-inventory 가 보여 주는 프로세스 소유자) 사용 → 새 계정·root 불필요, data dir 읽기·`bin/nexus stop/start` 가능
4. 게이트: `source/rsync-gate.sh`, `gate.env`(600)를 `/BACKUP/nexus-migration-scripts/`에(전송 계정 소유)
5. authorized_keys (전송 계정 `~/.ssh/authorized_keys`, 600):
   ```
   from="<EC2 사설 IP>",command="/BACKUP/nexus-migration-scripts/rsync-gate.sh",no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc ssh-ed25519 AAAA... nexus-migration
   ```
   - 게이트가 하는 일: rsync 요청은 `rrsync -ro <data dir>`로 넘김(읽기 전용·data dir 밖 차단), 그 외에는 `nexus-status`·`version`·`filelist`·`nexus-stop`·`nexus-start`만 허용. 01s 는 목록 비교에 `filelist`가 필요해 게이트 필수
   - 중지·기동을 키에 허용하지 않으려면 `gate.env`의 `GATE_ALLOW_STOP=0` + 대상 `SRC_REMOTE_STOP=0`(운영자가 직접 중지·기동)
6. 방화벽: 온프렘 인바운드 TCP 22, 출발지 EC2 IP만(사내 보안 승인)
7. 호스트 키 지문: 소스에서 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` → 대상 env `SRC_SSH_HOSTKEY_FP=SHA256:...` (대상은 `ssh-keyscan` 결과가 이 지문과 같을 때만 known_hosts 작성, `StrictHostKeyChecking=yes`)

- 작업 후 키 회수(컷오버·안정화 뒤 바로)
  - 소스: authorized_keys 에서 `nexus-migration` 줄 삭제, `rsync-gate.sh`·`gate.env` 삭제(게이트 로그 `/BACKUP/nexus-migration/log/rsync-gate.log`는 보관), 설치했던 rsync는 필요 시 `dnf remove rsync`
  - 방화벽 22 인바운드 규칙 회수
  - 대상: `/root/.ssh/nexus-mig*`, `$STATE_DIR/known_hosts.src` 삭제, env 의 `SRC_SSH_*` 비움

### 실행 순서

```bash
# 대상 EC2 (root)
ssh-keygen -t ed25519 -N "" -C nexus-migration -f /root/.ssh/nexus-mig && chmod 600 /root/.ssh/nexus-mig   # 공개 키를 소스 담당에 전달
vi env   # TRANSFER_MODE=rsync, SRC_SSH_HOST/USER/KEY/PORT, SRC_SSH_HOSTKEY_FP, RSYNC_DEST(기본 $DATA_DIR), RSYNC_BWLIMIT(KB/s), RSYNC_PARALLEL
         # SRC_URL·SRC_USER(소스 REST, 수치 비교용. 닿지 않으면 비우고 02 수치 비교 생략)
./00-preflight.sh        # rsync·ssh 설치, 호스트 키 지문 확인, 게이트 응답·소스 크기
./01-install.sh
./01r-rsync-presync.sh   # 가동 중 1차 pull(261G). 끊기면 다시 실행 → 이어받음. 컷오버 전 여러 번
# 컷오버 (쓰기 중지 확인 후)
export SRC_PASS=...      # 수치 수집용 소스 계정
./01s-rsync-final.sh     # 승인 1: 소스 중지 → 차분 pull → 목록 비교 → 소스 재기동
#   → 바로 EBS 스냅샷(아래)
export NEXUS_ADMIN_PASS=...
./02-restore.sh          # S3 없이 RSYNC_DEST 사용. 이후 03~07 은 s3와 같음
```

- `RSYNC_DELETE=1`(기본): 소스에 없는 파일은 대상에서도 지움(01r 이후 compact 삭제분 반영). 0이면 남기며 01s 목록 비교가 실패할 수 있음
- `RSYNC_PARALLEL`: blob store `content/vol-*` 단위 동시 rsync 수(기본 4). `RSYNC_BWLIMIT`는 프로세스당(합계 = 값 × 병렬 수)
- 소스 중지를 운영자가 직접 하려면 `SRC_REMOTE_STOP=0`(01s는 소스가 멈췄는지 확인만 하고, 끝나면 운영자가 기동)
- `RSYNC_DEST`를 `DATA_DIR`와 다른 볼륨으로 두면 02가 로컬 복사하고 받은 사본은 그대로 보관(디스크 2배)

### 받은 직후 EBS 스냅샷 (로컬 미검증)

```bash
aws ec2 create-snapshot --volume-id <data EBS 볼륨 ID> --description "nexus <BACKUP_ID> rsync 직후"   --tag-specifications 'ResourceType=snapshot,Tags=[{Key=Name,Value=nexus-<BACKUP_ID>}]'
aws ec2 wait snapshot-completed --snapshot-ids <snap-...>
```
- 01s 직후, 02 전에 뜸 → 02~05에서 문제가 생기면 이 스냅샷으로 볼륨을 만들어 다시 시작(소스 재중지 불필요). 01s 끝 로그에도 같은 안내가 나옴
- 스냅샷 시작 직후부터 볼륨은 쓸 수 있음(완료 대기는 보관 확인용)

## 승인 지점 (실행 경로당 4개)

| 위치 | 이유 |
|---|---|
| source/13 (또는 10·11, rsync는 server/01s) | 운영 Nexus 중지(13·10·01s) 또는 DB 쓰기 동결(11) |
| server/02 | data dir 배치 후 첫 기동. 이 데이터로 서비스가 뜸 |
| server/03 | 3.70.5 첫 기동에서 OrientDB 스키마 변경 → 3.18.1로 못 돌아감(사본으로만) |
| server/05 | 3.98.1 첫 기동에서 H2 스키마 변경 → 3.70.5로 못 돌아감, CE 전환 |

## 복원할 때 sh로 기동만 하면 되나, 설치가 필요한가?

- 답: **같은 버전(3.18.1) 배포본 압축 해제 + Java 8 지정은 필요, 그 밖의 설치 절차(설치 프로그램·DB 초기화·설정 재입력)는 없음.** data dir을 놓고 `bin/nexus run`(sh)으로 기동하면 소스 그대로 뜸
- **최종 버전(3.98.1)에 바로 올려 기동하는 것은 불가** → 3.70.5 + DB 마이그레이터를 반드시 거침
- 실험 근거(로컬)
  - 실제 온프렘 db 사본(가동 중 복사본, WAL 포함)을 공식 3.18.1 + 온프렘 bin·etc에 놓고 기동 → OrientDB가 WAL로 복구 후 20s에 기동, 리포 24·사용자 6 그대로(`onprem-emu.sh`)
  - 13으로 뜬 메타 tar + blob을 대상 `/data/nexus`에 놓고 01 설치만 한 3.18.1 기동 → 20s, 수치 비교 OK(`02-restore`)
  - 같은 data(OrientDB)에 3.98.1을 바로 기동 → 기동 실패: `This instance is using a legacy Orient database. You must migrate to H2 or PostgreSQL before upgrading to this version.` (`exp-398-direct-on-orientdb`)
- 01 설치 내용
  - 같은 버전 tarball 압축 해제(공식 sha1 확인. 3.18.1은 .sha256 없음)
  - Java: 3.18.1·3.70.5 = OS `java-1.8.0-openjdk-headless`(`INSTALL4J_JAVA_HOME_OVERRIDE`), 3.98.1 = 번들 Temurin 21
  - `nexus` 사용자, `nexus.vmoptions`의 `-Dkaraf.data`·`-Djava.io.tmpdir`·`-XX:LogFile`·heap을 새 data dir로, systemd(`bin/nexus run`, Type=simple)
- 옮기지 않는 것: 설치 디렉터리 쪽 설정(`bin/*`, `etc/*`). 온프렘은 공식 배포본과 같아(아래 표) 옮길 내용 없음

## 온프렘 설정 이관 표

근거: `oprem-참고/nexus_backup-20261125/APP/UNEXS/nexus-3.18.1-01`을 공식 3.18.1 tarball과 `diff -r` → `etc/karaf/jmx.acl.cfg` 끝 줄바꿈 1건 외 **동일**. DB 안의 설정은 실제 db로 기동한 3.18.1에서 UI 내부 RPC로 조회.

| 항목 | 온프렘 값(근거) | 대상 처리 |
|---|---|---|
| HTTP 포트·호스트 | 8081, 0.0.0.0 (`etc/nexus-default.properties`) | `NEXUS_PORT=8081`. 02가 data dir `etc/nexus.properties`의 `application-port`만 맞춤 |
| context path | `/` | 기본값 그대로 |
| Jetty | `jetty.xml, jetty-http.xml, jetty-requestlog.xml` (HTTPS 없음, 공식과 동일) | 그대로. TLS는 ALB(현재 Apache httpd 2.4.58)에서 종료 |
| 힙 | `-Xms2703m -Xmx2703m -XX:MaxDirectMemorySize=2703m` (공식 기본값, GitLab과 같은 4코어/19G 서버) | `JVM_HEAP`/`JVM_MAX_DIRECT`. 로컬 실측은 2703m로 통과. 전용 EC2면 RAM에 맞게 상향 |
| data dir | `-Dkaraf.data=../sonatype-work/nexus3` → `/APP/UNEXS/sonatype-work/nexus3`. 261G는 `/DATA/UNEXS`에 있음 → 링크로 추정 | source `SRC_DATA_DIR` 비우면 자동(readlink -f). 대상 `DATA_DIR=/data/nexus`(전용 EBS) |
| tmp·JVM 로그 | `../sonatype-work/nexus3/tmp`, `.../log/jvm.log` | 01이 `$DATA_DIR/tmp`, `$DATA_DIR/log/jvm.log`로 |
| 실행 계정 | `bin/nexus.rc` `run_as_user` 비어 있음(실행한 계정으로 뜸) | source는 프로세스 소유자 자동 감지. 대상은 `nexus` + systemd `User=nexus`, `LimitNOFILE=65536` |
| `etc/nexus.properties`(data dir) | 전부 주석(기본값) | 그대로 복원 |
| docker 커넥터(HTTP) | docker-registry(hosted) **8080**, docker-hub 8090, docker-group 8091, docker-quay-proxy 8092, docker-registry.k8s.io-proxy 8093 (DB 리포 설정) | DB와 함께 옴. 3.98.1에서 5개 포트 모두 응답 확인. SG·ALB 리스너만 추가 |
| Base URL | 미설정(capability 없음) | 그대로. ALB 뒤라 컷오버 뒤 UI에서 Base URL 설정 권장(선택) |
| realm | NexusAuthenticatingRealm, NexusAuthorizingRealm, DockerToken | DB와 함께 옴 |
| 익명 접근 | 켜짐 | DB와 함께 옴 |
| LDAP·이메일·HTTP 프록시 | 없음·꺼짐·없음 | 해당 없음 |
| blob store | default, docker-hub, docker-registry, docker-group, docker-standard (모두 File, 상대경로) | data dir `blobs/` 아래 → `SRC_EXTRA_DIRS` 불필요 |
| 스케줄 태스크 | Compact Blob Store, Cleanup service, Repository Health Check 6개 | DB와 함께 옴. 대상 기동 뒤 Health Check(외부 Sonatype 호출) 유지 여부 결정 |

## 소요 시간

### 로컬 실측 (실제 온프렘 db 471MB·컴포넌트 38,846 + 시드 blob 455개, `results-real.tsv`)

| 단계 | 시간 | 내용 |
|---|---|---|
| source/00 | 8~12s | 배치 확인 + 수치(hosted, docker-registry asset 생략) |
| source/12 | 2~5s | blob 333개 → S3 (2회차 차분 31개) |
| source/13 | 60s | **서비스 중단 25s**(중지 3s, 메타 tar 479M, 차분 2s, 재기동 20s) + 업로드 26s |
| server/00·01·01b | 18s·39s·3s | |
| server/02 | 48s | 메타 내려받기·sha256 8s, 배치 4s, DB 집계 6s, 3.18.1 기동 20s, 수치 9s |
| server/03 | 76s | 3.70.5 첫 기동 45s |
| server/04 | 126s | 내보내기 6s, 마이그레이터 35s(heap 2g, nexus.mv.db 289M), H2 기동 46s |
| server/05 | 144s | 중지·db 사본 1.3G 72s, 3.98.1 기동 40s, Rebuild search 30s |
| server/07 | 2~9s | |
| 대상 합계(02~07) | 약 6.6분 | |

### 운영 예상 (261G, 4코어. **추정**, 리허설로 실측 필요)

| 단계 | 예상 | 근거·가정 |
|---|---|---|
| source/12 1차 | 1.5~3시간 | 261G ÷ 50MB/s(`S3_MAX_BANDWIDTH`) ≈ 1.5h. 회선이 더 느리면 비례 |
| source/12 재실행 | 3~10분 | blob 파일 약 27만 개(asset 135,701 × .bytes·.properties) 목록 비교 |
| server/01b 1차 | 15~45분 | 같은 리전 S3→EBS 100~300MB/s |
| source/13 **서비스 중단** | **10~20분** | 중지 1분 + 메타 tar(db 660M+검색 인덱스) 1~3분 + 파일 목록 1분 + 차분 sync 3~10분 + 재기동 1~3분 |
| source/13 수치(중지 전, 쓰기 중지 상태) | 1~3분 | hosted만, docker-registry asset 생략. full이면 약 1.6시간 |
| server/02 | 10~20분 | 메타 1분 + blob 차분 3~10분 + chown 27만 파일 + 3.18.1 기동 1~2분 |
| server/03 | 3~5분 | 로컬 76s × 4코어·실디스크 |
| server/04 | 5~15분 | 마이그레이터는 db 크기 비례(로컬 35s/471MB), 권장 RAM 16GB |
| server/05 | 5~10분 | Rebuild search 38,846 컴포넌트 |
| server/07 | 1~3분 | |
| 컷오버 합계 | **약 1~1.5시간** | 13 시작 ~ 07 끝. DNS 전환·스모크 테스트 별도 |

## 로그·상태 위치

| 경로 | 내용 |
|---|---|
| 소스 `/BACKUP/nexus-migration/log/`, `state/` | 소스 단계 로그·stages.log·approvals.log·presync.last |
| 대상 `/var/log/nexus-migration/<시각>-<단계>.log`, `migrator-*.log` | 단계별 전체 출력, 마이그레이터 출력 |
| 대상 `$STATE_DIR/stages.log`, `approvals.log` | 단계 결과·승인 기록 |
| 대상 `$STATE_DIR/expected/`, `inventory/<단계>/`, `verify/` | 백업 시점 소스 수치, 단계별 대상 수치·비교, 07 결과 |
| 대상 `$STATE_DIR/db-counts.txt` | 02의 OrientDB 직접 집계(리포별 컴포넌트·asset·바이트) |

## 로컬 검증

```bash
cd local-test
./run-real.sh       # 실제 온프렘 구성: onprem-emu.sh(mig-nbr-onprem) + seed-real.sh → 00·12·12·13 → mig-nbr-tgt-real 00~07, 3.98.1 직접 기동 실험
./run-real-hot.sh   # 실제 구성 핫 백업(HOT_BLOBS=s3sync) → mig-nbr-tgt-realhot 00~02
./run-rsync.sh      # 실제 구성 rsync 경로: 모사 소스에 sshd·게이트(컨테이너 안) → mig-nbr-tgt-rsync 00·01·01r(중단·이어받기)·01s·02 + 재실행
./run-all.sh        # 시드 소스(mig-nbr-src): 핫·콜드(tar) → mig-nbr-tgt 00~07 + 재실행 → mig-nbr-tgt-hot 00~02
./run-pg.sh         # mig-nbr-pg(postgres:16) + mig-nbr-tgt-pg 에서 DB_MODE=postgres 00~07
```

- 컨테이너(호스트 포트): `mig-nbr-onprem`(18287), `mig-nbr-tgt-real`(18288, docker 8080→18289), `mig-nbr-tgt-realhot`(18290), `mig-nbr-tgt-rsync`(18291), `mig-nbr-src`(18280/18281), `mig-nbr-s3`(18282), `mig-nbr-tgt`(18283/18284), `mig-nbr-tgt-hot`(18285), `mig-nbr-tgt-pg`(18286), `mig-nbr-pg`, `mig-nbr-tools`, `mig-nbr-srcbk`, `mig-nbr-exp398`(정지). 네트워크 `mig-nbr-net`
- 온프렘 모사(`onprem-emu.sh`): Rocky 9.5 + systemd, `/APP/UNEXS/nexus-3.18.1-01`(공식 tarball + 온프렘 bin·etc), `/APP/UNEXS/sonatype-work → /DATA/UNEXS/sonatype-work` 링크(가정), 실행 계정 `unexs`(가정), aws cli는 `/BACKUP/aws-cli`
  - 실제 admin 비밀번호를 모르므로 **로컬 사본에서만** admin 해시를 `.secrets.env` 값으로 바꿈(원본 파일은 읽기만)
  - 실제 db에는 blob이 없음 → hosted 리포(maven-releases·npm-private·nuget-hosted·docker-registry)에 시드. 07 다운로드 확인은 `VERIFY_DOWNLOAD_MATCH='ktng/(mig|hello)/'`로 시드 asset만
- S3 대용은 `versity/versitygw`(MinIO 이미지가 Docker Hub에서 내려감), 비밀값은 `local-test/.secrets.env`(무작위, 출력 안 함)
