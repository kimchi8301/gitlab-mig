# 통합 테스트 결과 (GitLab · Jenkins · Nexus, 2026-11-17)

## 요약
- 1단계 정리 완료, 2단계 재실행 Nexus 17/17 OK·Jenkins 28/28 PASS, 3단계(변경 기준) 17 PASS / 0 FAIL
- 3단계는 BRIEF "3단계 변경" 기준으로 실행함: GitLab은 소스 저장소만, JDK 8 빌드, Nexus 의존성으로 컴파일, Nexus 배포 + `mig-integ-app` 실행 확인. 웹훅·이관 job 확인은 생략함
- `run-integration.sh`를 연속 2회 실행해 둘 다 전부 통과함(빌드 #2·#3) → 재실행해도 안전함
- 결함 1건(D1)을 찾음: 대상 Jenkins 컨트롤러에 git이 없어 "Pipeline script from SCM" job이 실패함 → 마스터가 01-install에 git-core를 추가함. 재검증에서 scm-probe SUCCESS 확인함

## 1단계: 정리
| 항목 | 결과 |
|---|---|
| 컨테이너 삭제 | `mig-jenkins-tgt`, `mig-jenkins-src`, `mig-nexus-tgt`, `mig-nexus-tgt-pg`, `mig-nexus-pg`, `mig-nexus-tools`, `mig-nexus-src` |
| 네트워크 삭제 | `mig-jenkins-net`, `mig-nexus-net` |
| 산출물 비움 | nexus `local-test/last-*.log`·`results*.tsv`·`run-*.out`·`src-methods.txt`, jenkins `local-test/work/run-all-*.log`·`run-all.out` |
| 남긴 것 | 스크립트·README·RESULT, 입력 파일(jenkins `work/`의 WAR·구버전 플러그인·SSH 키·`test-secrets.env`, nexus `cache/`·`.secrets.env`), 이미지 → 소스 이미지를 다시 만들 때 필요함 |
| 백그라운드 프로세스 | 이전 Nexus run-all 출력을 보던 `tail -f` 1개를 종료함. run-all·run-stage 프로세스는 남아 있지 않았음 |
| 건드리지 않은 것 | gitlab-source, gitlab-target, heimdall-*, test-gitlab-* |

## 2단계: 이관 재실행 (처음부터, 병렬)
| 대상 | 결과 | 근거 |
|---|---|---|
| Nexus 3.18.1 → 3.98.1 (h2) | **17/17 OK** | `../nexus/local-test/results.tsv`, `logs/stage2-nexus.out`. 경고는 기존과 같음(OCI 1태그 미이관, nuget 미지원) |
| Jenkins 2.346.3 → 2.580.2 | **28 PASS / 0 FAIL** | `../jenkins/local-test/work/run-all-20261117-213353.log`, `logs/stage2-jenkins.out` |

- Jenkins는 README의 수동 준비(네트워크·소스 기동·`seed-builds.sh`)를 `stage2-jenkins.sh`로 묶어 run-all 전에 실행함
- 승인 기록(AUTO_APPROVED·APPROVED·REJECTED)은 `logs/approvals-all.txt`에 모아 둠
  - Nexus: 03 첫 기동, 05 복사(05 단독 2회 + 07 안에서 1회), 07 컷오버
  - Jenkins: 02 거부(n) → 중단, 02 승인(y), 04 첫 기동, 06 컷오버
  - 통합: gitlab-target 변경 전 1곳

## 3단계: 통합 시나리오 (최종 실행 `logs/run-integration-20261117-222131.log`)
구성: `mig-integ-net`에 gitlab-target·mig-jenkins-tgt·mig-nexus-tgt·mig-integ-agent·mig-integ-app을 연결함(기존 연결은 유지). 끝나면 gitlab-target만 분리함.

| # | 시나리오 | 결과 | 근거 |
|---|---|---|---|
| 0 | 빌드 에이전트 SSH 연결 | PASS | 노드 `mig-integ-agent`(라벨 `build mig-integ`, Exclusive). 에이전트 JVM java.version=21.0.13, Remoting 3386, 컨트롤러 실행기 0. JavaPath=`/usr/lib/jvm/jre-21/bin/java`, 호스트 키는 직접 등록함(Manually provided) |
| 1 | GitLab 소스 checkout | PASS | `mig-integ/sample-app`(project id 55), sample-app #3이 `296f455` checkout. 자격증명은 deploy token(read_repository) |
| 2 | JDK 8 빌드 | PASS | `tools { jdk 'jdk8' }` → 빌드 로그 `java.version = 1.8.0_504`, jar 매니페스트 `Build-Jdk-Spec: 1.8`, `major version: 52` |
| 3 | Nexus 라이브러리로 컴파일 | PASS | settings.xml mirror=maven-public. `commons-lang3:3.14.0`(maven-central proxy 경유)과 **이관된** `com.example:demo-lib:1.1.0`이 compile 의존성으로 쓰임. request.log에 `mig-integ-deployer`의 GET 기록, maven-central 캐시 asset 0→4(첫 실행) |
| 3a | 이관된 컴포넌트 일치 | PASS | `maven-releases/com/example/demo-lib/1.1.0/demo-lib-1.1.0.jar` sha1 `8055854e…ddfe5`(소스와 대상 같음) |
| 4 | mvn deploy → 재다운로드 sha1 | PASS | `maven-releases/com/example/integ/sample-app/1.0.3/sample-app-1.0.3.jar` sha1 `56965f68bcaaad75268dd1bb58f714994c3f625e`. 로컬·재다운로드·Nexus .sha1 셋이 같음(이전 실행 1.0.2 = `62b983c9…3134`) |
| 5 | 배포 전용 계정(관리자 아님) | PASS | 역할 `mig-integ-deployer`: maven-releases/snapshots read·browse·add·edit + maven-public read·browse. 사용자 API 403, raw-hosted PUT 403, maven-public GET 200. 업로드 PUT은 jar·sha1·md5 3건 |
| 6 | 배포 job → 서비스 서버 실행 | PASS | `sample-app-deploy` #2(빌드 #3이 VERSION=1.0.3으로 호출). 서버 sha1이 같음. 응답 `sample-app 1.0.3 \| java=1.8.0_512 \| lib=demo-lib 1.1.0 \| upper=OK` |
| - | GitLab 작업 토큰 | PASS | root PAT(api, 만료 1일)는 push 뒤 바로 폐기함. 남은 활성 `mig-integ-work` PAT 0개 |
| - | 웹훅·이관 job 확인 | 생략 | 3단계 변경 지시에 따름 |

- 빌드 콘솔: `logs/jenkins-sample-app-3.txt`, `logs/jenkins-sample-app-deploy-2.txt`. Nexus 요청 발췌: `logs/nexus-request-sample.txt`
- demo-lib 1.1.0은 시험 데이터라 클래스가 없고 `info.txt`만 들어 있음 → compile 클래스패스에 넣고, 실행할 때 리소스로 읽어 응답에 표시함(`lib=demo-lib 1.1.0`). 클래스를 import해 확인한 것은 commons-lang3뿐임

## 발견한 결함
| ID | 내용 | 영향 | 재현 |
|---|---|---|---|
| D1 | `jenkins/server/01-install.sh`가 컨트롤러에 git을 설치하지 않음 → "Pipeline script from SCM"(lightweight 포함) job이 `Cannot run program "git" … error: 2`로 실패함 | 운영 job 대부분이 Jenkinsfile을 SCM에서 가져온다면 컷오버 직후 일제히 실패함. 05-verify 시험 job은 inline Pipeline이라 이 문제를 잡지 못함 | `bash run-integration.sh` → `mig-integ/scm-probe` 결과 FAILURE(`logs/jenkins-scm-probe-3.txt`). 확인: `docker exec mig-jenkins-tgt rpm -q git-core` → not installed. **수정·재검증 결과**: 마스터가 `01-install.sh` 패키지 목록에 `git-core`를 추가하고 mig-jenkins-tgt에 설치함(git-core-2.52.0-1.el9). `run-integration.sh` 재실행(`logs/run-integration-20261117-222714.log`) → `scm-probe` #4 **SUCCESS**("Obtained Jenkinsfile.probe from git …", `logs/jenkins-scm-probe-4.txt`). 같은 실행에서 17 PASS / 0 FAIL, sample-app #4 → 1.0.4 sha1 `cec379af…3f6f`, deploy #3 응답 정상. **해결됨** |
| O1 (관찰) | Nexus 3.98은 인증 실패가 반복되면 429를 돌려줌(로컬에서 잘못된 요청 몇 번 만에 발생) | Jenkins 자격증명이 틀리면 같은 계정의 다른 빌드까지 429로 막힐 수 있음 | 존재하지 않는 계정으로 연속 요청 → 401 다음 429 |
| O2 (관찰) | 대상 Jenkins에서 이관된 job 2건의 assignedNode가 `svc-server-01` → `build`로 바뀜(node-label-map) | `build` 라벨 에이전트를 붙이면 이관된 job(예: freestyle-svc-deploy)이 이 에이전트에서 실행될 수 있음 | 2단계 04 로그 "assignedNode svc-server-01 → build (2건)" |

- D1 대안(마스터 판단 필요): 01-install의 패키지에 `git-core` 추가, 또는 JGit 도구 등록. 이번 시험은 저장소 Jenkinsfile 내용을 inline 정의로 넣고 checkout은 에이전트의 `git` 단계로 해서 우회함(`groovy/30-jobs.groovy`)

## 하네스 작성 중 고친 문제 (run-integration.sh 자체)
- Windows curl.exe가 `MSYS_NO_PATHCONV=1`에서 `/dev/null`·`/c/...` 경로를 열지 못함 → `NUL`·`cygpath -m`으로 바꿈
- `-K -`(인증)과 `-d @-`(본문)가 표준입력을 함께 써서 사용자 생성이 400이 됨 → 본문은 600 임시 파일로 보내고 바로 지움
- 호스트 Windows git의 credential manager가 HTTP 원격을 거부함 → push를 에이전트 컨테이너 안 git으로 옮김
- Jenkinsfile 안 `\.`이 Groovy 문자열 escape 오류를 냄 → `[.]`로 바꾸고 원격 명령은 표준입력 스크립트로 보냄
- 중간 실패가 결과 표에 남지 않았음 → ERR·EXIT trap으로 `FAIL 중단(...)`을 기록하게 함

## 접속 주소·계정 위치 (비밀값은 적지 않음)
| 대상 | 주소 | 계정·비밀값 위치 |
|---|---|---|
| 대상 Jenkins | http://localhost:18090 (job `mig-integ/*`) | admin API 토큰 = `docker exec mig-jenkins-src cat /tmp/seed-admin-token`, 사용자 비밀번호 `../jenkins/local-test/work/test-secrets.env` |
| 대상 Nexus | http://localhost:18082 | admin `../nexus/local-test/.secrets.env`(TGT_ADMIN_PASS), `mig-integ-deployer`·`mig-integ-reader` `work/.integ-secrets.env` |
| GitLab 대상 | http://localhost:8082/mig-integ/sample-app | root `C:\00.project\KTG\gitlab-dx\.env`(GL_ROOT_PASSWORD). Jenkins용 deploy token `mig-integ-jenkins`(read_repository, 2026-11-20 만료)은 Jenkins 자격증명 `mig-integ-gitlab`에만 있음 |
| 서비스 서버 | `mig-integ-app:8080`(포트 미공개) | `docker exec mig-integ-app curl -s localhost:8080/` |
| SSH 키 | `work/agent_ed25519`(Jenkins→에이전트), `work/app_ed25519`(에이전트→deploy) | 로컬 시험 전용 |

- gitlab-target이 `mig-integ-net`에서 분리돼 있어 Jenkins에서 sample-app을 다시 빌드하려면 `bash run-integration.sh`로 다시 연결해야 함(스크립트가 연결 → 실행 → 분리까지 함)
- 로그·비밀값 노출 점검: deployer·reader·Nexus admin 비밀번호와 Jenkins 토큰 문자열로 `logs/`를 검색한 결과 0건

## 산출물
| 경로 | 내용 |
|---|---|
| `run-integration.sh` | 3단계 전체(컨테이너·네트워크·Nexus 역할/사용자·GitLab 저장소·Jenkins 설정·빌드·판정·정리). 재실행 안전 |
| `stage2-jenkins.sh` | 2단계 Jenkins 준비(소스 기동·시드) + run-all |
| `sample-app/` | pom.xml(Java 8, Nexus distributionManagement), `App.java`, `Jenkinsfile`, `Jenkinsfile.deploy`, `Jenkinsfile.probe`, `settings.xml`(비밀값 없음) |
| `agent-image/`, `app-image/` | Rocky 9.5 에이전트(Java 21 + JDK 8 devel + Maven 3.6.3 + Git), 서비스 서버(Java 8 JRE) |
| `groovy/` | Jenkins 자격증명·JDK 도구·노드·job 설정(자리표시자 치환본은 임시 파일로만 전송) |
| `logs/` | 실행 로그, 결과 표 `results-integration.tsv`, 빌드 콘솔, 승인 기록, 실패한 시도 1건(`attempts/`) |

## 남은 위험
- 에이전트 이미지는 Rocky 저장소 최신 패키지를 받음(JDK 8 1.8.0_504, 서버 JRE 1.8.0_512로 서로 다름). 운영 AMI에서는 버전을 고정해야 함
- Rocky 9 `maven`이 Java 17을 함께 깔고 기본 java를 17로 잡음(가이드 4.3과 같음) → JavaPath·`tools jdk`를 지정하지 않으면 빌드 JDK가 바뀜
- Maven 3.6.3(Rocky 기본)이라 HTTP 미러를 막지 않음. 3.8.1 이상으로 올리면 `http://` Nexus 미러가 차단됨 → 운영은 HTTPS 전제
- 서비스 서버 배포는 ssh + nohup 방식의 시험용임. 운영 배포 구조(블루그린·SSM)는 검증 범위 밖
- 자격증명은 Jenkins 전역(System) 저장소에 둠. 운영에서는 폴더 범위로 제한할 것
