# Nexus Repository 온프레미스 → AWS 마이그레이션 작업 가이드

기준: Sonatype 공식 문서 (2026-11, 최신 릴리스 3.98.1). 현재 소스는 3.18.1 · OrientDB · Java 8.

✅ 공식 문서 또는 로컬 Docker 시험(2026-11-16)으로 확인 · ⚠️ 공식 문서에 없음, 작업 전 확인 · **[추가]** 2026-11-12 추가한 내용

## 0. 결론

| 현재 소스 | 권장 경로 |
|---|---|
| **OrientDB**, 온프레미스 업그레이드 가능 | **경로 A: Instance Migrator** — 온프레미스 3.70.5 업그레이드 → AWS 최신 신규 설치(PostgreSQL + S3) → 라이브 이관 |
| **OrientDB**, 온프레미스 패치가 부담 **[추가]** | **경로 D: 무패치** — 온프레미스 3.18.1은 그대로 두고 proxy로 끌어오거나, API로 복사하거나, 복제본에서 업그레이드 |
| H2 / PostgreSQL | **경로 B: 인플레이스 업그레이드 후 이전** — 온프레미스에서 최신까지 업그레이드 → AWS로 이동 |
| AWS 이관 없이 DB만 교체 | 경로 C: Database Migrator (참고용) |

- ✅ OrientDB를 지원하는 마지막 릴리스는 3.70.x
- ✅ 소스·타겟이 다른 네트워크이거나 Blob Store가 File → S3로 바뀌면 Instance Migrator 사용 권장
- ✅ Instance Migrator는 소스를 띄운 상태로 이관하고, 이후 신규 업로드분을 폴링으로 계속 따라감. 다운타임이 짧고 소스 원본이 유지되어 롤백이 쉬움
- ✅ **[추가]** Instance Migrator의 소스는 3.70.5여야 한다. 3.18.1을 그대로 소스로 쓸 수 없어, 온프레미스를 올리지 않으려면 경로 D를 쓴다

> **경로 D를 고를 때 먼저 볼 것.** 3.18.1의 총 컴포넌트 수를 센다. 새 Community Edition은 컴포넌트 40,000개 · 하루 요청 100,000건을 넘으면 신규 컴포넌트 추가가 막힌다. 넘는다면 이관 전에 정리하거나 Pro를 검토한다.

## 1. 사전 확인 (Day -N)

### 1.1 현재 상태 수집

| 항목 | 확인 방법 | 기록 |
|---|---|---|
| 버전 | UI 우측 상단 또는 `Admin > System > System Information` | 3.18.1 |
| DB 종류 | `$data-dir/db` 구조 확인 ✅ (OrientDB: `component`·`config`·`security` 폴더, 3.18.1은 `OSystem`도 있음 / H2: `nexus.mv.db` / PostgreSQL: `$data-dir/etc/fabric/nexus-store.properties`) | OrientDB |
| 에디션 | CE(무료 에디션) / Pro |  |
| Java 버전 | `java -version` | Java 8 |
| Blob Store | 종류(File/S3), 경로, 용량 |  |
| 리포지토리 목록 | 포맷별 hosted / proxy / group 개수 |  |
| 컴포넌트 수 **[추가]** | 3.18.1에는 사용량 화면이 없어(3.66.0 이상에만 있음) 리포지토리별로 직접 센다. `/service/rest/v1/components?repository=<이름>`을 `continuationToken`이 없어질 때까지 넘긴다(한 페이지 10개) ✅ |  |
| 인증 | LDAP·Realm 설정, 로컬 유저 수 |  |
| 연동 | Jenkins `settings.xml`, Gradle, npm 등 Nexus URL 사용처 |  |

공식 문서 "Determining Current Database" 페이지로 DB 종류를 최종 확인한다.

### 1.2 미지원·주의 포맷 점검

- ✅ PostgreSQL·H2는 Bower와 커뮤니티 포맷(APK, Composer, CPAN, Puppet 등)을 지원하지 않아 이관되지 않음
- ✅ Instance Migrator 기준 미이관: LDAP 연결 설정, Realm, GitLFS 콘텐츠, 감사 로그, 외부 역할 멤버십(LDAP 유저는 재로그인 필요)
- ✅ Instance Migrator는 **hosted 리포지토리 콘텐츠만** 이관. proxy 캐시는 이관 안 됨 (신규에서 다시 받아 채워짐)
- ✅ Maven metadata.xml, Helm index 등 포맷 메타데이터는 타겟에서 재생성

### 1.3 에디션 제약

- ✅ 3.70.x에서 PostgreSQL로 옮기려면 Pro 라이선스 필요
- ✅ CE는 3.77.x 이상에서 PostgreSQL 사용 가능. 경로 A는 타겟이 최신이므로 CE도 PostgreSQL 사용 가능
- ✅ **[추가]** Instance Migrator는 Pro·CE 모두 지원하며 Java 25가 필요
- ✅ **[추가]** CE 사용량 한도: 총 컴포넌트 40,000개, 하루 요청 100,000건. 넘으면 두 수치가 모두 한도 아래로 내려올 때까지 신규 컴포넌트 추가가 중단됨
- ✅ **[추가]** 3.77.0 이상은 첫 기동 때 CE 라이선스 동의가 필요하고, 동의 전에는 받기·올리기가 막힘. 3.98.1에서 동의 전 GET·PUT 모두 403, 업그레이드한 인스턴스(D-3)도 같음. API로는 `GET /service/rest/v1/system/eula` 응답의 `accepted`를 `true`로 바꿔 같은 주소로 POST
- ✅ **[추가]** 내장 H2는 컴포넌트 100,000개까지만 지원하고 컨테이너 배포는 지원하지 않음. 하루 요청 한도는 문서마다 달라(200,000 / 20,000 경고) ⚠️

## 2. 경로 A — Instance Migrator (OrientDB 소스, 권장)

### 2.1 전체 흐름

```
[온프레미스] 3.70.5 업그레이드 → cipher 설정
        │
        ▼ (Instance Migrator: 설정 → 콘텐츠 → 폴링)
[AWS] 최신 Nexus(3.90.2+) + RDS PostgreSQL + S3 Blob Store
        │
        ▼ 컷오버: 쓰기 중지 → 폴링 마무리 → DNS·Jenkins URL 전환
```

### 2.2 AWS 타겟 준비

1. EC2에 최신 Nexus 설치 (✅ 3.87.0부터 공식 설치본에 Java 21 내장)
2. RDS PostgreSQL 생성. DB 이름 `nexus`, UTF8. ✅ 스키마가 없으면 수동 생성 후 권한 부여, autovacuum 켜기 권장
   ```
   CREATE SCHEMA nexus;
   GRANT USAGE, CREATE ON SCHEMA nexus TO <nexus_user>;
   ```
3. `$data-dir/etc/fabric/nexus-store.properties` 작성 (✅ 사용자는 DB 소유자여야 함). 비밀번호는 Secrets Manager 등에서 주입하고 파일 권한을 제한한다
   ```
   username=<postgres_user>
   password=<postgres_password>
   jdbcUrl=jdbc\:postgresql\://<rds-endpoint>\:5432/nexus
   ```
4. S3 버킷 생성 + EC2 IAM 역할 부여
5. `$data-dir/etc/nexus.properties` 설정
   ```
   nexus.user.configuration.source.enabled=true
   # 타겟이 3.92 이상이고 온프레미스 proxy 리포를 이관할 때
   nexus.proxy.allowPrivateNetworks=true
   ```
   ✅ 3.98.1 신규 설치에서는 이 속성으로 사설 대역 차단이 풀리지 않는다. 5.2의 SSRF 보호 API로 온프레미스 호스트를 허용한다
6. ✅ **소스와 같은 이름으로 Blob Store 생성** (타입은 S3)
7. ✅ **기본 생성 리포지토리 삭제** (`maven-central`, `maven-releases`, `maven-snapshots`, `nuget-hosted` 등). 남겨 두면 설정 불일치·ID 충돌 발생
8. 타겟 재시작

### 2.3 온프레미스 소스 준비

1. ✅ 최신 3.70.x(3.70.5)로 업그레이드. Java 8/11 유지 (OrientDB는 Java 17 미지원)
2. 기동 후 정상 동작 확인
3. ✅ cipher 비밀번호 생성 (24자 이상)
   ```
   openssl rand -base64 32
   ```
4. ✅ `$NEXUS_DATA/etc/nexus.properties`에 추가
   ```
   nexus.migrator.cipher.password=<생성한 값>
   nexus.user.configuration.source.enabled=true
   ```
5. 소스 재시작. ✅ cipher 미설정 시 비밀번호·토큰·S3 자격증명 등이 이관되지 않아 타겟에서 수동 재설정 필요

> **3.18.1에서는 이 단계가 온프레미스 패치에 해당한다.** 운영 인스턴스를 건드리기 어렵다면 경로 D-3처럼 복제본을 3.70.5로 올려 그 복제본을 Instance Migrator의 소스로 쓰는 방법이 있다. 문서에 그런 절차가 명시돼 있지는 않다.

### 2.4 네트워크

- 마이그레이터 실행 위치에서 소스(온프레미스)와 타겟(AWS) **양쪽 Nexus URL에 HTTP 접근** 필요 (REST API 기반)
- VPN 또는 Direct Connect 경로, 보안 그룹·방화벽 오픈

### 2.5 마이그레이터 설정

⚠️ 다운로드·실행 명령은 공식 "Instance Migrator > Getting Started" 페이지에서 확인한다.

`application.properties` 예시 (✅ 공식 예시 기반):

```
source-nexus-url=http://<onprem-nexus>:8081
source-nexus-username=admin
source-nexus-password=<source_admin_pw>
target-nexus-url=http://<aws-nexus>:8081
target-nexus-username=admin
target-nexus-password=<target_admin_pw>
target-cipher-password=<소스와 동일한 cipher 값>
state-directory=migration-state
configuration-json=nexus-config.json
connection-timeout-ms=10000
read-timeout-ms=600000
asset-query-threads=2
asset-migration-threads=16
asset-migration-polling-threads=2
polling-interval-seconds=60
```

- 자격증명은 파일보다 환경변수 권장 (예: `export TARGET_CIPHER_PASSWORD=...`)
- ✅ 소스 OrientDB 메모리 압박 시 보수적 설정
  ```
  config set asset-query-threads 1
  config set asset-migration-threads 4
  config set read-timeout-ms 1200000
  config set connection-timeout-ms 20000
  ```

### 2.6 실행

| 단계 | 모드/명령 | 내용 |
|---|---|---|
| 1 | `mode=CONFIGURATION_READ` | 소스 설정을 JSON으로 추출 |
| 2 | JSON 검토 | 리포 매핑(`targetRepositoryName`) 확인·수정 |
| 3 | `mode=CONFIGURATION_WRITE` | 타겟에 설정 반영 |
| 4 | `migrate-content` | hosted 콘텐츠 1회 일괄 이관 |
| 5 | `migrate-content-polling` | 신규 업로드분 지속 동기화 (기본 60초) |
| 6 | `stop-migrate-content` | 컷오버 시 폴링 중지 |

- 일부만 먼저 테스트: `config set override-repositories repo1,repo2`
- 단일 리포: `migrate-content --source-repository repo1`
- ✅ 상태 추적으로 중단 후 재개 가능, 실패 에셋 재시도·리포별 로그 제공

### 2.7 수동 후속 설정 (타겟)

- [ ] LDAP 연결 설정 (역할 매핑은 이관됨)
- [ ] Realm 활성화 순서
- [ ] Base URL, HTTPS(ALB 종료 권장)
- [ ] 태스크 중 `Repository – Export assets` / `Import external files` 재생성(사용 시)
- [ ] 클린업 정책 동작 확인 (✅ H2·PostgreSQL은 검색·클린업 방식이 달라 대상 확인 필요)

## 3. 경로 B — H2/PostgreSQL 소스

1. ✅ H2이고 3.69 미만이면: 3.69.0 업그레이드 → `Admin - Export SQL database to script` 태스크 실행 → Java 17 → 3.70.0~3.87.1 범위로 업그레이드해 임포트 완료 (이 범위를 넘기 전에 임포트 필수)
2. 최신 버전까지 업그레이드
3. (선택) ✅ H2 → PostgreSQL: Database Migrator `h2_to_postgres`
4. AWS 이동: 앱 디렉터리 + 데이터 디렉터리 + Blob 이동. ⚠️ Instance Migrator가 H2/PostgreSQL 소스를 지원하는지 공식 문서로 확인하고, 지원하면 경로 A와 같게 진행하는 것이 가장 간단

## 4. 경로 C — Database Migrator (참고)

같은 환경에서 DB만 바꿀 때 사용한다. ✅ 온프레미스에서 클라우드로 직접 이관은 미지원.

### 공통 요구사항 ✅

- OpenJDK 필요 (Oracle JDK 미지원), OrientDB 소스는 Java 8/11
- RAM 16GB 이상
- 디스크: DB 디렉터리의 3배 (최소 10GB)
- Nexus 중지 상태에서 수행, 마이그레이션 전후 같은 버전으로 기동
- 단방향 (원본 OrientDB는 변경되지 않아 복구 지점으로 사용 가능)
- **[추가]** Nexus와 같은 버전인 3.70.5-02용 migrator를 쓴다. ✅ 3.70.3·3.70.4용 jar도 아직 내려받을 수 있다(2026-11-16)
- ✅ 시작 시 y/n 질문에서 멈추므로 무인 실행은 `-y`를 붙인다

### OrientDB → H2

```
# 1) 백업: Admin - Export Database for backup 태스크 (component/config/security *.bak)
# 2) Nexus 중지
# 3) 백업 위치에서 실행
java -Xmx16G -Xms16G -XX:+UseG1GC \
  -XX:MaxDirectMemorySize=28672M \
  -jar nexus-db-migrator-*.jar \
  --migration_type=h2
# 4) 생성된 nexus.mv.db → $data-dir/db 복사
# 5) $data-dir/etc/nexus.properties 에 추가
nexus.datastore.enabled=true
# 6) 기동 → 사후 태스크 완료까지 재시작 금지
```

### OrientDB → PostgreSQL (Pro 또는 조건 충족 시)

```
java -Xmx16G -Xms16G -XX:+UseG1GC \
  -XX:MaxDirectMemorySize=28672M \
  -jar nexus-db-migrator-*.jar \
  --migration_type=postgres \
  --db_url="jdbc:postgresql://<host>:<port>/nexus?user=<user>&password=<pw>"
# Java 11 OrientDB 환경: --add-exports java.base/sun.nio.ch=ALL-UNNAMED 추가
# 기동 전 PostgreSQL에서: VACUUM(FULL, ANALYZE, VERBOSE);
```

### H2 → PostgreSQL

```
# $data-dir/db 디렉터리에서 실행
java -Xmx16G -Xms16G -XX:+UseG1GC -XX:MaxDirectMemorySize=28672M \
  -jar nexus-db-migrator-*.jar \
  --migration_type=h2_to_postgres \
  --db_url="jdbc:postgresql://<host>:<port>/nexus?user=<user>&password=<pw>&currentSchema=nexus"
```

> **알려진 이슈.** Database Migrator 3.94.0~3.98.0은 H2↔PostgreSQL 이관 시 OCI 리포지토리 테이블이 잘못 변환될 수 있다. OCI 리포가 있으면 해당 버전을 쓰지 않는다. 3.98.1에서 해결됐는지는 미확인.

## 5. 경로 D — 온프레미스 무패치 **[추가]**

온프레미스 3.18.1(2019년, OrientDB, Java 8)을 먼저 올리는 것이 부담스러울 때 쓴다. 세 방식 모두 운영 인스턴스의 버전은 바꾸지 않는다. 로컬 Docker에서 3.18.1 → 3.98.1로 세 방식을 모두 시험했다([검증 결과](#검증-결과-2026-11-16-로컬-docker)). 운영 규모·네트워크·HTTPS는 시험하지 않았다.

### 5.1 방식 비교

#### D-1. proxy로 끌어오기

_새 Nexus의 proxy 리포지토리가 3.18.1을 원격으로 사용_

- **온프레미스**: 읽기만 발생. 설정 변경 없음
- **지속 동기화**: 됨 (요청 시 최신을 가져옴)
- **옮겨지는 것**: 요청된 콘텐츠
- **안 옮겨지는 것**: 요청 안 된 자산, 사용자·권한·리포 정의
- **결과 형태**: proxy 타입으로 남음

#### D-2. API로 복사

_REST API로 내려받아 새 hosted에 올림. docker는 skopeo_

- **온프레미스**: 읽기만 발생. 설정 변경 없음
- **지속 동기화**: 스크립트를 반복 실행해야 함
- **옮겨지는 것**: hosted 콘텐츠 전체
- **안 옮겨지는 것**: 업로드 일시·업로더, 사용자·권한·리포 정의
- **결과 형태**: hosted (깔끔함)

#### D-3. 복제본에서 업그레이드

_통째로 복사한 사본을 AWS에서 3.70.5 → 최신으로 올림_

- **온프레미스**: 버전 유지. 복사 중 한 번 정지
- **지속 동기화**: 안 됨 (복사 시점 기준)
- **옮겨지는 것**: 콘텐츠, 사용자·권한·리포 정의 전부
- **안 옮겨지는 것**: 복사 이후 올라온 산출물
- **결과 형태**: 원본과 같은 구성

### 5.2 D-1. proxy로 끌어오기

#### 전제조건

- 새 Nexus에서 온프레미스 Nexus로 HTTP(S) 접근이 가능해야 한다 (VPN 또는 Direct Connect)
- ✅ 소스 리포지토리마다 proxy를 하나씩 만들고 group으로 묶는 구성을 Sonatype이 권장한다 (문서는 Nexus 2 → 3 맥락)
- ✅ 원격에 인증이 필요하면 proxy 리포지토리의 HTTP > Authentication에 자격증명을 넣는다. 3.18.1의 익명 접근을 끈 상태에서 읽기 전용 계정으로 동작
- ✅ 타겟이 3.92 이상이면 사설 대역 원격이 막힌다. 3.98.1 신규 설치는 proxy 생성부터 400(`Proxy URL blocked: Host resolves to private/local IP address(es)`)이고, `nexus.proxy.allowPrivateNetworks=true`를 넣고 재기동해도 풀리지 않는다(첫 기동 때 SSRF 보호가 DB 설정으로 켜지고 속성보다 우선). SSRF 보호 API로 온프레미스 호스트만 허용한다
  ```
  # NX_ADMIN 은 user:pass 환경변수
  curl -u "$NX_ADMIN" -X PUT -H 'Content-Type: application/json' \
    -d '{"enabled":true,"allowedIPs":[],"allowedDomains":["<onprem-nexus-host>"]}' \
    https://<aws-nexus>/service/rest/v1/security/ssrf-protection
  ```

#### 절차

1. 새 Nexus에 포맷별 proxy 리포지토리 생성. Remote URL은 3.18.1의 hosted 또는 group 리포지토리 주소. ✅ raw proxy는 Strict Content Type Validation을 끈다. 3.18.1 raw hosted는 기본이 꺼짐이라, 켜 두면 형식을 판별 못 하는 파일이 404(`Content type could not be determined`)
2. 신규 배포용 hosted 리포지토리를 따로 만들고, proxy와 함께 group으로 묶음. ✅ group에 새 maven-central proxy도 넣는다(Maven이 플러그인도 같은 mirror로 받음)
3. 미리 채우기: 3.18.1의 search/assets API로 경로 목록을 뽑아 새 proxy 주소로 GET 요청을 돌림. ✅ maven·npm·raw는 이 방식으로 채워진다. docker는 search/assets가 매니페스트만 돌려줘 layer가 안 채워지므로 새 proxy의 docker 커넥터로 `skopeo copy`(pull)해서 채운다
   ```
   # SRC_AUTH·TGT_AUTH 는 user:pass 환경변수
   tok=""
   while :; do
     r=$(curl -sf -u "$SRC_AUTH" "http://<onprem-nexus>:8081/service/rest/v1/search/assets?repository=<소스 리포>${tok:+&continuationToken=$tok}")
     echo "$r" | jq -r '.items[].path' | while read -r p; do
       curl -s -o /dev/null -w "%{http_code} $p\n" -u "$TGT_AUTH" "https://<aws-nexus>/repository/<새 proxy>/$p"
     done
     tok=$(echo "$r" | jq -r '.continuationToken // empty'); [ -z "$tok" ] && break
   done
   ```
4. Jenkins·빌드 설정의 URL을 새 group 주소로 전환
5. 컷오버 뒤 proxy를 Blocked로 두면 원격 요청을 멈추고 캐시에서 계속 제공. ✅ 3.18.1을 정지한 상태에서 maven·npm·raw·docker 모두 캐시로 제공, 요청된 적 없는 경로는 404. API로 바꿀 때는 `GET` 응답에 원격 비밀번호가 빠져 있으므로 `PUT` 본문에 다시 넣는다(없으면 400)

#### 제약

- ✅ 요청된 것만 복사된다. 필요한 내용이 다 넘어올 때까지 두 인스턴스를 함께 유지해야 한다
- ✅ proxy 리포지토리는 hosted로 바꿀 수 없다
- ✅ Blocked 상태의 proxy는 로컬 캐시에서 계속 제공한다. Maximum component age를 -1로 두면 재확인을 하지 않는다
- ⚠️ 원격이 영구히 사라진 뒤 캐시가 무기한 유지되는지는 문서에 없다. 새 proxy에는 cleanup policy를 걸지 않는다. 시험에서는 원격 정지·Blocked 상태에서 캐시 무효화를 해도 계속 제공했다
- ✅ 3.98.1이 3.18.1을 프록시할 때 maven 메타데이터(group 병합 포함)·npm tarball URL(새 Nexus 주소로 바뀜)·raw·docker 커넥터는 동작. pypi index는 ⚠️
- ✅ 메타데이터는 Maximum metadata age(기본 1440분) 동안 캐시된다. 그 사이 원격에 올라온 npm 새 버전은 404, maven-metadata.xml·docker 태그는 옛 값이 나온다. 차분을 받기 전에 proxy와 group 모두 `POST /service/rest/v1/repositories/<이름>/invalidate-cache`
- ✅ 3.18.1은 OCI 형식 매니페스트를 docker v2 Content-Type으로 내보내, skopeo와 새 proxy가 `unsupported docker v2s2 media type` 오류를 낸다. docker v2 형식 이미지는 정상. 이미지마다 소스에서 `skopeo inspect`로 먼저 확인한다
- 미리 채우기는 공식 기능이 아니다(공식은 Pro의 Content Replication뿐). 미리 채우는 GET도 CE 하루 요청 수에 들어간다

### 5.3 D-2. API로 복사 (docker는 skopeo)

#### 전제조건

- ✅ 검색 API: `GET /service/rest/v1/search`, `/search/assets`, `/search/assets/download`. 응답의 `continuationToken`이 null이 될 때까지 반복
- ✅ 3.18.1의 `/service/rest/swagger.json`(인증 없이 열림)에 있는 것: `/v1/assets`, `/v1/components`(GET·POST), `/v1/search`, `/v1/search/assets`, `/v1/search/assets/download`, `/v1/repositories`(GET만, 상세 설정 없음), `/v1/tasks`(조회·실행), `/v1/script`, `/beta/security/users`. 역할·privilege·blob store 목록·LDAP API는 없다. 페이지 크기는 assets·components 10개, search는 이번 데이터(24건)를 한 번에 돌려줌
- docker는 3.18.1의 docker hosted 리포지토리가 포트 커넥터나 리버스 프록시로 이미 열려 있어야 한다. 닫혀 있으면 온프레미스 설정 변경이 필요하다

#### 절차

1. 새 Nexus에 포맷별 hosted 리포지토리 생성
2. 3.18.1에서 자산 목록 조회 → 내려받기 → 새 Nexus의 components API로 업로드. ✅ maven release·raw·npm은 components API로 올라간다. 체크섬·`maven-metadata.xml`은 올리지 않는다(타겟이 생성). 이미 있는 경로는 HEAD로 확인해 건너뛴다(ALLOW_ONCE 리포는 같은 버전 재업로드가 400)
3. ✅ maven snapshot 리포는 components API가 400(`Upload to snapshot repositories not supported, use the maven client.`)이다. 경로로 PUT한 뒤 `Repair - Rebuild Maven repository metadata` 태스크를 돌려야 `-SNAPSHOT`이 해석된다
   ```
   curl -u "$TGT_AUTH" --upload-file <파일> https://<aws-nexus>/repository/<snapshot 리포>/<소스와 같은 경로>
   ```
4. docker 이미지는 레지스트리 간 복사. ✅ 대상에 네임스페이스까지 적는다. `<aws-nexus>:<docker-port>/`만 주면 `lib/app`이 `app`으로 들어간다
   ```
   # 자격증명은 환경변수나 인증 파일로 주입한다. HTTP 커넥터면 --src-tls-verify=false
   for img in $(curl -s -u "$SRC_AUTH" http://<onprem-nexus>:<docker-port>/v2/_catalog | jq -r '.repositories[]'); do
     ns=$(dirname "$img"); [ "$ns" = . ] && ns=""
     skopeo sync --src docker --dest docker \
       <onprem-nexus>:<docker-port>/$img <aws-nexus>:<docker-port>/$ns
   done
   ```
5. 리포지토리별 컴포넌트 수를 양쪽에서 비교 ✅
6. 컷오버 전까지 올라온 것은 같은 스크립트를 다시 돌려 차분만 반영 ✅ (신규분만 올라감)

#### 제약

- ✅ components 업로드 API 지원 포맷: Maven, APT, Composer, Helm, npm, NuGet, PyPI, R, Raw, RubyGems. **Docker는 없음**
- ✅ 공식 Repository Export 태스크는 3.24.0 이상에만 있고 라이선스가 필요해 3.18.1에서는 못 쓴다
- ✅ 업로드 일시·업로더는 새 값(복사 시각, 복사 계정)으로 바뀐다. 3.18.1 API는 이 값을 내주지 않아 원본 값을 따로 남기기도 어렵다
- ✅ `skopeo sync`는 태그를 지정하지 않으면 모든 태그를 복사한다
- ✅ skopeo 1.13은 3.18.1을 소스로 동작하고 `_catalog`·태그 목록도 나온다. 다이제스트 일치. OCI 형식 이미지는 5.2 제약 참고. crane·regctl은 ⚠️
- 커뮤니티 스크립트 `nexus-repository-import-scripts`는 2025-10-09에 보관 처리(읽기 전용)됐고 docker를 지원하지 않는다. `n3dr`은 개인 프로젝트로 3.18.1 호환성 미확인

### 5.4 D-3. 복제본에서 업그레이드

#### 전제조건

- ✅ Sonatype은 운영 백업으로 테스트 마이그레이션을 하라고 권장한다
- ✅ `Admin - Export databases for backup` 태스크를 인스턴스 간 복사에 쓰지 말라고 명시돼 있다. 이 태스크는 만든 그 인스턴스에 복원하는 용도이며, 실행 중 리포지토리를 잠시 읽기 전용으로 만든다
- 공식 이전 방법은 정지 상태 복사다. 패치는 아니지만 온프레미스를 한 번 멈춰야 한다

#### 절차

1. 가동 중에 Blob Store를 AWS로 1차 rsync ✅
2. 온프레미스 Nexus 정상 종료 → 애플리케이션 디렉터리, 데이터 디렉터리(`$data-dir/db` 포함) 복사 → Blob Store 2차 `rsync --del`로 차분만 반영 → 온프레미스 재기동 ✅
   ```
   rsync -a --exclude=/blobs/ --exclude=/cache/ --exclude=/tmp/ $DATA/ <aws>:$DATA/
   rsync -a --del $DATA/blobs/ <aws>:$DATA/blobs/
   ```
3. AWS에서 3.18.1 그대로 기동해 정상 동작 확인 ✅ (수량·기존 계정 로그인)
4. 복제본을 3.70.5로 업그레이드 (Java 8 또는 11). ✅ 공식 이미지 3.70.5는 Java 8. 로그에 `Upgrade complete`
5. Database Migrator 3.70.5로 OrientDB → H2 전환 (CE는 3.70.x에서 H2만 가능). ✅ 순서:
   1. 3.70.5는 태스크 생성 REST API가 없어(조회만) `Admin - Export databases for backup` 태스크를 UI에서 만들어 실행
   2. Nexus 정지 → 백업 폴더에서 실행 (jar는 같은 주소의 `.sha1`로 검증)
   ```
   # https://download.sonatype.com/nexus/nxrm3-migrator/nexus-db-migrator-3.70.5-02.jar
   java -Xmx16G -Xms16G -XX:+UseG1GC -XX:MaxDirectMemorySize=28672M \
     -jar nexus-db-migrator-3.70.5-02.jar --migration_type=h2 -y
   cp nexus.mv.db $DATA/db/
   echo 'nexus.datastore.enabled=true' >> $DATA/etc/nexus.properties
   ```
   3.70.5로 기동하면 browse·search 재빌드가 자동으로 돈다(6장)
6. 3.98.1로 업그레이드 (번들 Java 21). ✅ 기동 후 CE 라이선스 동의, cleanup 정책 리포 연결을 다시 지정
7. 필요하면 H2 → PostgreSQL 전환 (CE는 3.77.x 이후) ⚠️

#### 제약

- ✅ OrientDB 파일은 반드시 정지 상태에서 복사하고 대상 디렉터리는 비어 있어야 한다. `cache`와 `tmp`는 복사하지 않는다
- ✅ `$data-dir/keystores/node/`를 같은 위치에 둔다. Blob Store 절대 경로가 바뀌면 DB 내 경로 수정이 필요하다
- ✅ 직행 시 넘는 임계점: 3.26.0(`jetty-https.xml`이 설치 디렉터리 밖이면 수정), 3.41.0(PyPI 메타데이터 재빌드 태스크)
- ✅ 3.87.0 이상은 기존 Java truststore를 재사용하지 않아 프록시·LDAP용 인증서를 다시 넣어야 한다
- ✅ 3.18.1 → 3.70.5 직행은 시험 데이터에서 통과했다(수량·사용자·역할·태스크·docker 유지). 근거는 경로표에 금지나 중간 단계가 없다는 것뿐이고 명시적 보증 문구는 없으므로, 운영 복제본으로 먼저 리허설한다
- ✅ 3.98.1까지 넘어오는 것: 리포·blob store·사용자(비밀번호 그대로)·역할·Realm·스케줄 태스크. cleanup 정책은 정의만 넘어오고 리포 연결이 풀린다(`inUseCount 0`). `Admin - Export databases for backup` 태스크는 3.98.1에서 사라진다
- ✅ 업그레이드한 인스턴스는 SSRF 보호가 꺼진 채(`enabled=false`) 올라와 기존 proxy가 그대로 동작한다. 켜려면 5.2의 API로 허용 목록을 먼저 넣는다
- ✅ 3.70.5 기동 때 docker 매니페스트의 Content-Type을 자동으로 고친다. 3.18.1에서 OCI가 잘못 표시된 이미지도 D-3 뒤에는 받을 수 있다
- 복사 이후 온프레미스에 올라온 산출물은 넘어오지 않는다. D-1의 proxy나 D-2의 스크립트로 차분을 메운다

### 5.5 설정(사용자·역할·리포 정의) 옮기기

D-1과 D-2는 콘텐츠만 옮긴다. 설정은 따로 추출해 새 인스턴스에 다시 만든다.

- ✅ 3.18.1에는 역할·privilege API가 없다. 사용자는 `/service/rest/beta/security/users`(beta)로 조회된다
- ✅ Groovy 스크립트는 3.21.2부터 기본 비활성화다. 3.18.1에서는 관리자 권한으로 Script API를 쓸 수 있어, 읽기 전용 스크립트로 리포·blob store·역할·사용자 정의를 JSON으로 뽑을 수 있다. 단, 스크립트 등록 자체가 온프레미스 DB에 쓰기 한 건을 만든다. 끝나면 `DELETE /service/rest/v1/script/<이름>`으로 지운다
- ✅ 새 인스턴스에서는 Groovy를 쓰지 않는다. 2026년 12월 지원 종료 예정이므로 REST API(`/v1/security/roles`, `/v1/security/users`)로 다시 만든다. 재생성한 역할로 쓰기 허용 리포 201, 그 외 403 확인
- ✅ D-1·D-2에서 로컬 사용자 비밀번호는 옮겨지지 않는다(REST 생성 시 새 비밀번호 필수, 기존 비밀번호는 401). 재설정 절차를 준비한다. D-3은 비밀번호가 유지된다

### 5.6 공식 복제 기능은 3.18.1에 해당 없음

| 기능 | 요구사항 |
|---|---|
| Repository Replication (Legacy) | Pro 전용, 3.34.0 이상, 양쪽 같은 버전 |
| Content Replication | Pro 라이선스, 양쪽 같은 버전, PostgreSQL |
| Instance Migrator | 소스 3.70.5(OrientDB), 타겟 3.90.2 이상. Pro·CE 모두 가능 |

### 5.7 고르는 기준

| 상황 | 방식 |
|---|---|
| 온프레미스를 한 번도 멈출 수 없고, 당분간 병행 운영한다 | D-1 |
| 온프레미스 폐기가 확정이고, 결과를 hosted로 깔끔하게 남기고 싶다 | D-2 |
| 사용자·권한·리포 설정까지 그대로 옮겨야 하고, 한 번 정지는 가능하다 | D-3 (+ 차분은 D-1 또는 D-2) |

권장은 D-1이다. 온프레미스에 읽기만 발생하고 컷오버 전까지 계속 따라온다. 가장 강한 반론은, 요청되지 않은 자산이 온프레미스 폐기와 함께 사라진다는 점이다. 폐기가 목표라면 D-2나 D-3이 맞다.

## 6. 사후 태스크 ✅

- 마이그레이션 후 자동 실행: `Rebuild repository browse`, `Rebuild repository search`
- Helm 사용 시 수동 실행: `Rebuild Helm metadata`
- 진행 확인용 태스크 로그 상태: `repository.rebuild-index`, `create.browse.nodes`, `component.normalize.version` 등
- **태스크 진행 중 재시작 금지** (browse·search 인덱스 손상 위험)
- 사후 태스크 완료 전에는 버전 업그레이드 금지
- ✅ D-3에서 migrator 뒤 3.70.5 첫 기동 때 browse·search 재빌드가 자동으로 돌고, `$data-dir/log/tasks/`에 `create.browse.nodes-*`·`repository.rebuild-index-*`·`component.normalize.version-*` 로그가 생긴다

## 7. 검증

| 항목 | 방법 |
|---|---|
| 기동 | 로그에서 `Started Sonatype Nexus` 확인 ✅. 실제 문구는 `Started Sonatype Nexus COMMUNITY 3.98.1-01`(3.18.1은 `… OSS 3.18.1-01`)이라 `Started Sonatype Nexus Repository`로는 찾을 수 없다 |
| Blob | Blob Store 검증 결과 불일치 없음 ✅. 3.98.1 CE에서는 `Repair - Data Repair Plan`을 기간 지정으로 돌려 계획 항목 0건인지 본다 |
| 업로드 | UI 업로드 + 빌드 도구 publish → HTTP 200/201 ✅ (`mvn deploy`, curl PUT 201. UI는 시험 안 함) |
| 다운로드 | hosted 리포와 group 리포 양쪽으로 빌드 실행 ✅ (`mvn dependency:get`, `npm install`, `skopeo copy`) |
| 수량 | 리포별 컴포넌트·에셋 수 소스와 비교 (마이그레이터 리포별 로그 활용). 경로 D는 양쪽 `/v1/components`를 끝까지 넘겨 센다 ✅ |
| 권한 | 대표 계정별 읽기·쓰기 권한 ✅, LDAP 로그인 ⚠️ |
| Jenkins | 테스트 잡에서 빌드 → 신규 Nexus 업로드 → 서비스 서버 다운로드 |

✅ 공식 권장: 위 검증 단계를 테스트 CI 빌드로 자동화한다.

## 8. 컷오버 (작업일)

월·수·금 점심 배포 시간대는 피한다.

| 시점 | 작업 |
|---|---|
| T-7일 | 리허설 완료 (운영 복제본 대상, 소요 시간 측정) |
| T-1일 | 초기 콘텐츠 이관 완료, 폴링 가동 중 확인 |
| T-0 시작 | Jenkins 배포·업로드 잡 일시 중지, 소스 쓰기 차단 공지 |
| T+10분 | 폴링으로 마지막 변경분 반영 확인 → `stop-migrate-content` |
| T+20분 | 수량·샘플 검증 |
| T+30분 | DNS(또는 Jenkins `settings.xml`·Gradle·npm 설정) 신규 Nexus로 전환 |
| T+40분 | 테스트 잡 성공 확인 → Jenkins 잡 재개 |
| T+1~2주 | 소스 읽기 전용 유지 후 폐기 |

**[추가]** 경로 D에서는 폴링 대신 다음으로 마지막 변경분을 맞춘다. D-1은 proxy·group 캐시 무효화(`invalidate-cache`) → 미리 채우기 스크립트를 한 번 더 → proxy를 Blocked로 전환, D-2는 복사 스크립트 재실행, D-3은 복사 이후 차분을 D-1 또는 D-2로 반영. ✅ 무효화를 빼면 D-1에서 새 npm 버전이 404

## 9. 롤백

- 경로 A: 소스 Nexus는 변경되지 않고 계속 기동 상태이므로 **DNS·Jenkins URL만 원복**
- 전환 후 신규에 올라간 산출물은 소스에 없다. 롤백 시 해당 기간 산출물을 다시 올리거나 다시 빌드한다
- 경로 C: ✅ 원본 OrientDB는 변경되지 않으므로 복구 지점으로 사용 가능 (공식 "Reverting Back to OrientDB" 절차 참조)
- **[추가]** 경로 D: 세 방식 모두 온프레미스 3.18.1이 그대로 남으므로 URL만 원복한다. ✅ 시험에서 새 Nexus가 3.18.1에 보낸 요청은 GET·HEAD뿐이었고, 3.18.1 재기동 후 리포별 수량이 그대로였다
- 롤백 판단 기준 사전 합의: 예) 업로드·다운로드 실패율, 빌드 실패 건수, 전환 후 경과 시간

## 10. 버전별 주의사항 ✅

| 버전 | 변경 |
|---|---|
| 3.21.2 | Groovy 스크립트 기본 비활성화 **[추가]** |
| 3.26.0 | `jetty-https.xml`이 설치 디렉터리 밖에 있으면 수정 필요 **[추가]** |
| 3.41.0 | PyPI 리포지토리 메타데이터 재빌드 태스크 실행 필요 **[추가]** |
| 3.69.0 | Java 17 지원 시작, H2 내보내기 태스크 추가 |
| 3.70.x | OrientDB·Java 8/11 마지막 지원 |
| 3.71.0 | OrientDB·Java 8/11 지원 중단, 내장 H2 2.x로 변경 |
| 3.77.x | CE에서 PostgreSQL 사용 가능, 첫 기동 시 CE 라이선스 동의 |
| 3.81.0 | Jetty 9 → 12. 커스텀 Jetty 설정, Nexus 직접 HTTPS, 요청 로그 커스텀 시 수정 필요 |
| 3.87.0 | 공식 설치본에 Java 21 내장, 기존 truststore 재사용 안 됨 |
| 3.90.2 | Instance Migrator 타겟 최소 버전 (OrientDB 소스 기준) |
| 3.98.1 | 현재 최신 (2026-11-05 릴리스) **[추가]** |

## 검증 결과 (2026-11-16, 로컬 Docker)

source: `sonatype/nexus3:3.18.1`(OrientDB, Java 8, 익명 접근 끔), blob store 2개, maven hosted(릴리스·스냅샷)·proxy·group, raw·npm·docker hosted, 로컬 사용자 2명·역할 1개, cleanup 정책 1개, 스케줄 태스크 2개, 컴포넌트 약 20개. target: `sonatype/nexus3:3.98.1` CE(H2, Java 21) 신규 설치. D-3은 3.18.1 데이터 복사본을 3.70.5 → Database Migrator(H2) → 3.98.1로 올림. 도구는 skopeo 1.13·Maven 3.8·npm 9. PostgreSQL·S3·HTTPS·LDAP·pypi·Jenkins 연동은 시험하지 않음.

| 항목 | 결과 |
|---|---|
| 1.1 DB 종류·컴포넌트 수 | 통과. `db/`에 OrientDB 폴더, components API 10개 단위 페이지 |
| 1.3 CE 라이선스 동의 | 동의 전 GET·PUT 403, API로 동의 후 정상. 업그레이드 인스턴스도 동의 필요 |
| 5.2 사설 대역 허용 | **실패** (`allowPrivateNetworks=true` 무효) → SSRF 보호 API의 `allowedDomains`로 수정 |
| 5.2 D-1 proxy·group·인증 | maven·npm·raw·docker 통과. raw는 Strict Content Type Validation 끔, group에 maven-central 추가 |
| 5.2 미리 채우기 | maven·npm·raw 통과. docker는 매니페스트만 채워짐 → 커넥터로 pull |
| 5.2 차분·Blocked | 캐시 무효화 없이는 새 npm 버전 404 → 8장 순서 수정. Blocked + 원격 정지에서 캐시 제공 |
| 5.2 docker OCI 매니페스트 | 3.18.1이 Content-Type을 잘못 붙여 skopeo 실패. v2 형식은 정상 |
| 5.3 swagger·검색 API | 엔드포인트 목록 확인, 역할 API 없음, `continuationToken` 반복 동작 |
| 5.3 components API 업로드 | maven release·raw·npm 통과. **snapshot 리포 400** → PUT + 메타데이터 재빌드 태스크로 수정 |
| 5.3 `skopeo sync` | **네임스페이스 누락** (`lib/busybox` → `busybox`) → 대상에 네임스페이스를 붙이는 반복문으로 수정. 다이제스트 일치 |
| 5.3 재실행 차분·수량 비교 | 신규분만 업로드, 리포별 수량 일치. 업로드 일시·업로더는 새 값 |
| 5.4 rsync 복사 → 3.18.1 기동 | 통과 |
| 5.4 3.18.1 → 3.70.5 직행 | 통과 (Java 8 이미지) |
| 5.4 Database Migrator → H2 | 통과. 백업 태스크는 UI로 생성, migrator는 `-y` 필요 |
| 5.4 3.98.1 업그레이드 | 수량·사용자(비밀번호)·역할·태스크·docker 유지. **cleanup 정책 리포 연결 풀림**, SSRF 보호 꺼진 채 기동 |
| 5.5 설정 추출·재생성 | Groovy 추출 → REST 재생성 통과, 비밀번호는 재설정 필요 |
| 6장 사후 태스크 | browse·search 재빌드 자동 실행, 태스크 로그 3종 확인 |
| 7장 기동 로그 | `Started Sonatype Nexus Repository` 문구 없음 → `Started Sonatype Nexus`로 수정 |
| 7장 Blob·업로드·다운로드·권한 | Data Repair Plan 0건, mvn·npm·skopeo 통과, 역할별 201/403 |
| 9장 롤백 | 3.18.1에 GET·HEAD만 발생, 재기동 후 수량 동일 |

## 11. 작업 전 확인 필요

- [ ] 현재 버전·DB·에디션 (1.1 표)
- [ ] Instance Migrator 다운로드·실행 명령
- [ ] H2/PostgreSQL 소스의 Instance Migrator 지원 여부
- [ ] AWS 타겟 EC2·RDS 권장 사양 (Sonatype AWS 레퍼런스 아키텍처 XS/S)
- [ ] 온프레미스 ↔ AWS 네트워크 경로와 대역폭 (Blob 용량 기준 이관 시간 산정)
- [ ] **[추가]** 3.18.1의 총 컴포넌트 수 (CE 한도 40,000개와 비교)
- [ ] **[추가]** 3.18.1의 `/service/rest/swagger.json`에서 쓸 수 있는 REST 엔드포인트 목록
- [ ] **[추가]** 온프레미스 폐기 여부와 시점 (경로 D의 방식 선택 기준)
- [ ] **[추가]** docker hosted 리포지토리의 커넥터 포트가 열려 있는지
- [ ] **[추가]** 최신 Nexus proxy로 3.18.1의 리포지토리 1개를 받아 보는 시험 (포맷별 1건)
- [ ] 3.18.1 docker 이미지의 매니페스트 형식 (OCI면 D-1·D-2로 복사 안 됨, 5.2 제약)
- [ ] 3.18.1에서 cleanup 정책을 건 리포 목록 (D-3 뒤 다시 연결)

## 참고 (공식 문서)

- [Upgrading to Nexus Repository 3.71.0 and Beyond](https://help.sonatype.com/en/upgrading-to-nexus-repository-3-71-0-and-beyond.html)
- [Nexus Repository Upgrade Paths](https://help.sonatype.com/en/nexus-repository-upgrade-paths.html)
- [What to Choose - Instance Migrator or Database Migrator](https://help.sonatype.com/en/what-to-choose---instance-migrator-or-database-migrator.html)
- [Instance Migrator](https://help.sonatype.com/en/instance-migrator.html)
- [OrientDB to Self-Hosted PostgreSQL Migration](https://help.sonatype.com/en/orientdb-to-self-hosted-postgresql-migration.html)
- [Configure the Migrator](https://help.sonatype.com/en/configure-the-migrator.html)
- [Run The Migrator](https://help.sonatype.com/en/run-the-migrator.html)
- [Migrating to a New Database](https://help.sonatype.com/en/migrating-to-a-new-database.html)
- [H2 pre 3.69 Upgrade](https://help.sonatype.com/en/h2-pre-3-69-java-8-or-11.html)
- [Upgrading a Standalone Instance](https://help.sonatype.com/repomanager3/installation-and-upgrades/upgrading-a-standalone-instance)
- [Best Practices for Upgrading Nexus Repository 3](https://support.sonatype.com/hc/en-us/articles/24148134771987-Best-Practices-for-Upgrading-Nexus-Repository-3)

### 경로 D 관련 **[추가]**

- [Upgrading from Nexus Repository Manager 2](https://help.sonatype.com/en/upgrading-from-nexus-repository-manager-2.html) (proxy 방식, hosted 전환 불가)
- [Configurable Repository Fields](https://help.sonatype.com/en/configurable-repository-fields.html) (Blocked, Auto blocking, 원격 인증)
- [Search API](https://help.sonatype.com/en/search-api.html) · [Pagination](https://help.sonatype.com/en/pagination.html) · [Components API](https://help.sonatype.com/en/components-api.html)
- [Docker Registry](https://help.sonatype.com/en/docker-registry.html)
- [인스턴스를 다른 서버로 옮기기 (정지 상태 복사)](https://support.sonatype.com/hc/en-us/articles/360010352014)
- [Prepare a Backup](https://help.sonatype.com/en/prepare-a-backup.html) · [Tasks](https://help.sonatype.com/en/tasks.html)
- [CE Onboarding](https://help.sonatype.com/en/ce-onboarding.html) (사용량 한도) · [System Requirements](https://help.sonatype.com/en/sonatype-nexus-repository-system-requirements.html)
- [Java Compatibility Matrix](https://help.sonatype.com/en/java-compatibility-matrix.html)
- [Content Replication](https://help.sonatype.com/en/content-replication.html) · [Repository Replication (Legacy)](https://help.sonatype.com/en/repository-replication--legacy-.html) · [Repository Export](https://help.sonatype.com/en/repository-export.html)
- [Script API](https://help.sonatype.com/en/script-api.html) (Groovy 비활성화·지원 종료)
