# 검증 결과 — GitLab 백업·전송(S3·rsync)·복원·업그레이드 (2026-11-26, rsync 2026-12-01)

## 요약

- 1차(백업·복원): 온프렘 구조(git_data_dirs `/DATA/gitlab`, LFS, 끊어진 백업 링크, https external_url + 8880 HTTP, LDAP 설정)를 흉내 낸 소스에서 백업 → MinIO(S3) → Rocky 9.5 systemd 대상 복원 → **수치 19종·HEAD·로그인·clone·LFS pull·SSH 호스트 키 모두 일치**
- 2차(업그레이드): 같은 대상에서 **CE 17.1.2 → EE 19.5.4 11단계 완주**(로컬 합계 14,643s ≈ 4.1시간, BBM 대기 67%). git_data_dirs → `gitaly['configuration']` storage 전환(경로 `/DATA/gitlab/repositories` 유지) 실제 검증. 19.5.4에서 04 전체 통과, 03 재실행 시 11개 stop 전부 건너뜀
- 발견
  - Rocky 9 최신 tar(1.34-13.el9_8)에서 GitLab 17.1.2 복원 실패(gitlab-org/gitlab#587492) → 02에 대응
  - 18.2부터 `ci_pipelines`가 `p_ci_pipelines`(파티션)로 바뀌어 수치 1항목 수집 실패 → 대체 SQL로 해결(데이터 문제 아님)
  - 로컬 한정: 호스트 공유 폴더(cache 바인드 마운트)에서 19.2.11 RPM을 읽다 `cpio: read failed`로 설치 실패 → 로컬 사본으로 설치 성공, 스크립트에 재시도 추가

## rsync 경로 + 검토 반영 (2026-12-01, `local-test/run-rsync.sh`, `results-rsync.tsv`)

- 범위: 소스(모사) 10-backup(쓰기 중지) → 11-unfreeze → 대상 `mig-gitlab-tgt-rsync` 00(rsync) → 01 → 01r(중단·이어받기) → 02 → 04(17.1.2) + 게이트·재실행·정리. **03 업그레이드는 전송 방식과 무관해 생략**(위 s3 경로 결과로 갈음)
- 소스 모사는 온프렘처럼 `PermitRootLogin no`, 전용 계정 `gitlab-migration` + authorized_keys(from=·command=) + 묶음 그룹 읽기
- 하니스가 11-unfreeze 대기 중 멈춰(아래 실패 1) 고친 뒤 `RESUME=1`로 11부터 이어서 실행 — 10·쓰기 중지 결과는 첫 실행 값

| 단계·항목 | 결과 | 시간·근거 |
|---|---|---|
| src-10-backup (`WRITE_FREEZE=1 FREEZE_KEEP_STOPPED=1 EXPORT_GROUP=gitlab-migration`) | PASS | 131s(쓰기 중지 73s 포함: cron 79개 끔 → puma 중지 → 큐 `enqueued=0 busy=0` → sidekiq 중지) |
| 쓰기 중지 유지 | PASS | 백업 뒤 켜진 cron 0, puma down, 로그인 화면 응답 없음 |
| src-11-unfreeze | PASS(1회 실패 후) | 4s, 켜진 cron 79 = 백업 전 79, 로그인 화면 200 |
| 소스 무변경 | PASS | gitlab.rb·secrets sha256, rpm, 백업 링크(끊어진 상태), 서비스 상태 전후 동일 |
| 묶음 그룹 읽기 | PASS | 묶음 750/파일 640 그룹 gitlab-migration, 계정으로 읽기 가능 |
| 00-preflight(rsync) | PASS | 32s. aws cli 설치 안 함, 호스트 키 지문 일치, 게이트 list·latest, 원격 묶음 완료·크기 |
| 01-install | PASS | 376s |
| 01r 중단(100KB/s, 10s에 끊음) | 의도한 FAIL | `.rsync-partial`에 1,048,576 bytes 남음 |
| 01r 이어받기 | PASS | 4s, Matched data 1,048,576 bytes(받다 만 부분 재사용), sha256 5개 OK, 받은 묶음 700/600 root |
| 01r 재실행 | PASS | 2s 건너뜀(.done) |
| 게이트: 임의 명령·대화형 셸 / 쓰기(push) / `../` / 절대경로(`/etc/gitlab/gitlab-secrets.json`) | 모두 거부 | `denied` / `denied` / rrsync `do not use .. in arg` / 묶음 디렉터리 안으로 해석돼 없음 |
| root 접속 | 거부 | `Permission denied`(PermitRootLogin no) |
| 호스트 키 고정 | PASS | 다른 키면 `Host key verification failed`, env 지문이 다르면 00이 `지문 불일치`로 중단 |
| 02-restore | PASS | 290s, 로그에 S3 없음, 받은 묶음 삭제(STAGE_CLEANUP=1), EBS 스냅샷 안내, SSH_HOST_KEYS 기본 none(대상 sshd 키 유지) |
| 04-verify(17.1.2) | PASS | 41s, 수치·HEAD·로그인·clone·LFS 일치, ssh_host_key는 none이라 INFO |
| monitoring_whitelist | PASS | 다른 컨테이너(ALB 대역 흉내 172.16.0.0/12)에서 `/-/readiness` 200 |
| 재실행 00·01·01r·02 | PASS | 2~3s, 01·01r·02 건너뜀 |
| 패키지 고정(`lock_gitlab_pkg` 단독) | PASS | dnf.conf `excludepkgs=gitlab-ce,gitlab-ee` → 일반 dnf는 거부, `--disableexcludes=main`은 허용 |
| 비밀값·비공개 키 노출 | 없음 | 대상 로그·state, 호스트 로그 검색 0건 |
| 정리 절차 후 접속 | 거부 | 계정·게이트 삭제 뒤 `Permission denied` |
| 추가: 온프렘 rsync 3.2.3의 perl rrsync | PASS | Rocky 9.5 vault `rsync-3.2.3-20.el9`(서명 OK)에서 꺼낸 rrsync로 게이트 실행 → 실제 묶음 pull·sha256 OK, `..`·쓰기·절대경로 거부 |
| 추가: 전송 속도 | 102.4 MiB/s | 1GiB 시험 묶음, perl rrsync + nice/ionice, 같은 호스트 Docker 네트워크(약 860Mbps). 운영은 회선 속도가 상한 → 90G 1Gbps 약 15~20분(추정) |
| 추가: /BACKUP 공용 경고 | PASS | tmpfs를 /BACKUP처럼 두고 확인: 이전 묶음·`nexus-migration` 디렉터리 경고 |

- 실패·수정(숨기지 않음)
  1. 11-unfreeze가 기동 확인을 `http://127.0.0.1`(80)로 해 30분 대기 → 소스 env에 `GITLAB_LOCAL_URL=http://127.0.0.1:8880`(온프렘 포트) 추가
  2. 모사 소스 재기동 실패: seed가 만든 끊어진 백업 링크 때문에 entrypoint의 reconfigure가 `mkdir /var/opt/gitlab/backups`에서 실패 → 하니스가 기동 동안만 빈 `/DATA/backups`를 둠(온프렘도 같은 상태에서 reconfigure하면 실패할 수 있음 → 운영 위험)
  3. /BACKUP 공용 경고가 컨테이너(`/`가 마운트 지점)에서 시스템 디렉터리를 나열 → 마운트 지점이 `/`면 나열 생략
  4. env 파일의 `BACKUP_ID=`(빈 값)가 실행 시 환경변수 `BACKUP_ID`를 덮어씀(기존 설계와 같음) → 특정 ID는 env 파일에 적음
- s3 경로 회귀: 구조를 바꾼 00-preflight를 기존 s3 대상(`mig-gbr-tgt`, MinIO)에서 실행 → 통과(S3 객체 5개·용량 점검, `last-s3-regress-00.log`). 02의 s3 분기는 묶음 위치 함수만 바뀌어(경로 동일) 재실행하지 않음
- 검토 반영 중 로컬 미검증: 03의 PG 16.5 점검(문법만), 02 직후 EBS 스냅샷(로컬에 EBS 없음), 03 끝 `lock_gitlab_pkg` 호출 위치(함수만 단독 검증)

## 업그레이드 결과 (2차, 단계별 표는 README "업그레이드 단계별 실측", 원본 `local-test/upgrade-timings.tsv`)

| 항목 | 결과 | 비고 |
|---|---|---|
| CE→EE 17.1.2 ~ 17.11.7(5단계) | OK | 17.11.7에서 PostgreSQL 14→16 자동 업그레이드(211s) |
| git_data_dirs → storage 전환 | OK (166s) | 18.2.8 직전 실행. gitlab.rb 블록 주석 처리 + `gitaly['configuration'] = { storage: [{ name: 'default', path: '/DATA/gitlab/repositories' }] }` → reconfigure → Gitaly config.toml 경로·Rails 저장소(default) 같음, 프로젝트 HEAD 2개 소스와 일치. reconfigure 출력의 `Recipe: gitaly::git_data_dirs`는 레시피 이름일 뿐 폐기 경고 아님(검사식 수정) |
| 18.2.8 ~ 18.11.15(4단계) | OK | 18.11.15에서 PostgreSQL 16→17 자동 업그레이드(224s) |
| 19.2.11 | OK(1회 실패 후) | dnf 설치 실패(위 바인드 마운트 문제) → rpm으로 설치 → 03 재실행이 "패키지는 설치됐으나 완료 표시 없음"을 감지해 `gitlab-ctl upgrade`부터 이어감(보강 기능) |
| 19.5.4 | OK | `gitlab-rake gitlab:background_migrations:wait`로 BBM 대기(1,097s) |
| 단계 사이 수치 확인 | 11단계 모두 OK | 18.2.8~19.5.4는 `OK(ERR1)` = ci_pipelines 수집 실패 1건(위 발견), 나머지 항목 일치 |
| 03 최종 점검 | OK | gitlab:check 'Try fixing it' 0건, gitlab:doctor:secrets 통과, PostgreSQL 17.11 |
| 04-verify-final(19.5.4) | FAIL → OK | 1차: count_ci_pipelines ERR → 대체 SQL 추가 후 수치 19종·HEAD·로그인·clone·fsck·LFS pull 3/3·SSH 호스트 키 전부 OK |
| 재실행(00·01·02·03) | OK | 01·02 건너뜀, 03은 17.3.7~19.5.4 모두 "건너뜀" 후 "모든 stop 완료" |
| systemd 재시작 + 04 | OK | |
| 03 실행 중단·재개 | OK | 17.3.7 뒤 중단 → 재실행 시 지난 stop 건너뛰고 17.5.5부터. 호스트 셸이 2시간 제한으로 끊겨도 컨테이너 안 03은 계속 진행 |

업그레이드 구간 합계(로컬): 패키지 풀기 약 36분, PG 자동 업그레이드 7분, reconfigure 19분(그중 DB 마이그레이션 약 9분), 헬스체크 18분, **BBM 대기 2.7시간**, 합계 약 4.1시간. 60분 넘은 stop 없음(최장 18.8.11 39분, BBM 1,910s — 마지막 `BackfillMergeRequestsMergeDataFromMergeRequests`)

## 통과/실패 표 (`local-test/results.tsv`)

| 항목 | 결과 | 소요 | 비고 |
|---|---|---|---|
| setup-minio-bucket | OK | - | MinIO(공식 GitHub 소스 빌드) + 버킷 |
| source-ready / seed | OK | - | 시드: 사용자 5·그룹 2·프로젝트 2·이슈 7·MR 1·댓글 5·라벨 2·스니펫 1·보호 브랜치 3·웹훅 2·배포 키 2·SSH 키 1·LFS 3·LDAP identity 1 |
| source-no-awscli | OK | - | 소스에 aws cli 없음 → 점프 서버 경유 |
| src-10-backup | OK | 68s | 끊어진 링크 감지 → 임시 링크 생성 → 백업 26s → 링크 삭제 |
| source-unchanged | OK | - | gitlab.rb·secrets sha256, 패키지, 백업 링크 상태가 전후 같음 |
| src-20-upload / 재실행 | OK | 16s / 7s | 재실행 시 6개 객체 모두 건너뜀 |
| 00-preflight | FAIL → OK | 38s / 105s | 1차: Rocky 미러(ftp.kaist.ac.kr) 접속 시간 초과 → dnf 재시도 추가 후 통과 |
| 01-install | OK | 297~393s | 템플릿 gitlab.rb(https external_url, 8880, Let's Encrypt 끔, git_data_dirs)로 설치 |
| 02-restore | OK | 251~308s | tar 회귀 감지 → tar.rb 임시 수정 → restore 54s → 원복(rpm -V 일치) |
| 04-verify-restored | FAIL → OK | 35s | 1차: 로그인 422(https external_url이라 세션 쿠키 Secure → curl이 http로 안 보냄) → Set-Cookie 직접 전달로 수정 후 통과 |
| 03-upgrade(1차 작업) | 중단 | 457s | 범위 축소 지시로 17.3.7 설치 중 중단 → 대상을 새로 만들어 다시 복원(2차 업그레이드는 이 복원본에서 시작) |
| 03-upgrade(2차) | FAIL → FAIL → OK | 1,296s / 10,968s / 2,662s | 1회: 구간 측정 방식 바꾸려 17.3.7 뒤 의도적 정지. 2회: 17.5.5~18.11.15 완료 후 19.2.11 RPM 풀기 실패(바인드 마운트). 3회: 19.2.11 이어서 → 19.5.4 완료 |
| 04-verify-final / 재실행 | FAIL → OK / OK | 79s | 1차 ci_pipelines ERR → 대체 SQL 후 통과 |
| 00·01·02 재실행 | OK | 2~3s | 01·02 "건너뜀" 확인 |
| repo-path-git-data-dirs | OK | - | 저장소가 `/DATA/gitlab/repositories/@hashed` 에 복원됨, Gitaly config 경로 일치 |
| tar-rb-pristine | OK | - | 복원 뒤 `rpm -V gitlab-ce`에 tar.rb 차이 없음 |
| systemd-restart | OK | - | `systemctl restart gitlab-runsvdir` 후 readiness 200 |
| 04-verify-rerun | OK | 29s | 재시작 뒤 같은 검증 전부 OK |

04 검증 세부(복원 직후·재시작 후 동일)

| 검사 | 결과 |
|---|---|
| version | ce 17.1.2 OK, PostgreSQL 14.11 |
| bbm_pending | 0 |
| count_* 19종 | projects 2, groups 2, users_human 5, users_ldap 1, issues 7, merge_requests 1, notes 5, labels 2, snippets 1, protected_branches 3, project_hooks 2, deploy_keys 2, user_ssh_keys 1, lfs_objects 3(1,843,200B), ci_pipelines 0, ci_variables 2, ci_group_variables 1 — 소스와 모두 일치 |
| refs | 프로젝트 2개 기본 브랜치 HEAD 일치 |
| login | mig-verify 웹 로그인 → 세션으로 /api/v4/user 확인 |
| clone / fsck | HEAD 소스와 일치, git fsck 통과 |
| lfs_pull | LFS batch API download 3/3개 sha256 일치 |
| ssh_host_key | 대상 sshd ed25519 지문이 소스 `/etc/ssh` 키와 같음 |
| gitlab:check / doctor:secrets | 'Try fixing it' 0건 / 복호화 실패 0건 |

## 미검증

- 업그레이드 관련 코드 중 실제로 안 돈 경로
  - RPM 사전 내려받기(`RPM_PREFETCH_DIR`): 로컬은 RPM이 전부 cache에 있어 "모두 이미 있음"만 확인. packages.gitlab.com에서 실제로 받는 경로는 미검증
  - 설치 실패 시 로컬 사본으로 재시도(lib.sh pkg_install): 19.2.11 문제를 수동으로 풀고 나서 넣은 코드라 실제로 안 돔
  - 17.1.8 stop 가드(ci_pipeline_messages 150만 초과): 로컬 0행
- 운영 규모 BBM 시간: 로컬은 테이블이 거의 비어 있어 배치 스케줄 간격만 반영됨(운영은 추정)
- **LDAP 로그인**: Docker Hub에 공식(Official) OpenLDAP·AD 이미지가 없어 서버는 흉내 내지 않음. LDAP 설정 키가 gitlab.rb에 그대로 옮겨지는 것과 identity(ldapmain) 수 일치만 확인. 실제 AD 바인드·로그인·`gitlab:ldap:check`는 AWS에서 확인 필요
- 실제 AWS S3(SSE, IAM 역할), 90G 규모 소요 시간, 이메일 발송, ALB 뒤 동작, git SSH clone(대상 컨테이너에서 sshd 미기동)

## 문서·지시와 다르게 한 점

| 항목 | 지시·가이드 | 실제 | 이유 |
|---|---|---|---|
| 백업 위치 지정 | 실행 시 경로 지정 방법을 공식 문서로 확인 | 실행 옵션 없음 → 끊어진 링크 자리에 임시 링크(`/DATA/backups` → `/BACKUP/backups`)를 만들고 끝나면 삭제 | 문서·17.1.2 소스 모두 로컬 경로는 `backup_path`뿐(`DIRECTORY`는 원격용). gitlab.rb 무변경 유지 |
| 용량 사전 점검 | 약 90G × 1.2 | 예상 크기 × 2.1(`MIN_FREE_RATIO`) | 구성요소(저장소 번들·LFS tar.gz)와 최종 tar가 동시에 있어 최대 약 2배 필요 → 1.2배면 백업 도중 디스크 부족 위험. 온프렘 /BACKUP 199G ≥ 약 189G로 아슬아슬하게 통과 예상 |
| 복원 tar 처리 | 공식 복원 절차 그대로 | tar 1.34-9 이상이면 복원 중에만 GitLab tar.rb에서 두 옵션 제거 | 공식 이슈 #587492, 상위 수정 MR !245778과 같은 변경. 공식 이슈의 다른 우회책(tar 1.34-7 다운그레이드)은 보안 패치 제거라 기본값에서 제외 |
| gitlab.rb | 온프렘 항목 반영 템플릿 + env | 소스 gitlab.rb(LDAP·이메일 등 유지) + 템플릿 덮어쓰기(external_url·nginx·git_data_dirs·letsencrypt) | LDAP bind 비밀번호를 env로 옮기지 않으려고 소스 값을 그대로 씀 |
| SSH 호스트 키 | ssh_host_* 배치 | `/etc/ssh` 키를 대상 sshd에 배치(기본), `/etc/gitlab/ssh_host_*`는 사본만 | 온프렘 sshd가 실제로 내주는 키는 `/etc/ssh` 것. 두 키가 다른지 10이 지문으로 기록 |
| LFS pull | git lfs pull | curl로 LFS batch API download + sha256 비교 | 대상 서버에 git-lfs를 설치하지 않으려고. 같은 프로토콜 |

## 운영 위험

| 위험 | 내용 | 대응 |
|---|---|---|
| tar 회귀 | Rocky 9.5 AMI라도 dnf가 9.x 최신 저장소를 써서 tar-1.34-13.el9_8이 깔림(로컬에서 그대로 재현) → 17.1.2 복원 실패 | 02가 자동 감지·대응. 실패하면 tar 1.34-7.el9로 내리는 방법(공식 이슈) |
| 소스 디스크 | /BACKUP 199G, 백업 최대 약 189G 필요(2배) → 여유 거의 없음. cron(화·목·토 05:30)이 겹치면 실패 | 크론 시간대 피함. 부족하면 `BACKUP_SKIP=lfs`로 나누거나 /BACKUP 증설 |
| 백업 링크 | 임시 링크 동안 cron 백업도 살아나 디스크를 씀 | `BACKUP_LINK_CLEANUP=1`(기본)로 끝나면 바로 삭제. 예외 변경 1건으로 기록 |
| 주말 컷오버 | 백업~복원 검증 약 4~7시간 + 업그레이드 약 5~8시간(로컬 실측 4.1시간 기반 추정) + 최종 검증·DNS 1시간 = 약 10~16시간 → 주말 안에는 들어감, 하룻밤(8시간)은 어려움 | 리허설로 90G·BBM 실측 필수. 증분 복원이 없어 리허설 대상은 버리고 최종 백업부터 다시 함 |
| BBM 대기 | 업그레이드 시간의 67%. 운영에서 merge_requests(9,604)·notes(18,085) 대상 BBM이 늘 수 있음 | `BBM_WAIT_TIMEOUT` 기본 5400s(로컬 최장 1,910s의 약 2.8배)로 낮춤 → 넘으면 중단·판단 후 03 재실행. 리허설 실측 최장 × 2로 재조정 |
| git_data_dirs | 18.0에서 제거 → 로컬에서 18.2.8 직전 전환 검증 완료 | 운영 gitlab.rb에 `gitaly['configuration']`이 이미 있으면 03이 멈춤(수동 병합). 온프렘은 없음 |
| PostgreSQL 자동 업그레이드 | 17.11(14→16), 18.11(16→17) 두 번 자동 실행 → 디스크에 DB 사본이 생김(DB 964M라 약 2G 여유면 충분) | `/etc/gitlab/disable-postgresql-upgrade`를 두지 않음. 19.0 진입 전 PG 17 미만이면 03이 멈춤 |
| RPM 읽기 오류 | 로컬은 호스트 공유 폴더에서 1G RPM 읽기 실패 1회 | EC2에서는 RPM을 로컬 EBS에 두거나 `RPM_PREFETCH_DIR` 사용(NFS/EFS 위 RPM 피함) |
| LDAP | AWS → 온프렘 AD(<온프렘-AD-IP>:389, 평문 LDAP) 경로 필요. 사용자 158명이 LDAP | VPN/Direct Connect·보안그룹, 필요 시 `LDAP_HOST`. 가능하면 LDAPS 전환 검토 |
| 이메일 | 온프렘은 SMTP 설정 없이 로컬 sendmail | EC2에 MTA 또는 SES SMTP 설정 필요 |
| 인증서 | 온프렘 ssl/은 gitlabtest.example.com 이름, nginx는 listen_https=false라 미사용 | ALB에 운영 인증서(ACM) |
| 웹훅 | jenkinsdev.example.com 2개가 그대로 복원됨 | 대상 기동 직후 온프렘 Jenkins를 호출할 수 있음 → 리허설 때는 웹훅 대상 네트워크 차단 |
| rsync 승인 | 온프렘 인바운드 22·전용 계정·authorized_keys·묶음 그룹 읽기가 예외 변경. `AllowUsers/AllowGroups`가 있으면 sshd 설정 변경이 추가로 필요(모사에는 없음) | 승인 막히면 `TRANSFER_MODE=s3`(점프 경유). 컷오버 후 정리 절차로 회수 |
| 쓰기 중지 | 컷오버 백업 때 소스 puma·sidekiq 중지(서비스 중단). 롤백은 11-unfreeze | 승인 1에 포함. 오픈 판정 전까지만 롤백 유효 |
| 소스 reconfigure | 온프렘 백업 링크가 끊어진 상태에서 `gitlab-ctl reconfigure`가 돌면 mkdir 실패(모사 재기동에서 재현) | 이관 기간 소스 reconfigure 금지. 필요 시 링크 대상 디렉터리를 먼저 만듦 |
| 패키지 고정 | 03 이후 일반 `dnf update`는 gitlab 패키지를 건너뜀 | 정기 업그레이드는 `dnf --disableexcludes=main install gitlab-ee-<버전>`(README) |

## 산출물

- `source/`(env.sample, 10-backup.sh, 11-unfreeze.sh, 20-upload.sh, rsync-gate.sh, gate.env.sample), `server/`(env.sample, lib.sh, rsync-lib.sh, gitlab.rb.tmpl, 00·01·01r·02~04), `local-test/`(run-all.sh, run-rsync.sh, run-step.sh, env.server-rsync.local, seed-source.sh, source-gitlab.rb.local, fetch-rpms.sh, minio-image/, results.tsv, results-rsync.tsv)
- 컨테이너 `mig-gbr-src`(CE 17.1.2)·`mig-gbr-tgt`(업그레이드된 EE 19.5.4, PostgreSQL 17.11)·`mig-gbr-jump`·`mig-gbr-minio`·`mig-gitlab-tgt-rsync`(rsync로 복원한 CE 17.1.2)는 남겨 둠(2026-12-01 정지 상태)
- `local-test/upgrade-timings.tsv`: stop별 구간 시간 원본
