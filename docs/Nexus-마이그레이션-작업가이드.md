# Nexus Repository 온프레미스 → AWS 데이터 이관 작업 가이드

기준: Sonatype 공식 문서 (2026-11, 최신 릴리스 3.98.1). 소스는 온프레미스 3.18.1 · OrientDB · Java 8.

✅ 공식 문서 또는 로컬 Docker 시험(2026-11-16)으로 확인 · ⚠️ 공식 문서에 없음, 작업 전 확인

## 0. 결정 사항

| 항목 | 결정 |
|---|---|
| 온프레미스 3.18.1 | **그대로 둔다.** 업그레이드·설정 변경 없음, 읽기 요청만 받음 |
| AWS Nexus | **최신 버전을 새로 설치한다.** 이전 버전을 거쳐 올리는 업그레이드 없음 |
| 설치 형태 | EC2 1대에 bundle(tar.gz) 설치, systemd 서비스. 컨테이너 미사용 |
| DB | **미결정.** 서버에서 컴포넌트 수를 확정한 뒤 RDS PostgreSQL 또는 내장 H2 중 결정 (1.3) |
| 이관 방식 | 3.18.1의 REST API로 내려받아 새 Nexus의 hosted 리포에 올린다. docker는 skopeo. 컷오버 전까지 같은 스크립트로 차분 반영 |
| 설정 | 사용자·역할·리포 정의는 새 Nexus에서 REST API로 다시 만든다 |

이관되지 않는 것 (방식상 한계):
- 업로드 일시·업로더 → 복사 시각·복사 계정으로 바뀜 ✅
- 로컬 사용자 비밀번호 → 재설정 필요 ✅
- proxy 리포 캐시 → 새 Nexus가 원격에서 다시 받아 채움
- 새 Nexus(H2·PostgreSQL)가 지원하지 않는 포맷(Bower, APK·Composer·CPAN·Puppet 등 커뮤니티 포맷) ✅

## 1. 사전 확인

### 1.1 현재 상태 수집

| 항목 | 확인 방법 | 기록 |
|---|---|---|
| 버전 | UI 우측 상단 또는 `Admin > System > System Information` | 3.18.1 |
| 에디션 | CE(무료 에디션) / Pro | **CE** |
| Blob Store | 종류(File/S3), 경로, 용량 | **File, 약 200GB** |
| 리포지토리 목록 | 포맷별 hosted / proxy / group 개수 |  |
| 컴포넌트 수 | 3.18.1에는 사용량 화면이 없어 리포지토리별로 센다. `/service/rest/v1/components?repository=<이름>`을 `continuationToken`이 없어질 때까지 넘긴다(한 페이지 10개) ✅ |  |
| 인증 | LDAP·Realm 설정, 로컬 사용자 수, 역할 목록 |  |
| 연동 | Jenkins `settings.xml`, Gradle, npm 등 Nexus URL 사용처 |  |
| docker | hosted 리포의 커넥터 포트가 열려 있는지, 이미지 매니페스트 형식(4.4 제약) |  |

### 1.2 CE 한도

- ✅ CE는 총 컴포넌트 40,000개 · 하루 요청 100,000건을 넘으면, 두 수치가 모두 한도 아래로 내려올 때까지 신규 컴포넌트 추가가 막힌다 (DB 종류와 무관)
- 3.18.1의 컴포넌트 수가 40,000개를 넘으면 이관 전에 정리하거나 Pro를 검토한다
- ✅ 3.77.0 이상은 첫 기동 때 CE 라이선스 동의가 필요하다. 동의 전에는 GET·PUT 모두 403. API로는 `GET /service/rest/v1/system/eula` 응답의 `accepted`를 `true`로 바꿔 같은 주소로 POST

### 1.3 DB 선택 (미결정, 컴포넌트 수 확정 후 결정)

Nexus의 DB는 내장 H2 또는 외부 PostgreSQL 두 가지다. 설치본에 PostgreSQL은 들어 있지 않다 ✅

| 방안 | 내용 | 평가 |
|---|---|---|
| RDS PostgreSQL Single-AZ (db.t4g.small 수준) | 같은 리전 RDS에 연결 | 공식 권장(외부 PostgreSQL), Sonatype S 레퍼런스 구성. 자동 백업·PITR(시점 복구)·마이너 패치 자동. 월 약 $40 (서울, t4g.small 기준) |
| 내장 H2 | Nexus 프로세스 안에서 동작 | 비용 0, 가장 단순. CE 한도 안이면 H2 지원 범위(컴포넌트 100,000개·하루 200,000건) 안. 단 Sonatype XS 레퍼런스는 H2를 "운영 외 용도"로 규정 |
| 같은 EC2에 PostgreSQL 직접 설치 | localhost 연결 | **Best Practice 아님.** 금지 문구는 없으나 레퍼런스 구성에 없음. 메모리 경합·장애 동반, 백업·PITR·패치를 직접 운영 |
| 별도 EC2에 PostgreSQL | 직접 운영 | 공식 권장엔 맞지만 RDS 대비 이점 없이 운영 부담만 큼 |

판단 기준:
- ✅ CE는 DB와 상관없이 컴포넌트 40,000개 · 하루 요청 100,000건 한도 → PostgreSQL을 써도 용량·성능 이득은 거의 없음
- 컴포넌트 수가 40,000개를 넘으면 정리 또는 Pro 검토가 먼저 (1.2). Pro로 가면 RDS PostgreSQL
- CE 한도 안이면 RDS(공식 권장·관리형 백업)와 H2(단순·비용 0) 중 선택
- ✅ 백업은 DB와 Blob Store를 거의 같은 시각에 함께 받아야 한다. RDS는 DB와 EBS(Blob)를 한 시점으로 묶을 수 없어, 복구 뒤 불일치는 repair 태스크로 정리
- 반론: EC2 1대·단일 AZ라 RDS로 DB를 떼어도 EC2가 죽으면 Nexus도 멈춘다 → H2(일일 H2 백업 + EBS 스냅샷)가 더 합리적일 수 있다

## 2. AWS 설치

### 2.1 EC2 요건

- ✅ 3.78.0부터 bundle에 Java 21 JVM 포함 → OS에 Java를 따로 설치하지 않는다
- ✅ 메모리는 RAM의 2/3까지 Nexus에 배정. 단일 노드 XS 프로파일 4vCPU/16GiB, S 8vCPU/32GiB
- ✅ 파일 핸들이 부족하면 데이터가 손실된다 → systemd에 `LimitNOFILE=65536`
- ✅ 데이터 디렉터리는 `nexus.vmoptions`의 `-Dkaraf.data=<절대경로>`로 전용 EBS에 둔다. tmpdir도 1GB 이상 · noexec가 아닌 곳. 디스크 여유가 4GB 미만이면 DB가 읽기 전용이 된다
- ✅ 3.87.0 이상은 기존 Java truststore를 쓰지 않는다 → LDAPS·사내 인증서는 Nexus에 새로 넣는다

### 2.2 설치 순서

1. bundle 압축 해제 (`/opt/sonatype/nexus`), `nexus` 사용자 생성, 데이터 디렉터리 EBS 마운트
2. systemd 등록 ✅ (3.80부터 `nexus.rc`는 배포본에 없어 직접 만든다)
   ```
   [Unit]
   Description=nexus service
   After=network.target postgresql.service

   [Service]
   Type=forking
   LimitNOFILE=65536
   ExecStart=/opt/sonatype/nexus/bin/nexus start
   ExecStop=/opt/sonatype/nexus/bin/nexus stop
   User=nexus
   Restart=on-abort

   [Install]
   WantedBy=multi-user.target
   ```
3. (PostgreSQL로 결정 시) RDS PostgreSQL 생성. ✅ 버전은 PostgreSQL 커뮤니티 지원 기간 안의 것(14는 2026-11 지원 종료). DB 이름 `nexus`, UTF8, Nexus 사용자가 DB 소유자. 스키마가 없으면 만들고 권한을 준다. H2로 결정 시 3~4단계는 건너뛴다
   ```
   CREATE SCHEMA nexus;
   GRANT USAGE, CREATE ON SCHEMA nexus TO <nexus_user>;
   ```
4. (PostgreSQL로 결정 시) `$data-dir/etc/fabric/nexus-store.properties` 작성. 비밀번호는 Secrets Manager 등에서 주입하고 파일 권한을 제한한다
   ```
   username=<postgres_user>
   password=<postgres_password>
   jdbcUrl=jdbc\:postgresql\://<rds-endpoint>\:5432/nexus
   ```
5. S3 버킷 생성 + EC2 IAM 역할 부여 → Blob Store 생성
6. 기동 → CE 라이선스 동의(1.2) → 관리자 비밀번호 변경
7. 기본 생성 리포지토리(`maven-releases`, `maven-snapshots`, `nuget-hosted` 등)는 3.18.1 구성과 겹치면 지운다
8. 백업: DB(RDS 자동 백업 또는 H2 백업 태스크) · Blob Store · 데이터 디렉터리(`keystores/node` 포함)를 같은 시각에 받는다 ✅. EC2는 단일 AZ에 두되 **백업은 Multi-AZ에 보관**한다
   - Blob Store(S3): S3 Standard는 리전 내 AZ 3개 이상에 저장한다 ✅. One Zone-IA는 쓰지 않는다. 지우거나 덮어쓴 데이터를 되살릴 수 있게 버전 관리(versioning)를 켠다. 공식 문서는 S3 복제를 백업·재해 복구 수단으로 들고, 복제하려면 버전 관리가 있어야 한다 ✅
   - DB(H2): `Admin - Backup H2 Database` 태스크는 로컬 디스크에 zip을 만든다 ✅ → 만든 뒤 S3 백업 버킷으로 복사한다 (예: cron에서 `aws s3 cp`)
   - DB(RDS): 자동 백업·스냅샷은 리전 단위 S3에 저장된다 ✅. 다른 AZ에 복원되는지는 리허설에서 확인한다 (미확인)
   - 데이터 디렉터리 EBS: Amazon Data Lifecycle Manager로 스냅샷을 하루 1회 이상 뜬다. 스냅샷은 리전 내 모든 AZ에 복제되고 어느 AZ에서든 복원할 수 있다 ✅

## 3. 설정 다시 만들기

- ✅ 3.18.1에는 역할·privilege API가 없다. 리포 목록은 `GET /service/rest/v1/repositories`(상세 설정 없음), 사용자는 `GET /service/rest/beta/security/users`로 조회하고, 역할·리포 상세 설정은 UI에서 기록한다
- 3.18.1의 Groovy Script API로 설정을 뽑을 수는 있지만, 스크립트 등록이 온프레미스 DB에 쓰기를 만든다 → 온프레미스를 그대로 둔다는 결정에 따라 쓰지 않는다
- ✅ 새 Nexus에서는 REST API(`/v1/repositories/...`, `/v1/security/roles`, `/v1/security/users`)로 만든다. Groovy는 3.21.2부터 기본 비활성화이고 2026년 12월 지원 종료 예정
- ✅ 로컬 사용자는 새 비밀번호로만 만들 수 있다(기존 비밀번호는 401) → 재설정 안내를 준비한다
- raw hosted는 Strict Content Type Validation을 끈다 ✅ (3.18.1 기본값이 꺼짐이라, 켜 두면 형식을 판별 못 하는 파일이 404)
- proxy 리포(maven-central 등)와 group은 같은 이름·구성으로 새로 만든다. 캐시는 사용하면서 다시 채워진다
- LDAP 연결, Realm 순서, Base URL, 스케줄 태스크, cleanup 정책도 새로 설정한다

## 4. 콘텐츠 복사

### 4.1 전제

- ✅ 3.18.1에서 쓸 수 있는 API: `/v1/assets`, `/v1/components`(GET·POST), `/v1/search`, `/v1/search/assets`, `/v1/search/assets/download`, `/v1/repositories`(GET). 목록은 `/service/rest/swagger.json`(인증 없이 열림)에서 확인
- ✅ 응답의 `continuationToken`이 null이 될 때까지 반복 조회한다. 페이지 크기는 assets·components 10개
- docker는 3.18.1의 docker hosted 리포가 포트 커넥터나 리버스 프록시로 열려 있어야 한다
- 온프레미스 → AWS 경로(VPN 또는 Direct Connect)와 대역폭으로 Blob 용량 기준 복사 시간을 산정한다

### 4.2 docker 이미지를 skopeo로 옮기는 이유

- ✅ Nexus 업로드 API(components API)는 docker를 지원하지 않는다 → 파일 단위로 내려받아 올리는 방식을 쓸 수 없다
- docker 이미지는 매니페스트 1개와 레이어 여러 개로 이루어져, 레지스트리 프로토콜로 옮겨야 한다
- skopeo는 3.18.1의 docker 레지스트리에서 읽어 새 Nexus의 docker 레지스트리에 바로 쓴다 (docker pull·push와 같은 효과, docker 데몬 불필요)
- `skopeo sync`는 저장소의 모든 태그를 한 번에 복사하고, 다시 돌리면 이미 있는 이미지는 건너뛴다 → 컷오버 전 차분 반영에 그대로 쓴다
- ✅ 로컬 시험에서 다이제스트(이미지 지문)가 원본과 일치
- 조건: 3.18.1 docker 리포가 커넥터 포트로 열려 있어야 하고, OCI 형식 이미지는 복사되지 않는다(4.4)

### 4.3 절차

1. 3.18.1에서 자산 목록 조회 → 내려받기 → 새 Nexus의 components API로 업로드. ✅ maven release·raw·npm은 components API로 올라간다. 체크섬·`maven-metadata.xml`은 올리지 않는다(새 Nexus가 생성). 이미 있는 경로는 HEAD로 확인해 건너뛴다(ALLOW_ONCE 리포는 같은 버전 재업로드가 400)
2. ✅ maven snapshot 리포는 components API가 400(`Upload to snapshot repositories not supported, use the maven client.`)이다. 경로로 PUT한 뒤 `Repair - Rebuild Maven repository metadata` 태스크를 돌려야 `-SNAPSHOT`이 해석된다
   ```
   curl -u "$TGT_AUTH" --upload-file <파일> https://<aws-nexus>/repository/<snapshot 리포>/<소스와 같은 경로>
   ```
3. docker 이미지는 레지스트리 간 복사. ✅ 대상에 네임스페이스까지 적는다. `<aws-nexus>:<docker-port>/`만 주면 `lib/app`이 `app`으로 들어간다
   ```
   # 자격증명은 환경변수나 인증 파일로 주입한다. HTTP 커넥터면 --src-tls-verify=false
   for img in $(curl -s -u "$SRC_AUTH" http://<onprem-nexus>:<docker-port>/v2/_catalog | jq -r '.repositories[]'); do
     ns=$(dirname "$img"); [ "$ns" = . ] && ns=""
     skopeo sync --src docker --dest docker \
       <onprem-nexus>:<docker-port>/$img <aws-nexus>:<docker-port>/$ns
   done
   ```
4. 리포지토리별 컴포넌트 수를 양쪽에서 비교 ✅
5. 컷오버 전까지 같은 스크립트를 다시 돌려 차분만 반영 ✅ (신규분만 올라감)

### 4.4 제약

- ✅ components 업로드 API 지원 포맷: Maven, APT, Composer, Helm, npm, NuGet, PyPI, R, Raw, RubyGems. Docker는 없음 → skopeo
- ✅ `skopeo sync`는 태그를 지정하지 않으면 모든 태그를 복사한다. skopeo 1.13은 3.18.1을 소스로 동작하고 다이제스트가 일치한다
- ✅ 3.18.1은 OCI 형식 매니페스트를 docker v2 Content-Type으로 내보내 skopeo가 `unsupported docker v2s2 media type` 오류를 낸다. docker v2 형식 이미지는 정상. 이미지마다 소스에서 `skopeo inspect`로 먼저 확인한다
- ⚠️ OCI 형식 이미지가 있으면 별도 방안 필요 (온프레미스를 그대로 두는 조건에서 공식 방법 없음)
- 복사 요청도 CE 하루 요청 수에 들어간다 → 하루 100,000건을 넘지 않게 나눠 돌린다

## 5. 검증

| 항목 | 방법 |
|---|---|
| 기동 | 로그에서 `Started Sonatype Nexus` 확인 ✅ (실제 문구 `Started Sonatype Nexus COMMUNITY 3.98.1-01`) |
| Blob | `Repair - Data Repair Plan`을 기간 지정으로 돌려 계획 항목 0건 확인 ✅ |
| 수량 | 리포별 컴포넌트 수를 양쪽 `/v1/components`를 끝까지 넘겨 비교 ✅ |
| 업로드 | 빌드 도구 publish → HTTP 200/201 ✅ (`mvn deploy`, curl PUT 201) |
| 다운로드 | hosted 리포와 group 리포 양쪽으로 빌드 실행 ✅ (`mvn dependency:get`, `npm install`, `skopeo copy`) |
| 권한 | 대표 계정별 읽기·쓰기 권한 ✅ (역할별 201/403), LDAP 로그인 ⚠️ |
| Jenkins | 테스트 잡에서 빌드 → 신규 Nexus 업로드 → 서비스 서버 다운로드 |

## 6. 컷오버 (작업일)

월·수·금 점심 배포 시간대는 피한다.

| 시점 | 작업 |
|---|---|
| T-7일 | 리허설 완료 (전체 복사 1회, 소요 시간 측정) |
| T-1일 | 차분 복사 재실행, 수량 비교 |
| T-0 시작 | Jenkins 배포·업로드 잡 일시 중지, 3.18.1 쓰기 중지 공지 |
| T+10분 | 마지막 차분 복사 |
| T+20분 | 수량·샘플 검증 |
| T+30분 | DNS(또는 Jenkins `settings.xml`·Gradle·npm 설정) 신규 Nexus로 전환 |
| T+40분 | 테스트 잡 성공 확인 → Jenkins 잡 재개 |
| T+1~2주 | 3.18.1 읽기 전용 유지 후 폐기 |

## 7. 롤백

- 3.18.1은 바뀌지 않으므로 DNS·Jenkins URL만 원복한다 ✅ (시험에서 새 Nexus 쪽 작업이 3.18.1에 보낸 요청은 GET·HEAD뿐, 3.18.1 재기동 후 리포별 수량 동일)
- 전환 후 새 Nexus에만 올라간 산출물은 3.18.1에 없다 → 롤백 판단 시한(D+2)을 두고, 그 사이 산출물은 다시 올리거나 다시 빌드한다
- 롤백 판단 기준 사전 합의: 예) 업로드·다운로드 실패율, 빌드 실패 건수, 전환 후 경과 시간

## 검증 결과 (2026-11-16, 로컬 Docker)

source: `sonatype/nexus3:3.18.1`(OrientDB, Java 8, 익명 접근 끔), maven hosted(릴리스·스냅샷)·proxy·group, raw·npm·docker hosted, 로컬 사용자 2명·역할 1개, 컴포넌트 약 20개. target: `sonatype/nexus3:3.98.1` CE 신규 설치. 도구는 skopeo 1.13·Maven 3.8·npm 9. PostgreSQL·S3·HTTPS·LDAP·pypi·Jenkins 연동, bundle 설치는 시험하지 않음.

| 항목 | 결과 |
|---|---|
| 1.1 컴포넌트 수 | components API 10개 단위 페이지로 집계 |
| 1.2 CE 라이선스 동의 | 동의 전 GET·PUT 403, API로 동의 후 정상 |
| 3장 설정 재생성 | REST 재생성 통과, 비밀번호는 재설정 필요 |
| 4장 swagger·검색 API | 엔드포인트 목록 확인, 역할 API 없음, `continuationToken` 반복 동작 |
| 4장 components API 업로드 | maven release·raw·npm 통과. **snapshot 리포 400** → PUT + 메타데이터 재빌드 태스크로 수정 |
| 4장 `skopeo sync` | **네임스페이스 누락** (`lib/busybox` → `busybox`) → 대상에 네임스페이스를 붙이는 반복문으로 수정. 다이제스트 일치 |
| 4장 docker OCI 매니페스트 | 3.18.1이 Content-Type을 잘못 붙여 skopeo 실패. v2 형식은 정상 |
| 4장 재실행 차분·수량 비교 | 신규분만 업로드, 리포별 수량 일치. 업로드 일시·업로더는 새 값 |
| 5장 기동 로그 | `Started Sonatype Nexus Repository` 문구 없음 → `Started Sonatype Nexus`로 수정 |
| 5장 Blob·업로드·다운로드·권한 | Data Repair Plan 0건, mvn·npm·skopeo 통과, 역할별 201/403 |
| 7장 롤백 | 3.18.1에 GET·HEAD만 발생, 재기동 후 수량 동일 |

## 8. 작업 전 확인 필요

- [ ] 1.1 표 항목 (에디션, Blob 용량, 리포 목록, 컴포넌트 수)
- [ ] 컴포넌트 수가 CE 한도 40,000개 이내인지
- [ ] 3.18.1 docker 이미지의 매니페스트 형식 (OCI면 4.4 제약)
- [ ] docker hosted 리포의 커넥터 포트가 열려 있는지
- [ ] 온프레미스 ↔ AWS 네트워크 경로와 대역폭 (복사 시간 산정)
- [ ] **컴포넌트 수 확정 → DB 결정 (1.3)**
- [ ] EC2 사양
- [ ] 백업 주기·보관 기간 합의, 다른 AZ 복구 리허설 (2.2 백업)
- [ ] 3.18.1의 `/service/rest/swagger.json`에서 쓸 수 있는 REST 엔드포인트 목록

## 참고 (공식 문서)

- [System Requirements](https://help.sonatype.com/en/sonatype-nexus-repository-system-requirements.html) (DB 선택지, 메모리, 파일 핸들)
- [XS AWS 레퍼런스 아키텍처](https://help.sonatype.com/en/nexus-repository-xs-aws-reference-architecture.html) · [S AWS 레퍼런스 아키텍처](https://help.sonatype.com/en/nexus-repository-s-aws-reference-architecture.html)
- [Prepare a Backup](https://help.sonatype.com/en/prepare-a-backup.html) · [RDS 자동 백업](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.html)
- [Run as a Service](https://help.sonatype.com/en/run-as-a-service.html) · [Configuring the Runtime Environment](https://help.sonatype.com/en/configuring-the-runtime-environment.html)
- [CE Onboarding](https://help.sonatype.com/en/ce-onboarding.html) (사용량 한도)
- [Search API](https://help.sonatype.com/en/search-api.html) · [Pagination](https://help.sonatype.com/en/pagination.html) · [Components API](https://help.sonatype.com/en/components-api.html)
- [Docker Registry](https://help.sonatype.com/en/docker-registry.html)
- [Script API](https://help.sonatype.com/en/script-api.html) (Groovy 비활성화·지원 종료)
- [Java Compatibility Matrix](https://help.sonatype.com/en/java-compatibility-matrix.html)
