# Nexus 3.18.1(온프레미스) → 3.98.1(AWS EC2, bundle) 설치·이관 스크립트

근거: `C:\00.project\KTG\Nexus-마이그레이션-작업가이드.md` (0장 결정 사항). 로컬 검증 결과는 `RESULT.md`.
- **기본 방식은 백업·복원·업그레이드(DB 마이그레이션 포함)로 변경됨: [`backup-restore/`](backup-restore/README.md)** (검증 결과 `backup-restore/RESULT.md`)
- 이 문서의 `server/`(REST 재구성 + 콘텐츠 복사)는 **대안(이전 방식)**. 백업·복원이 막힐 때만 사용

## 구성

```
server/        최종 서버(AWS EC2 Rocky 9.5)에서 root로 번호 순서대로 실행
  env.sample   설정 예시 (cp env.sample env && chmod 600 env)
  lib.sh       공통: 설정 로드, 로그(tee), 단계 기록, 승인(confirm), REST 호출, 페이지 반복
  00-preflight.sh  도구 설치(jq·skopeo·diffutils), 소스 접근·버전, 리포/사용자/역할 수집, 컴포넌트 수·CE 한도, docker 매니페스트 형식, 설정 초안 생성
  01-install.sh    bundle 다운로드·sha256 확인·압축 해제, nexus 사용자, data dir, vmoptions, systemd 등록(LimitNOFILE=65536)
  02-db.sh         DB_MODE=h2(설정 없음) | postgres(nexus-store.properties 권한 600, PG_MAX_POOL로 커넥션 풀 제한)
  03-start-init.sh [승인] 첫 기동 → 'Started Sonatype Nexus' 확인 → EULA 동의 → admin 비밀번호 변경
  04-config.sh     realm, 익명 접근, blob store, 리포(hosted→proxy→group), 기본 리포 정리, 역할, 사용자 (REST API)
  05-copy.sh       [승인] 콘텐츠 복사. 재실행 = 차분만
  06-verify.sh     수량·sha1 전수·docker 다이제스트·group·SNAPSHOT 메타데이터·업로드/다운로드·로그인 검증
  07-cutover.sh    [승인] 최종 차분(05) + 검증(06) → 전환 안내
local-test/    로컬 Docker 검증 (run-all.sh: h2 전체 흐름, run-pg.sh: PostgreSQL 모드)
```

## 서버 실행 순서

```bash
sudo -i
cd /opt/nexus-migration            # server/ 내용을 복사한 위치
cp env.sample env && chmod 600 env && vi env
export SRC_PASS=... TGT_ADMIN_PASS=... USER_INITIAL_PASSWORD=...   # 비밀값은 환경변수로 (Secrets Manager 등)
# postgres로 결정 시: export PG_PASS=...  (env에 DB_MODE=postgres, PG_JDBC_URL)

./00-preflight.sh     # → /var/lib/nexus-migration/config/{repos,roles,users}.json 초안 검토·수정
./01-install.sh
./02-db.sh
./03-start-init.sh    # 승인 1: 첫 기동
./04-config.sh
./05-copy.sh          # 승인 2: 대량 복사 (리허설·T-1 차분에도 그대로 재실행)
./06-verify.sh
./07-cutover.sh       # 승인 3: 컷오버 당일 (최종 차분 + 검증 → DNS 전환은 수동)
```

- 모든 스크립트는 재실행 안전: 이미 된 설치·설정은 건너뛰거나 같은 값으로 갱신, 복사는 대상에 없는 파일만.
- 무인 실행은 `AUTO_APPROVE=1` (승인 지점마다 `AUTO_APPROVED` 로그 + `approvals.log` 기록).

## 승인 지점 (3개)

| 단계 | 이유 |
|---|---|
| 03 첫 기동 전 | DB 스키마·데이터 디렉터리 초기화. 이후 DB 종류 변경 불가 |
| 05 복사 시작 전 | 대상 리포에 대량 쓰기, CE 하루 요청 수 소모 |
| 07 컷오버 전 | 쓰기 중지·Jenkins 잡 중지 상태에서 최종 차분, 이후 DNS 전환 |

## 로그·상태 위치

| 경로 | 내용 |
|---|---|
| `/var/log/nexus-migration/<시각>-<단계>.log` | 단계별 전체 출력 (START/END, 결과 OK/FAIL, 소요 시간) |
| `/var/lib/nexus-migration/steps.log` | 단계별 결과 한 줄 기록 |
| `/var/lib/nexus-migration/approvals.log` | 승인/자동 승인/거부 기록 |
| `/var/lib/nexus-migration/inventory/` | 소스 리포·사용자·역할·컴포넌트 수·docker 태그 형식, 설정 초안 |
| `/var/lib/nexus-migration/config/` | 04가 쓰는 repos/roles/users.json (검토본) |
| `/var/lib/nexus-migration/copy-summary.tsv`, `copy-failed.tsv` | 05 리포별 결과, 실패 목록 |
| `/var/lib/nexus-migration/docker-skipped-oci.tsv` | OCI 형식이라 건너뛴 태그 |
| `/var/lib/nexus-migration/verify-<시각>.tsv` | 06 항목별 OK/FAIL/WARN/SKIP |
| `/data/nexus/log/nexus.log` | Nexus 로그 |

## 소스 계정 권한 (읽기 전용 역할)

`SRC_USER`에 아래 privilege만 준 역할을 붙여 쓴다 (3.18.1에 역할·사용자 추가는 운영팀이 UI로 1회 수행).

`nx-repository-view-*-*-read`, `nx-repository-view-*-*-browse`, `nx-repository-admin-*-*-read`, `nx-roles-read`, `nx-users-read`, `nx-privileges-read`, `nx-blobstores-read`

- 소스에 보내는 요청은 GET·HEAD와 UI 조회용 RPC(`POST /service/extdirect`, `coreui_*.read`)뿐. 로컬에서 request.log로 확인함.

## 설정 초안 (00 → 04)

- `repos.json`: `[{format, type, payload}]`. `payload`는 신규 REST(`POST /v1/repositories/{format}/{type}`) 본문 그대로라 공식 API 문서 기준으로 직접 고치면 됨. `_review`, `_unmapped_attributes`는 검토 메모(04가 무시).
- `roles.json`: `[{id, name, description, privileges, roles}]`. 사용자 정의 privilege는 만들지 않음 → `inventory/src-custom-privileges.json` 보고 먼저 생성.
- `users.json`: 로컬 사용자만. 새 비밀번호는 `USER_INITIAL_PASSWORD`(전원 동일) → 개별 재설정 안내 필요. LDAP 사용자는 LDAP 연결 후 역할 매핑을 따로 함.
- docker 커넥터 포트(`payload.docker.httpPort`)는 소스 값을 그대로 씀. 대상에서 다르게 쓰려면 고치고 `TGT_DOCKER_REGISTRY`도 맞춤.

## 복사 방식 (05)

| 포맷 | 방식 |
|---|---|
| maven release | 소스 다운로드(sha1 확인) → components API(컴포넌트 단위, 없는 asset만). 표준 파일명이 아니면 경로 PUT |
| maven snapshot | 경로 PUT → `Rebuild Maven repository metadata` 태스크 생성·실행·완료 대기 |
| npm, raw | components API (`npm.asset`, `raw.directory`+`raw.asset1`) |
| docker | 태그별 `skopeo sync --preserve-digests`, 대상에 네임스페이스까지 지정. 다이제스트가 같으면 건너뜀. OCI 형식은 건너뛰고 기록 |
| 기타(nuget, pypi 등) | 미지원 → 경고. 컴포넌트가 있으면 06이 FAIL |

- 차분 판정: 대상 리포 asset 목록(경로+sha1)을 한 번에 받아 비교 → 없는 파일과 소스에서 덮어써 sha1이 다른 파일만 복사. 파일마다 HEAD를 보내지 않음(CE 하루 100,000건 절약).
- `COPY_LIMIT`로 한 번 실행에 올릴 파일 수를 제한해 날을 나눠 돌릴 수 있음. `ONLY_REPOS=a,b`로 리포 한정.
- docker hosted가 여러 개면 `DOCKER_REPO_MAP="리포|소스host:port|대상host:port;..."`.

## PostgreSQL 주의

- Nexus 기본 커넥션 풀은 100+2개 → postgres 기본 `max_connections=100`이면 꽉 참(로컬에서 psql 접속 거부 확인). `PG_MAX_POOL`로 줄이거나 RDS 파라미터 확인.
- Nexus가 기동 때 `nexus-store.properties`를 다시 써서 권한이 바뀜 → 03이 600으로 복구, systemd `UMask=0027`로 재시작 후에도 640(nexus 그룹만).

## 수동으로 남는 작업

- LDAP 연결·Realm 순서 확인, Base URL, HTTPS(리버스 프록시/ALB), 스케줄 태스크(H2 백업 `h2.backup.task`, cleanup), cleanup 정책
- Secret Encryption Key 교체(기동 후 상태 점검에 "Default Secret Encryption Key" 경고)
- Data Repair Plan(`blobstore.planReconciliation`) 0건 확인 (가이드 5장)
- S3 blob store (`BLOB_STORE_TYPE=s3`)는 코드만 있고 로컬 미검증
- DNS·Jenkins `settings.xml`·Gradle·npm 설정 전환 (07이 안내만 출력)

## 로컬 검증

```bash
cd local-test
./run-all.sh     # 소스 3.18.1(mig-nexus-src) 준비·시험 데이터 → 대상(mig-nexus-tgt, Rocky 9.5 + systemd)에서 00~07
./run-pg.sh      # PostgreSQL 모드: mig-nexus-pg(postgres:16) + mig-nexus-tgt-pg에서 00~06
```

- 포트: 소스 UI 18081 / docker 18083, 대상 UI 18082 / docker 18084. 네트워크 `mig-nexus-net`.
- 비밀번호는 `local-test/.secrets.env`(최초 실행 시 무작위 생성, 로컬 전용).
- 시험 데이터 적재(`seed-*.sh`)는 가짜 소스에만 Groovy Script API·쓰기를 씀. 이관 스크립트 자체는 소스에 쓰지 않음.
