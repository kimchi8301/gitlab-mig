# Nexus 담당 브리프

먼저 `C:\00.project\KTG\migration-scripts\BRIEF-common.md`를 읽고 따른다. 작업 폴더: `C:\00.project\KTG\migration-scripts\nexus\` (이 밖은 수정 금지).

## 근거 문서 (반드시 읽기)
- `C:\00.project\KTG\Nexus-마이그레이션-작업가이드.md` (html과 내용 같음). 특히 0장 결정 사항, 1.3 DB, 2장 설치, 3장 설정 재생성, 4장 콘텐츠 복사, 5~7장.

## 결정 사항 (가이드 0장)
- 온프레미스 3.18.1(OrientDB, CE, Blob File 약 200GB)은 그대로 둔다. 읽기만.
- AWS: **최신 Nexus(3.98.1)를 bundle(tar.gz)로 새로 설치**, systemd, 컨테이너 미사용, 번들 Java 21 사용.
- DB: **미결정**(H2 또는 RDS PostgreSQL). 스크립트는 `DB_MODE=h2|postgres`로 둘 다 지원. postgres는 외부 엔드포인트(RDS)에 연결하는 `nexus-store.properties` 작성까지. 로컬 검증은 h2로 하고, 가능하면 postgres도 별도 컨테이너(postgres:16 이미지 있음)로 한 번 확인.
- 이관: 3.18.1 REST API로 hosted 콘텐츠를 내려받아 새 Nexus components API로 업로드, maven snapshot은 경로 PUT + 메타데이터 재빌드 태스크, docker는 `skopeo sync`(네임스페이스 유지). 재실행 시 차분만. 리포별 수량 비교.
- 설정: 리포·역할·사용자는 새 Nexus REST API로 재생성(3.18.1 Groovy 사용 금지). 로컬 사용자 비밀번호는 새로 지정.

## 로컬 검증 환경
- 소스: `sonatype/nexus3:3.18.1` 이미지(이미 있음)로 컨테이너 `mig-nexus-src`, 호스트 포트 **18081**(UI), docker 커넥터는 **18083**. 시험 데이터를 넣는다: maven release·snapshot hosted, npm·raw hosted, docker hosted(v2 형식 이미지 1~2개, 네임스페이스 포함 예: `lib/busybox`), proxy·group 1개씩, 로컬 사용자 2명·역할 1개.
- 대상: Rocky 9.5 기반 컨테이너 `mig-nexus-tgt`, 호스트 포트 **18082**(UI), docker 커넥터 **18084**. 여기서 server/ 스크립트를 그대로 실행.
- 네트워크: `mig-nexus-net`.
- 스크립트 단계 예시(조정 가능): 00-preflight(소스 접근·컴포넌트 수 집계·CE 한도 경고) → 01-install(bundle, nexus 사용자, data dir, systemd, LimitNOFILE) → 02-db(h2/postgres) → 03-start-init(기동, EULA 동의, admin 비밀번호 변경) → 04-config(blob store, 리포·역할·사용자 재생성) → 05-copy(콘텐츠·docker 복사, 재실행=차분) → 06-verify(수량 비교·업로드/다운로드 시험) → 07-cutover(최종 차분 + 안내).
- 승인 지점 권장: 첫 기동 전(설치 설정 확인), 05 대량 복사 시작 전, 07 컷오버 전.
