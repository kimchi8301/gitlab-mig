# Nexus Repository 온프레미스 → AWS 마이그레이션 작업 가이드

> 표기: ✅ 공식 문서 확인 / ⚠️ 공식 문서 미확인(작업 전 확인)
> 기준: Sonatype 공식 문서 (2026-11 기준, 최신 릴리스 3.98.x)

---

## 0. 결론

| 현재 소스 | 권장 경로 |
|---|---|
| **OrientDB** (구버전 레거시 대부분) | **경로 A: Instance Migrator** — 온프레미스 3.70.5 업그레이드 → AWS 최신 신규 설치(PostgreSQL + S3) → 라이브 이관 |
| H2 / PostgreSQL | **경로 B: 인플레이스 업그레이드 후 이전** — 온프레미스에서 최신까지 업그레이드 → AWS로 이동 |
| AWS 이관 없이 DB만 교체 | 경로 C: Database Migrator (참고용) |

- ✅ OrientDB를 지원하는 마지막 릴리스는 3.70.x
- ✅ 소스·타겟이 다른 네트워크이거나 Blob Store가 File → S3로 바뀌면 Instance Migrator 사용 권장
- ✅ Instance Migrator는 소스를 띄운 상태로 이관하고, 이후 신규 업로드분을 폴링으로 계속 따라감 → **다운타임 최소, 소스 원본 유지 = 롤백 용이**

---

## 1. 사전 확인 (Day -N)

### 1.1 현재 상태 수집
| 항목 | 확인 방법 | 기록 |
|---|---|---|
| 버전 | UI 우측 상단 또는 `Admin > System > System Information` | |
| DB 종류 | `$data-dir/db` 구조 확인 ⚠️ (OrientDB: `component`·`config`·`security` 폴더 / H2: `nexus.mv.db` / PostgreSQL: `$data-dir/etc/fabric/nexus-store.properties`) | |
| 에디션 | CE(무료 에디션) / Pro | |
| Java 버전 | `java -version` | |
| Blob Store | 종류(File/S3), 경로, 용량 | |
| 리포지토리 목록 | 포맷별 hosted / proxy / group 개수 | |
| 인증 | LDAP·Realm 설정, 로컬 유저 수 | |
| 연동 | Jenkins `settings.xml`, Gradle, npm 등 Nexus URL 사용처 | |

> 공식 문서 "Determining Current Database" 페이지로 DB 종류를 최종 확인하세요.

### 1.2 미지원·주의 포맷 점검
- ✅ PostgreSQL·H2는 Bower와 커뮤니티 포맷(APK, Composer, CPAN, Puppet 등)을 지원하지 않아 이관되지 않음
- ✅ Instance Migrator 기준 미이관: LDAP 연결 설정, Realm, GitLFS 콘텐츠, 감사 로그, 외부 역할 멤버십(LDAP 유저는 재로그인 필요)
- ✅ Instance Migrator는 **hosted 리포지토리 콘텐츠만** 이관. proxy 캐시는 이관 안 됨 (신규에서 다시 받아 채워짐)
- ✅ Maven metadata.xml, Helm index 등 포맷 메타데이터는 타겟에서 재생성

### 1.3 에디션 제약
- ✅ 3.70.x에서 PostgreSQL로 옮기려면 Pro 라이선스 필요
- ✅ CE는 3.77.x 이상에서 PostgreSQL 사용 가능 → 경로 A는 타겟이 최신이므로 CE도 PostgreSQL 사용 가능
- ⚠️ Instance Migrator 자체의 에디션 제약 여부는 다운로드 페이지에서 확인

---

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
2. RDS PostgreSQL 생성
   - DB 이름 `nexus`, UTF8
   - ✅ 스키마가 없으면 수동 생성 후 권한 부여
     ```sql
     CREATE SCHEMA nexus;
     GRANT USAGE, CREATE ON SCHEMA nexus TO <nexus_user>;
     ```
   - ✅ autovacuum 켜기 권장
3. `$data-dir/etc/fabric/nexus-store.properties` 작성 (✅ 사용자는 DB 소유자여야 함)
   ```properties
   username=<postgres_user>
   password=<postgres_password>
   jdbcUrl=jdbc\:postgresql\://<rds-endpoint>\:5432/nexus
   ```
   - 비밀번호는 Secrets Manager 등에서 주입하고 파일 권한 제한
4. S3 버킷 생성 + EC2 IAM 역할 부여
5. `$data-dir/etc/nexus.properties` 설정
   ```properties
   nexus.user.configuration.source.enabled=true
   # 타겟이 3.92 이상이고 온프레미스 proxy 리포를 이관할 때
   nexus.proxy.allowPrivateNetworks=true
   ```
6. ✅ **소스와 같은 이름으로 Blob Store 생성** (타입은 S3)
7. ✅ **기본 생성 리포지토리 삭제** (`maven-central`, `maven-releases`, `maven-snapshots`, `nuget-hosted` 등) — 남겨 두면 설정 불일치·ID 충돌 발생
8. 타겟 재시작

### 2.3 온프레미스 소스 준비
1. ✅ 최신 3.70.x(3.70.5)로 업그레이드 — Java 8/11 유지 (OrientDB는 Java 17 미지원)
2. 기동 후 정상 동작 확인
3. ✅ cipher 비밀번호 생성 (24자 이상)
   ```bash
   openssl rand -base64 32
   ```
4. ✅ `$NEXUS_DATA/etc/nexus.properties`에 추가
   ```properties
   nexus.migrator.cipher.password=<생성한 값>
   nexus.user.configuration.source.enabled=true
   ```
5. 소스 재시작
   - ✅ cipher 미설정 시 비밀번호·토큰·S3 자격증명 등이 이관되지 않아 타겟에서 수동 재설정 필요

### 2.4 네트워크
- 마이그레이터 실행 위치에서 소스(온프레미스)와 타겟(AWS) **양쪽 Nexus URL에 HTTP 접근** 필요 (REST API 기반)
- VPN 또는 Direct Connect 경로, 보안 그룹·방화벽 오픈

### 2.5 마이그레이터 설정
⚠️ 다운로드·실행 명령은 공식 "Instance Migrator > Getting Started" 페이지에서 확인

`application.properties` 예시 (✅ 공식 예시 기반):
```properties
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

---

## 3. 경로 B — H2/PostgreSQL 소스

1. ✅ H2이고 3.69 미만이면: 3.69.0 업그레이드 → `Admin - Export SQL database to script` 태스크 실행 → Java 17 → 3.70.0~3.87.1 범위로 업그레이드해 임포트 완료 (✅ 이 범위를 넘기 전에 임포트 필수)
2. 최신 버전까지 업그레이드
3. (선택) ✅ H2 → PostgreSQL: Database Migrator `h2_to_postgres`
4. AWS 이동: 앱 디렉터리 + 데이터 디렉터리 + Blob 이동
   - ⚠️ Instance Migrator가 H2/PostgreSQL 소스를 지원하는지 공식 문서로 확인 → 지원하면 경로 A와 동일하게 진행하는 것이 가장 간단

---

## 4. 경로 C — Database Migrator (참고)

같은 환경에서 DB만 바꿀 때 사용. ✅ 온프레미스에서 클라우드로 직접 이관은 미지원.

### 공통 요구사항 (✅)
- OpenJDK 필요 (Oracle JDK 미지원), OrientDB 소스는 Java 8/11
- RAM 16GB 이상
- 디스크: DB 디렉터리의 3배 (최소 10GB)
- Nexus 중지 상태에서 수행, 마이그레이션 전후 같은 버전으로 기동
- 단방향 (원본 OrientDB는 변경되지 않아 복구 지점으로 사용 가능)

### OrientDB → H2
```bash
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
```bash
java -Xmx16G -Xms16G -XX:+UseG1GC \
  -XX:MaxDirectMemorySize=28672M \
  -jar nexus-db-migrator-*.jar \
  --migration_type=postgres \
  --db_url="jdbc:postgresql://<host>:<port>/nexus?user=<user>&password=<pw>"
# Java 11 OrientDB 환경: --add-exports java.base/sun.nio.ch=ALL-UNNAMED 추가
# 기동 전 PostgreSQL에서: VACUUM(FULL, ANALYZE, VERBOSE);
```

### H2 → PostgreSQL
```bash
# $data-dir/db 디렉터리에서 실행
java -Xmx16G -Xms16G -XX:+UseG1GC -XX:MaxDirectMemorySize=28672M \
  -jar nexus-db-migrator-*.jar \
  --migration_type=h2_to_postgres \
  --db_url="jdbc:postgresql://<host>:<port>/nexus?user=<user>&password=<pw>&currentSchema=nexus"
```

> ⚠️ **알려진 이슈**: Database Migrator 3.94.0~3.98.0은 H2↔PostgreSQL 이관 시 OCI 리포지토리 테이블이 잘못 변환될 수 있음. OCI 리포가 있으면 해당 버전 사용 금지.

---

## 5. 사후 태스크 (✅ 공통)

- 마이그레이션 후 자동 실행: `Rebuild repository browse`, `Rebuild repository search`
- Helm 사용 시 수동 실행: `Rebuild Helm metadata`
- 진행 확인용 태스크 로그 상태: `repository.rebuild-index`, `create.browse.nodes`, `component.normalize.version` 등
- **태스크 진행 중 재시작 금지** (browse·search 인덱스 손상 위험)
- 사후 태스크 완료 전에는 버전 업그레이드 금지

---

## 6. 검증

| 항목 | 방법 |
|---|---|
| 기동 | 로그에서 `Started Sonatype Nexus Repository` 확인 (✅) |
| Blob | Blob Store 검증 결과 불일치 없음 (✅) |
| 업로드 | UI 업로드 + 빌드 도구 publish → HTTP 200/201 (✅) |
| 다운로드 | hosted 리포와 group 리포 양쪽으로 빌드 실행 (✅) |
| 수량 | 리포별 컴포넌트·에셋 수 소스와 비교 (마이그레이터 리포별 로그 활용) |
| 권한 | 대표 계정별 읽기·쓰기 권한, LDAP 로그인 |
| Jenkins | 테스트 잡에서 빌드 → 신규 Nexus 업로드 → 서비스 서버 다운로드 |

> ✅ 공식 권장: 위 검증 단계를 테스트 CI 빌드로 자동화

---

## 7. 컷오버 (작업일)

> 월·수·금 점심 배포 시간대 회피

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

---

## 8. 롤백

- 경로 A: 소스 Nexus는 변경되지 않고 계속 기동 상태 → **DNS·Jenkins URL만 원복**
- 전환 후 신규에 올라간 산출물은 소스에 없음 → 롤백 시 해당 기간 산출물 재업로드 또는 재빌드 필요
- 경로 C: ✅ 원본 OrientDB는 변경되지 않으므로 복구 지점으로 사용 가능 (공식 "Reverting Back to OrientDB" 절차 참조)
- 롤백 판단 기준 사전 합의: 예) 업로드·다운로드 실패율, 빌드 실패 건수, 전환 후 경과 시간

---

## 9. 버전별 주의사항 (✅)

| 버전 | 변경 |
|---|---|
| 3.69.0 | Java 17 지원 시작, H2 내보내기 태스크 추가 |
| 3.70.x | OrientDB·Java 8/11 마지막 지원 |
| 3.71.0 | OrientDB·Java 8/11 지원 중단, 내장 H2 2.x로 변경 |
| 3.77.x | CE에서 PostgreSQL 사용 가능 |
| 3.81.0 | Jetty 9 → 12. 커스텀 Jetty 설정, Nexus 직접 HTTPS, 요청 로그 커스텀 시 수정 필요 |
| 3.87.0 | 공식 설치본에 Java 21 내장 |
| 3.90.2 | Instance Migrator 타겟 최소 버전 (OrientDB 소스 기준) |

---

## 10. 작업 전 확인 필요 (⚠️)

- [ ] 현재 버전·DB·에디션 (1.1 표)
- [ ] Instance Migrator 다운로드·실행 명령, 에디션 제약
- [ ] H2/PostgreSQL 소스의 Instance Migrator 지원 여부
- [ ] AWS 타겟 EC2·RDS 권장 사양 (Sonatype AWS 레퍼런스 아키텍처 XS/S)
- [ ] 온프레미스 ↔ AWS 네트워크 경로와 대역폭 (Blob 용량 기준 이관 시간 산정)

---

## 참고 (공식 문서)
- [Upgrading to Nexus Repository 3.71.0 and Beyond](https://help.sonatype.com/en/upgrading-to-nexus-repository-3-71-0-and-beyond.html)
- [Nexus Repository Upgrade Paths](https://help.sonatype.com/en/nexus-repository-upgrade-paths.html)
- [What to Choose - Instance Migrator or Database Migrator](https://help.sonatype.com/en/what-to-choose---instance-migrator-or-database-migrator.html)
- [OrientDB to Self-Hosted PostgreSQL Migration](https://help.sonatype.com/en/orientdb-to-self-hosted-postgresql-migration.html)
- [Configure the Migrator](https://help.sonatype.com/en/configure-the-migrator.html)
- [Run The Migrator](https://help.sonatype.com/en/run-the-migrator.html)
- [Migrating to a New Database](https://help.sonatype.com/en/migrating-to-a-new-database.html)
- [H2 pre 3.69 Upgrade](https://help.sonatype.com/en/h2-pre-3-69-java-8-or-11.html)
- [Upgrading a Standalone Instance](https://help.sonatype.com/repomanager3/installation-and-upgrades/upgrading-a-standalone-instance)
- [Best Practices for Upgrading Nexus Repository 3](https://support.sonatype.com/hc/en-us/articles/24148134771987-Best-Practices-for-Upgrading-Nexus-Repository-3)
