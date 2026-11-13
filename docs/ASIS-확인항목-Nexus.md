# AS-IS Nexus 확인 항목과 방안

> 대상: 온프레미스 Nexus Repository 3.18.1 (OrientDB, Java 8 추정)
> 원칙: 조회만 한다. 태스크 실행·스크립트 등록·재기동은 하지 않는다.
> 표기: 📄 공식 문서 확인(작업가이드 기준) / ⚠️ 미확인(3.18.1 실물로 검증한 적 없음)

경로별 절차는 [Nexus-마이그레이션-작업가이드.md](Nexus-마이그레이션-작업가이드.md) 에 있다. 이 문서는 그 경로를 고르는 데 필요한 값만 모은다.

---

## 1. 확인 항목

### 1.1 서버·버전

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| 버전 | 화면 좌측 상단, 또는 `curl -s http://<nexus>:8081/service/rest/v1/status -o /dev/null -w '%{http_code}\n'` 와 응답 헤더 `Server` ⚠️ | 3.70.5 미만이면 Instance Migrator 의 소스로 바로 쓸 수 없음 📄 → 경로 D 또는 온프레미스 업그레이드 |
| 에디션 | 화면 상단 로고 옆 `OSS` / `PRO`, Administration > System > Licensing 메뉴 유무 | Pro 면 복제 기능·PostgreSQL 선택지가 늘어남 |
| 설치·데이터 경로 | `ps -ef \| grep -i nexus` 의 `-Dkaraf.data`, `bin/nexus.vmoptions` | 아래 명령의 `$DATA` 로 사용 |
| Java | 같은 `ps` 출력의 java 경로, `<java> -version` | 복제본 업그레이드(D-3) 때 3.70.5 까지는 Java 8·11 📄 |
| DB 종류 | `ls $DATA/db` → `component` `config` `security` 폴더면 OrientDB 📄 | H2(`nexus.mv.db`)·PostgreSQL 이면 경로 B |
| 실행 계정·기동 방식 | `ps` 의 사용자, `systemctl status nexus` | D-3 에서 정지·복사 절차 작성에 필요 |
| 포트·컨텍스트 | `$DATA/etc/nexus.properties`, `ss -lntp \| grep java` | docker 커넥터 포트가 여기에 함께 보임 |
| 앞단 프록시 | Apache·Nginx 설정, 접속 URL | 새 주소 설계와 인증서 준비 |

### 1.2 용량·규모

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| Blob Store | Administration > Repository > Blob Stores (종류·경로·건수·크기) | File → S3 전환 여부, 전송 시간 산정 |
| 디스크 | `du -sh $DATA/blobs/* $DATA/db`, `df -h` | D-3 복사 시간과 EC2 볼륨 크기 |
| 리포지토리 목록 | `curl -s -u "$NX_USER:$NX_PASS" http://<nexus>:8081/service/rest/v1/repositories` ⚠️ | 포맷·유형(hosted/proxy/group)별 개수 정리. hosted 만 옮길 대상 |
| 컴포넌트 수 | 리포지토리별로 `…/service/rest/v1/components?repository=<이름>` 을 `continuationToken` 이 없어질 때까지 넘기며 센다 ⚠️ | 합계가 40,000 을 넘으면 새 Community Edition 한도 초과 📄 → 사전 정리 또는 Pro 검토 |
| 미지원 포맷 | 위 목록의 `format` | Bower·커뮤니티 포맷은 새 DB 에서 지원하지 않음 📄 → 대체 방법 필요 |
| 정리 정책·태스크 | Administration > Repository > Cleanup Policies, System > Tasks | 정리 정책이 없으면 이관 전에 오래된 스냅샷부터 줄일지 결정 |

3.18.1 에는 사용량 화면이 없어 컴포넌트 수를 직접 세어야 한다(3.66.0 이상에만 있음 📄).
자격증명은 `NX_USER`·`NX_PASS` 환경변수로 넣고 명령 이력에 남기지 않는다.

### 1.3 인증·권한

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| LDAP | Administration > Security > LDAP | 연결 설정은 어떤 경로로도 자동으로 안 넘어감 📄 → 새 인스턴스에 다시 입력 |
| Realm | Administration > Security > Realms | docker·npm 토큰 Realm 을 쓰면 새 인스턴스에서도 켜야 함 |
| 로컬 사용자·역할 | Security > Users, Roles | 수가 적으면 손으로, 많으면 REST 로 재생성. 비밀번호는 재설정 ⚠️ |
| 익명 접근 | Security > Anonymous | 빌드가 익명으로 받는지 여부 → 새 인스턴스 설정과 CE 요청 한도에 영향 |
| 인증서 | Administration > Security > SSL Certificates | 3.87.0 이상은 기존 truststore 를 재사용하지 않음 📄 → 다시 등록 |

### 1.4 사용처

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| Jenkins·빌드 | Jenkins 의 `settings.xml`, `build.gradle`, `.npmrc` 에서 Nexus 주소 검색 ([Jenkins 문서](ASIS-확인항목-Jenkins.md) 1.4) | 컷오버 때 바꿀 URL 목록 |
| 개발자 PC | 사내 표준 `settings.xml` 배포 방식 | 공지 대상과 시점 결정 |
| 요청량 | `$DATA/log/request.log` 하루치 줄 수 `wc -l` | 100,000 건을 넘으면 CE 한도 초과 📄 |
| docker 커넥터 | 리포지토리 설정의 HTTP/HTTPS 포트, `ss -lntp` | 닫혀 있으면 D-2 의 이미지 복사에 온프레미스 설정 변경이 필요 |
| REST 엔드포인트 | `curl -s http://<nexus>:8081/service/rest/swagger.json` | D-2 스크립트가 쓸 수 있는 API 확정 ⚠️ |

### 1.5 네트워크

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| AWS → 온프레미스 Nexus | 새 EC2 에서 `curl -sI http://<nexus>:8081/` | 열려야 D-1(proxy)·D-2(API 복사) 가능 |
| 대역폭 | 큰 파일 1개 내려받기 속도 | Blob 용량 ÷ 속도로 이관 시간 산정 |

---

## 2. 결과 기록

| 항목 | 값 |
|---|---|
| 버전 / 에디션 | |
| DB 종류 / Java | |
| 데이터 경로 / Blob 용량 | |
| 리포지토리 수 (hosted / proxy / group) | |
| 포맷 목록 | |
| 총 컴포넌트 수 | |
| 하루 요청 수 | |
| LDAP / Realm / 로컬 사용자 수 | |
| docker 커넥터 포트 | |
| 사용처(Jenkins·PC) URL 형태 | |
| 온프레미스 폐기 여부·시점 | |

---

## 3. 결과에 따른 경로

| 확인 결과 | 방안 |
|---|---|
| 온프레미스를 3.70.5 로 올릴 수 있음 | 경로 A: Instance Migrator |
| 올릴 수 없고, 당분간 병행 운영 | 경로 D-1: 새 Nexus 가 3.18.1 을 proxy 로 사용 |
| 올릴 수 없고, 온프레미스 폐기 확정 | 경로 D-2: API 로 hosted 복사 (docker 는 skopeo) |
| 사용자·권한·리포 정의까지 그대로, 한 번 정지 가능 | 경로 D-3: 복제본을 AWS 에서 업그레이드 |
| 컴포넌트 40,000 개 또는 하루 100,000 요청 초과 | 이관 전 정리, 또는 Pro 라이선스 검토 |
| Bower·커뮤니티 포맷 사용 | 해당 리포지토리만 별도 보관 방법 결정 |

권장은 D-1 로 먼저 붙여 두고 폐기 시점에 D-2 로 hosted 를 채우는 순서다.
가장 강한 반론: D-1 은 요청된 것만 넘어와서, 폐기 전에 D-2 를 하지 않으면 오래된 버전(롤백용 산출물)이 사라진다.

---

## 4. 미확인·주의

- ⚠️ 3.18.1 에서 `/service/rest/v1/status`, `/repositories`, `/components` 가 위와 같이 응답하는지는 `swagger.json` 으로 먼저 확인
- ⚠️ 최신 Nexus 가 3.18.1 을 proxy 할 때의 포맷별 호환성 → 포맷마다 1건씩 받아 보기
- ⚠️ `Admin - Export databases for backup` 태스크는 인스턴스 간 복사용이 아니며 실행 중 읽기 전용이 됨 📄 → 이번 확인에서는 실행하지 않음
- ⚠️ Groovy 스크립트로 설정을 뽑는 방법은 스크립트 등록이 온프레미스 DB 에 쓰기 1건을 만듦 → 승인 후에만

## 참고 (공식 문서)

- [Upgrading Nexus Repository](https://help.sonatype.com/en/upgrading-nexus-repository.html)
- [Migrating to a New Database](https://help.sonatype.com/en/migrating-to-a-new-database.html)
- [Components API](https://help.sonatype.com/en/components-api.html)
