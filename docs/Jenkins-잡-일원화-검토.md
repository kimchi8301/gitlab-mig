# Jenkins 서버별 복제 잡 일원화 검토

기준: `oprem-참고/` 백업(2026-11-16~27 수집). 경로 약어
- PRD = `oprem-참고/jenkins_prd_KCWKOPWZZJEN1_20261116_094432/jobs/`
- WIN = `oprem-참고/jenkins_win_prd-20261125/jobs/`
- 리눅스 빌드 이력 = `oprem-참고/jenkins-prd-extra_KCWKOPWZZJEN1_20261127/2-builds-90d.tsv`
- 윈도우 workspace = `oprem-참고/jenkins-win-prd-extra_KCWKOPWZZJEW1_20261127/13-workspace-per-job.txt`

## 1. 현황 요약

| 인스턴스 | 전체 잡 | 복제 그룹 | 복제 잡(비율) | 제거 가능 잡 |
|---|---|---|---|---|
| linux-prd | 490 | 138 | 279 (57%) | 141 |
| win-prd | 261 | 96 | 194 (74%) | 98 |
| linux-dev / stg / win-dev | 507 / 226 / 172 | 13 / 2 / 1 | 소수(OPS 잔재) | 16 |

- 판정: 이름 접미사(1/2, 01/02, _AWS)로 묶고 IP·호스트·잡명 정규화 후 config.xml 해시·유사도 비교
- 제외: EAI `AP_/KG_/KT_/S4_/YP_/IN_ _FTnn` 계열 → 잡명으로 이미지명 생성, 서로 다른 앱(PRD`AP_FT01_PRD/config.xml:67`)
- 낭비
  - linux-prd 90일 빌드 635회 중 248회(39%, 약 10.5h)가 형제 잡의 재빌드. 245회는 30분 안에 연속 실행
  - win-prd 복제 잡 workspace 151.8GB → 일원화 시 75.6GB 절감
  - linux 잡별 workspace 미수집 → 절감액 산출 불가(`du -sh workspace/<잡>` 추가 수집 필요)

## 2. 복제 패턴 유형

| 유형 | 건수 | 대표 잡 | 차이 위치 |
|---|---|---|---|
| T1 정규화 후 완전 동일 | 190 | LLAPS1/2_AWS, PKSRM1/2, WIN IDN_MFMES_Server1/2, NDPLM1/2 | `IP=` 한 줄(WIN은 `set ssh_server=`, `IDN_MFMES_Server1/config.xml:160`) |
| T2a 빌드 동일, 배포 스크립트만 다름 | 52 | HGHRM1/2, ESSALE1/2, ELLSCM1/2, UUEII1~4 | stop/start 스크립트 번호(`ELLSCM1/config.xml:130-132`), SSO 파일, sleep |
| T2b 파라미터만 다름 | 4 | GWMIZ, XXX_AHOME_*_AWS | GitParameter 설정 |
| T4 SCM 다름 | 4 | WIN IDN5_MCLIMS_Server1/2 | sparse 경로 다름 → 실제로 다른 솔루션 |
| 빌드 산출물이 서버별로 다름 | 9쌍 | FFACT1/2, GPROD, GWMIS | `-P app1`/`-P app2`(`FFACT1/config.xml:98`) |
| 서버별 Jenkinsfile | 1쌍 | UNGPD_BE_1/2 | `Jenkinsfile.prd1`/`prd2`(`UNGPD_BE_1/config.xml:86`) |

- 추가 여지: win-prd 국가만 다른 묶음 19개·124잡(`IDN/KAZ/RUS/TUR_MF*`) → 국가별 배포 시점 분리 필요 여부 확인 후 판단

## 3. 빌드·캐시·workspace 실태

| 항목 | 리눅스 | 윈도우 |
|---|---|---|
| 빌드 | `mvn clean install` 271잡, 쌍이 같은 GAV를 공용 `~/.m2`에 덮어씀 | PreBuildCleanup 227/261 → 매번 전체 clone + `/t:Rebuild` |
| 캐시 | 공용 `~/.m2`(prd 6.2G)·`~/.npm`·yarn 사용 중. pom에 Nexus IP `10.7.1.143` 직접 770건, 외부 저장소 혼재 | NuGet이 nuget.org 직접. Nexus `nuget-group` 미사용 |
| 산출물 | `mvn deploy`·archiveArtifacts 0건 → workspace에만 존재 | 동일 |
| 보관 정책 | logRotator 미설정 prd 485/490, dev 481/508, stg 208/226 | 229/261 미설정, 90일 미빌드 workspace 92.4G |
| 용량 | workspace: prd 436G, dev 446G, stg 299G | prd 229G, dev 180.8G(63% 미사용) |
| 실행 위치 | 에이전트 0, 컨트롤러 executor 7개에서 직접 빌드 | 동일 |

구조 문제(일원화 시 함께 처리)
- `IP=` 리터럴 PRD 536곳, 평문 `PW=` 62곳(예: `MEAMG/config.xml:94`), `sshpass -p` 3곳(`MKRSK_G/config.xml:128`)
- `StrictHostKeyChecking=no` WIN 240·PRD 44, WIN workspace 루트에 `private.ppk` + `ssh -A`
- 인증 없는 `docker -H tcp://…:2375` PRD 33·DEV 73
- workspace 절대경로 하드코딩: `WHOME=/DATA/ZZJEN/.jenkins/workspace/$JOB_NAME`(`ELLSCM1/config.xml:80`), maven2 rootPOM 절대경로

## 4. 일괄 전환 방향 (권장)

성격: 이관 이후 배포 튜닝의 사전 설계. Jenkins 도구 이관(1/15)은 잡 1:1 이전 유지, 설계는 지금 확정하고 적용은 서비스 웨이브에서 함
- 웨이브1(UETCL·UHARD·zzswp)은 웨이브2로 지연 합류 → 첫 적용 웨이브는 웨이브2
- 웨이브1 업무는 서버별 복제 잡 없음(zzswp는 dev 전용 Docker) → 웨이브2 적용 대상은 웨이브2 원래 서비스 중 복제 잡 보유분
- 근거: 작업절차계획서 "잡만 이전, 배포 개선 제외", 12/24~1/1 동결. 현 배포부는 `ssh/scp $IP`라 SSM 전환 때 어차피 재작성 → 한 번만 고침

표준 구조: 서비스당 잡 2개
1. 빌드 잡: Jenkinsfile(서비스 repo) + Shared Library `buildJava()`·`buildDotnet()`·`publishNexus()` → 버전 붙여 Nexus hosted에 업로드
2. 배포 잡: 버전 파라미터로 Nexus에서 받아 `deployBlueGreen()` → `aws ssm send-command --targets tag:Service,tag:env,tag:DeployColor`, `lock("deploy-<서비스>-<env>")`
- 대상 선택: IP 대신 EC2 태그. 서버 1·2 구분 없음, 한 대만 재배포가 필요하면 인스턴스 ID 파라미터 허용
- 윈도우(IIS): 같은 라이브러리에서 `AWS-RunPowerShellScript`
- pipeline-aws 플러그인에 SSM 스텝 없음 → `sh 'aws ssm ...'` + 인스턴스 프로파일
- 잡 생성: Job DSL seed + JCasC `globalLibraries`. 온프렘에 `job-dsl`·`configuration-as-code` 없음 → `PLUGINS_EXTRA_FILE`에 추가(2.580.2 호환 확인: plugins.jenkins.io)

표준값(Shared Library `standardOptions()`로 강제)
- `buildDiscarder(logRotator(numToKeep 20, days 30, artifactNumToKeep 0))`, `timeout`, `disableConcurrentBuilds()`
- `post { always { cleanWs() } }`, `archiveArtifacts` 미사용(산출물은 Nexus)
- Maven·npm·NuGet은 Nexus 그룹만 바라보게 settings.xml·.npmrc·nuget.config를 Config File Provider로 배포
- 캐시는 빌드 에이전트 로컬 EBS. 컨트롤러 빌드 금지, 에이전트 라벨 사용

전환 절차

| 단계 | 내용 | 시기 |
|---|---|---|
| ① 인벤토리 | config.xml 파싱 → 잡별 SCM·브랜치·빌드 명령·`IP/USER/TGTDIR/WARNAME`·그룹 ID CSV | 지금(읽기 전용) |
| ② 분류 | 자동 변환: T1(190). 반자동: T2a·T2b(56, 기준 스크립트 결정). 수동: 프로파일 분리 9쌍, T4, maven2·Ant·SVN·kubectl | 지금 |
| ③ 설계 확정 | 매니페스트(YAML) 스키마, Shared Library 인터페이스, 태그 규칙(`Service`·`Role`·`DeployColor`) | 지금(이관과 병행, 대상 Jenkins 미변경) |
| ④ 생성기 | config.xml → 매니페스트 → Job DSL seed가 빌드·배포 잡 생성. dev Jenkins에서 검증 | 1/15 이후 |
| ⑤ 파일럿 | WIN IDN_MFMES_Server1/2(이미 AWS 10.20.205/206, 차이 0) + 웨이브2 서비스 중 linux T1 1건 | 웨이브2(웨이브1 합류분 포함) 직전 |
| ⑥ 웨이브 전환 | 기존 잡 disable로 보존 → 관찰 후 삭제 | 웨이브 2~9 |

이관과 별개로 지금 바로 할 수 있는 것(배포 방식 무변경)
- 이관된 기존 잡에 logRotator 일괄 주입, 90일 미빌드 workspace 정리(win 92~114G)

## 5. build once 전환 걸림돌

1. 서버별 Maven 프로파일(`-P app1/app2`) 9쌍 → 차이를 외부 설정·환경변수로 분리
2. 서버별 기동 스크립트·JEUS 인스턴스명(`stopELSCM1.sh`/`stopELSCM2.sh`) → 매니페스트에 서버별 매핑
3. 배포 후 서버에서 perl로 properties 변형(`ASSMD_BO_WAS01/config.xml:110-111`) → 설정을 산출물 밖으로
4. 쌍끼리 스크립트 동작 차이(ELLSCM2에만 kill 루프) → 기준 동작 결정 필요(PRD 81쌍)
5. 롤링·헬스체크·실패 중단 로직 신설(Tomcat·JEUS·IIS 각각)
6. 평문 비밀번호·호스트키 → Jenkins credentials·known_hosts. 합친 잡이 모든 서버 비밀을 갖게 되는 문제

## 미확인
- 여러 빌드가 Maven 로컬 저장소 공유 시 동시성 안전성
- NAT 없는 VPC에서 Jenkins → ssm·ec2·sts VPC 엔드포인트 필요 여부
- 윈도우 대상 EC2의 SSM Agent·인스턴스 프로파일 현황
- win-prd 잡별 90일 빌드 수(`10-builds-90d.csv` Fasoo DRM 암호화)
