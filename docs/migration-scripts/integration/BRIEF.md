# 통합 테스트 브리프 (GitLab · Jenkins · Nexus)

공통 규칙은 `C:\00.project\KTG\migration-scripts\BRIEF-common.md`를 따른다. 작업 폴더: `C:\00.project\KTG\migration-scripts\integration\` (산출물은 여기에만). `nexus/`·`jenkins/`의 server·local-test 스크립트는 **읽고 실행만** 하고, 결함을 찾으면 고치지 말고 RESULT에 기록한다(마스터가 판단).

## 먼저 읽을 것
- `..\nexus\README.md`, `..\nexus\RESULT.md`, `..\jenkins\README.md`, `..\jenkins\RESULT.md` (로컬 하네스 사용법, 계정·비밀값 파일 위치)
- `C:\00.project\KTG\Jenkins-마이그레이션-작업가이드.html` 8장(빌드 에이전트)·9장(검증), `C:\00.project\KTG\Nexus-마이그레이션-작업가이드.md` 5장(검증)

## 1단계: 정리 (clean up)
- `mig-nexus-*`, `mig-jenkins-*` 컨테이너·네트워크를 모두 지운다. 다른 컨테이너(gitlab-source, gitlab-target, heimdall-* 등)는 건드리지 않는다.
- 하네스가 만든 작업 산출물(`local-test/work` 등 실행 결과물)만 비운다. 스크립트·README·RESULT는 지우지 않는다. 남은 백그라운드 프로세스(이전 run-all 등)가 없는지 확인한다.

## 2단계: 이관 재실행 (처음부터)
- Nexus: `nexus/local-test/run-all.sh`(h2 모드)로 소스 3.18.1 → 대상 3.98.1 이관을 처음부터 끝까지 다시 돌린다.
- Jenkins: `jenkins/local-test/run-all.sh`로 2.346.3 → 2.580.2 이관을 처음부터 끝까지 다시 돌린다.
- 둘은 서로 독립이므로 병렬로 돌려도 된다(포트·이름이 이미 분리됨). 각 결과(PASS/FAIL 수)를 기록한다.

## 3단계: 통합 시나리오 (대상끼리 연결)
대상 3종을 하나의 흐름으로 묶어 "이관 후 실제 CI가 도는지"를 확인한다.
- GitLab 대상: 기존 `gitlab-target` 컨테이너(19.5.4, 호스트 8082, root 비밀번호는 `C:\00.project\KTG\gitlab-dx\.env`의 `GL_ROOT_PASSWORD`)를 쓰되, **전용 그룹 `mig-integ` 안에서만** 작업한다. 다른 그룹·프로젝트·설정은 건드리지 않는다. 작업용 토큰은 만료일을 짧게 두고 끝나면 폐기한다.
- 네트워크: `mig-integ-net`을 만들고 `gitlab-target`, `mig-jenkins-tgt`, `mig-nexus-tgt`, 빌드 에이전트를 연결한다(`docker network connect`, 기존 연결은 유지). 끝나면 gitlab-target만 이 네트워크에서 분리한다.
- 빌드 에이전트: 대상 Jenkins는 컨트롤러 실행기 0이 원칙이므로 Rocky 9.5 기반 SSH 에이전트 컨테이너 `mig-integ-agent`(Java 21 + 빌드용 JDK 17 + Maven + Git)를 만들어 대상 Jenkins에 노드로 붙인다(가이드 8장 방식).
- 시나리오:
  1. GitLab `mig-integ/sample-app`: 작은 Maven 프로젝트 + Jenkinsfile. `distributionManagement`는 대상 Nexus의 maven-releases/maven-snapshots, 의존성은 대상 Nexus maven-public(group)으로 받도록 settings.xml을 Jenkins 자격증명/설정 파일로 제공.
  2. 대상 Jenkins에 Pipeline job: GitLab에서 checkout → `mvn deploy`(SNAPSHOT 1회, release 1회) → Nexus에서 방금 올린 산출물을 다시 내려받아 sha1 비교.
  3. GitLab → Jenkins 웹훅: push하면 빌드가 자동으로 시작되는지 확인(대상 Jenkins에 있는 GitLab 연동 플러그인 사용, 없으면 Generic webhook 또는 `build?token=` 방식으로 대체하고 그 사실을 기록).
  4. 이관된 데이터와의 연결: 대상 Nexus maven-public으로 **이관된(소스에서 복사된) 컴포넌트**를 의존성으로 하나 받아 빌드에 쓰기. 대상 Jenkins에서 **이관된 job 1개**가 새 GitLab·Nexus 주소로 동작하는지(필요하면 주소만 바꿔) 확인.
  5. Nexus 업로드 계정은 관리자 아님: Nexus 대상에 배포 전용 역할·사용자를 만들어 사용(쓰기 허용 리포만).
- 승인 대화(`confirm`)는 `AUTO_APPROVE=1`로 넘기되 로그에 남은 승인 기록을 결과에 첨부한다.

## 3단계 변경 (사용자 지시, 위 3단계 시나리오보다 우선)
전체 **대상(target) 기준**으로 간단한 빌드·배포만 확인한다.
- GitLab은 **소스 저장소로만** 사용: `mig-integ/sample-app` 저장소에서 checkout만 한다. 웹훅·GitLab 연동 트리거는 하지 않음(빌드는 Jenkins에서 수동 실행 또는 API 호출).
- 빌드는 **JDK 8**: 에이전트 실행 Java는 21, 빌드 도구 JDK는 Jenkins Tool `jdk8`(`tools { jdk 'jdk8' }`)로 지정. 빌드 로그에 `java.version=1.8` 확인. 소스는 Java 8 문법·`maven.compiler.source/target=1.8`.
- **라이브러리는 Nexus에서 받아 컴파일에 사용**: settings.xml의 mirror를 대상 Nexus maven-public(group)으로 지정. 외부 라이브러리 1개(예: commons-lang3, proxy 경유) + **이관된 컴포넌트 1개**(소스에서 복사된 maven-releases 아티팩트)를 의존성으로 넣어 실제로 컴파일에 쓰이게 한다. 빌드 후 Nexus에 해당 의존성이 받아진 기록(proxy 캐시·요청 로그) 확인.
- **간단 배포**: Jenkins가 빌드 결과 jar를 (1) 대상 Nexus maven-releases에 `mvn deploy`(배포 전용 계정)하고, (2) 서비스 서버 역할 컨테이너 `mig-integ-app`(Rocky 9.5 + Java 8 JRE)에 Nexus에서 내려받아 실행 → 응답(또는 실행 출력) 확인까지. 배포 단계는 별도 job(빌드 job이 호출, 파라미터=버전)으로 구성.
- 이관된 job 확인·웹훅 항목은 생략한다. 결과 표는 이 변경 기준으로 작성.

## 산출물
- `integration/run-integration.sh`(3단계를 다시 실행할 수 있는 스크립트), 사용한 샘플 프로젝트 파일, 로그.
- `integration/RESULT.md`: 정리 결과, 2단계 PASS/FAIL, 3단계 시나리오별 PASS/FAIL·근거(빌드 번호, Nexus 경로·sha1, 웹훅 이벤트), 발견한 결함과 재현 방법, 접속 주소·계정 위치(비밀값 자체는 쓰지 않음).
- 끝나면 컨테이너는 남겨 두고(마스터 확인용) 마지막 줄에 `DONE: <RESULT.md 경로>`.
