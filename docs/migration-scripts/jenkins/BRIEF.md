# Jenkins 담당 브리프

먼저 `C:\00.project\KTG\migration-scripts\BRIEF-common.md`를 읽고 따른다. 작업 폴더: `C:\00.project\KTG\migration-scripts\jenkins\` (이 밖은 수정 금지).

## 근거 문서 (반드시 읽기)
- `C:\00.project\KTG\Jenkins-마이그레이션-작업가이드.html` 전체 (0장 결론, 1장 사전 확인, 3~11장, 검증 결과). HTML이므로 태그를 걷어내고 읽어도 됨.

## 결정 사항 (가이드 0장)
- 경로 C: AWS에 **최신 LTS 2.580.2를 RPM 패키지 + systemd로 새로 설치**(모놀리식, Docker 미사용), Java 21은 OS 패키지.
- 온프레미스 `JENKINS_HOME`의 설정·jobs(빌드 이력)·users·secrets·userContent·fingerprints를 새 홈(전용 디스크)에 복사. `plugins/`·`nodes/`는 참고용, workspace·war·cache·tools·logs·queue.xml 제외.
- 플러그인은 구버전 plugins/ 이름 목록 → Plugin Installation Manager Tool로 최신판 새로 받기(`plugins.txt` 생성·보관). 분리 플러그인 누락 주의.
- 첫 기동은 격리(아웃바운드 차단 상태 등 가이드 7장) + 기동 전 스냅샷(로컬은 홈 tar 백업으로 대체) + 기동 로그 검토.
- 온프레미스는 읽기·복사만.
- 컨트롤러는 dev·stg·prod 3대 → 스크립트는 환경 이름을 변수로 받아 같은 스크립트로 3대에 적용 가능해야 함(로컬은 1대만 검증).

## 로컬 검증 환경
- 소스: `tomcat:9.0.83-jdk11` 이미지(이미 있음) + Jenkins 2.346.3 WAR(get.jenkins.io 공식)로 컨테이너 `mig-jenkins-src`, 호스트 포트 **18080**. 시험 데이터: Freestyle·Pipeline·Maven 프로젝트·폴더 job 몇 개, 빌드 이력, 자격증명 1~2개, 로컬 사용자, 몇 개 플러그인(구버전).
- 대상: Rocky 9.5 기반 컨테이너 `mig-jenkins-tgt`, 호스트 포트 **18090**. 여기서 server/ 스크립트를 그대로 실행.
- 네트워크: `mig-jenkins-net`.
- 스크립트 단계 예시(조정 가능): 00-preflight(소스 버전·플러그인 목록·job 수 집계) → 01-install(uid 고정 jenkins 사용자, Java 21, 저장소 키, `jenkins-2.580.2` 버전 고정 설치, systemd override) → 02-copy-home(rsync/tar, 제외 목록, 권한) → 03-plugins(plugins.txt 생성·다운로드) → 04-first-start(백업 → 격리 기동 → 로그 검토) → 05-verify(job·자격증명·사용자 수, 샘플 빌드) → 06-cutover(안내·URL 전환 체크리스트).
- 승인 지점 권장: 02 홈 복사 전(소스 경로·제외 목록 확인), 04 첫 기동 전(백업 확인), 06 컷오버 전.
