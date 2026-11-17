# Nexus 담당 결과 (2026-11-17)

## 요약

- 3.18.1 → 3.98.1(bundle, 번들 Java 21, systemd) 설치·이관 스크립트 `server/00~07` 작성, 로컬 Docker에서 h2·postgres 두 모드 모두 끝까지 통과함.
- 실패를 숨긴 항목 없음. 미검증·미지원은 아래 "남은 위험"에 정리함.
- 컨테이너는 남겨 둠: `mig-nexus-src`(18081/18083), `mig-nexus-tgt`(18082/18084, h2), `mig-nexus-tgt-pg` + `mig-nexus-pg`(포트 미공개), `mig-nexus-tools`. 네트워크 `mig-nexus-net`. 비밀번호는 `local-test/.secrets.env`(로컬 전용 무작위값).

## 만든 것

| 경로 | 내용 |
|---|---|
| `server/env.sample`, `lib.sh` | 설정 예시(자리표시자만), 공통 함수(tee 로그·START/END·OK/FAIL·소요 시간, confirm(/dev/tty, AUTO_APPROVE), 단계 기록, REST·페이지 반복) |
| `server/00-preflight.sh` | 도구 설치, 소스 버전·권한, 리포/사용자/역할 수집, 컴포넌트 수·CE 한도 경고, docker 매니페스트 형식, 04용 설정 초안 |
| `server/01-install.sh` | bundle 다운로드·sha256 확인, nexus 사용자, data dir, vmoptions, systemd(LimitNOFILE=65536, UMask=0027) |
| `server/02-db.sh` | h2 / postgres(`nexus-store.properties`, `PG_MAX_POOL`) |
| `server/03-start-init.sh` | [승인] 첫 기동, 기동 로그 확인, EULA 동의, admin 비밀번호 변경 |
| `server/04-config.sh` | realm, 익명 접근, blob store, 리포·역할·사용자 REST 재생성, 기본 리포 정리 |
| `server/05-copy.sh` | [승인] components API·경로 PUT+메타데이터 재빌드·skopeo sync, 재실행=차분 |
| `server/06-verify.sh` | 수량, 경로+sha1 전수, docker 다이제스트, group, SNAPSHOT, 업로드/다운로드, 로그인 |
| `server/07-cutover.sh` | [승인] 최종 차분+검증 → 전환 안내 |
| `local-test/` | Rocky 9.5+systemd 대상 이미지, 시험 데이터 적재, `run-all.sh`(h2), `run-pg.sh`(postgres), 결과 `results.tsv`·`results-pg.tsv`·`run-all.out` |

## 로컬 검증 결과 (최종 실행 기준)

시험 데이터: maven release 4·snapshot 6(타임스탬프 여러 개), npm 3, raw 5(공백 포함 경로), docker v2 4태그(`lib/curl`, `lib/nginx`, `base-nginx`) + OCI 1태그, maven/npm/nuget proxy·group, 로컬 사용자 3명, 사용자 정의 역할 2개.

| 항목 | 결과 | 근거 |
|---|---|---|
| 대상 컨테이너 systemd PID 1 | 통과 | `--privileged --cgroupns=host`, `systemctl is-system-running` = running |
| 00 사전 점검·초안 생성 | 통과 | 리포 12개 상세·역할·사용자 초안, OCI 1태그·nuget 미지원 경고 |
| 01 설치 (sha256 일치) | 통과 | 공식 .sha256 = `a8b204c5…e768` |
| 02 DB h2 / postgres | 통과 | postgres:16에 테이블 214개, `maximumPoolSize=42` 반영 |
| 03 첫 기동·EULA·admin 변경 | 통과 | `Started Sonatype Nexus COMMUNITY 3.98.1-01` |
| 04 설정 재생성 | 통과 | 리포 생성 5·갱신 7, 역할 2, 사용자 3 |
| 05 전체 복사 | 통과 | maven release(classifier 포함)·snapshot·npm·raw·docker |
| 05 차분 재실행 | 통과 | 추가분만 복사(maven 3, snapshot 3, npm 1, raw 1, docker 1), 기존 docker 태그는 다이제스트 같아 건너뜀 |
| 05 소스 덮어쓰기 감지 | 통과 | 같은 버전 npm tgz 재업로드 → sha1 차이로 다시 올림 |
| 06 검증 | 통과 | 수량·sha1 전수 일치, docker 4태그 다이제스트 일치, 네임스페이스 유지(`lib/curl`) |
| 06 group·SNAPSHOT·업로드·로그인 | 통과 | maven-public·npm-group 경유 다운로드, 재빌드된 maven-metadata.xml, PUT 201/GET 200, 3명 200 |
| 00~04 재실행 | 통과 | 변경 없음/같은 값 갱신 |
| 07 컷오버(AUTO_APPROVE) | 통과 | 최종 차분·검증 OK, 승인 기록 `approvals.log` |
| systemd 재시작 | 통과 | User=nexus, open files 65536 |
| 소스 읽기 전용 | 통과 | 소스 request.log: GET 224, HEAD 14, `POST /service/extdirect` 6(조회 RPC)만 |
| OCI 형식 태그 | 미이관(예상) | 05가 건너뛰고 `docker-skipped-oci.tsv` 기록, 06 WARN |
| 로그·state 비밀값 노출 | 없음 | 비밀번호 문자열로 로그·state·작업 폴더 검색 결과 0건 |

검증 중 발견해 고친 결함: 3.98 asset 경로 앞 `/`, 빈 group 필드로 탭 구분 열이 밀림, npm 업로드 확장자 검사, 기동 때 Nexus가 H2용 `nexus-store.properties`를 직접 만듦, postgres 설정 파일 권한이 644로 바뀜, jq `//`가 false를 기본값으로 바꿈.

## 가이드와 다르게 한 점

| 내용 | 이유 |
|---|---|
| 리포 상세·역할을 3.18.1 UI 내부 조회 RPC(`/service/extdirect`, `coreui_*.read`)로 읽어 초안 생성 | 가이드는 "UI에서 기록"이라 손으로 옮겨야 함. UI가 쓰는 같은 조회라 소스에 쓰기 없음(request.log로 확인). 비공식 API지만 소스 버전이 고정이라 바뀔 일 없음 |
| 차분을 HEAD 대신 대상 asset 목록(경로+sha1) 비교로 판정 | 파일마다 HEAD를 보내면 CE 하루 요청 한도를 크게 씀. 덮어쓴 파일도 잡음 |
| docker를 이미지 단위 대신 태그 단위 `skopeo sync`(`--preserve-digests`) | OCI 태그 하나 때문에 이미지 전체가 실패하지 않게 함. 다이제스트가 같으면 건너뜀 |
| 기본 리포는 repos.json에 없고 비어 있을 때만 삭제 | 소스와 이름이 같은 기본 리포는 지우지 않고 소스 설정으로 갱신함 |
| systemd에 `PIDFile`, `UMask=0027`, `TimeoutStopSec=300` 추가 | `bin/nexus stop`은 SIGTERM만 보내고 바로 끝남, 설정 파일 권한 보호 |
| postgres에 `PG_MAX_POOL` 추가 | 기본 풀 102개가 postgres 기본 max_connections 100을 다 써서 psql 접속까지 거부됨(로컬 재현) |
| 소스 계정은 admin이 아닌 읽기 전용 역할 계정 | 읽기만 한다는 결정을 권한으로도 보장. 필요한 privilege 7개는 README에 정리 |

## 서버 적용 시 남은 위험

- 소스 3.18.1에 읽기 전용 역할·계정 생성은 운영팀이 UI로 1회 해야 함 → "설정 변경 없음" 결정과 충돌. 안 되면 기존 admin 계정을 써야 함.
- nuget·pypi 등 maven/npm/raw/docker 밖 hosted 포맷은 자동 복사하지 않음. 소스에 컴포넌트가 있으면 06이 FAIL로 막음.
- OCI 형식 docker 이미지는 공식 이관 방법 없음(가이드 4.4). 00 결과로 개수 먼저 확인.
- 로컬은 컴포넌트 약 20개 규모. 40,000개·200GB에서는 처리 시간·대역폭 미측정 → T-7 리허설에서 05 소요 시간 측정 필요. 복사는 순차 실행.
- 미검증: S3 blob store, HTTPS·리버스 프록시, LDAP, 실제 RDS(로컬은 postgres:16 컨테이너), 사용자 정의 privilege 재생성(04가 만들지 않음, 경고만).
- 사용자 초기 비밀번호가 전원 같음(`USER_INITIAL_PASSWORD`) → 전환 직후 개별 재설정 안내 필요.
- 3.98 상태 점검에 "Default Secret Encryption Key" 경고 → 운영 전 키 교체 권장(스크립트 범위 밖).
- maven release를 components API로 올릴 때 파일명이 `artifactId-version[-classifier].ext` 형식이 아니면 경로 PUT으로 대체하고 메타데이터 재빌드를 돌림(로컬에서는 해당 사례 없음).
- 대상 docker 커넥터 포트는 소스 값(8083)을 그대로 씀. 로컬은 호스트 18084 → 컨테이너 8083으로 매핑함.
