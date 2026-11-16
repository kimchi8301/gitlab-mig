# 블루그린 배포 구조 정리 (Jenkins·CodeDeploy·골든 AMI)

> 표기: ✅ 공식 문서 확인 / ⚠️ 공식 문서 미확인(구현 전 확인)

## 1. 결론

| 영역 | 결정 |
| --- | --- |
| 배포 방식 | EC2 기반 블루그린, CodeDeploy(AWS 관리형 배포 서비스) 사용 |
| 서버 원본 | 골든 AMI(서버 원본 이미지) — 깨끗한 실행 환경만 포함 |
| 앱별 설정 | EFS(다중 AZ 공유 파일시스템)에 JEUS 설정·라이선스 보관, 변경 이력은 Git 병행 |
| 빌드 | Jenkins 빌드 전용 에이전트(EC2 플러그인, 상시+스팟)에서 수행 |
| 산출물 | WAR/JAR는 Nexus, 배포 묶음(appspec+스크립트)은 S3 |
| 배포 절차 원본 | appspec·스크립트는 사내 GitLab에서 관리 |
| 롤백 | Jenkins 수동 잡: 전환 승인 / 즉시 롤백 / 이전 버전 재배포 |

## 2. 배경

- 현재 서비스 서버에서 빌드까지 수행 → 점심 배포 시 서비스 다운·디스크 풀
- 빌드와 실행 분리 + 무중단 배포 필요
- 일정이 촉박해 컨테이너 전환 대신 EC2 블루그린 선택 (컨테이너·ECS는 이관 후 과제)

## 3. 전체 흐름

```
GitLab(소스·appspec)
  → Jenkins 마스터(지시) → 빌드 에이전트(빌드)
  → Nexus(WAR/JAR 버전별 보관)
  → S3(배포 묶음 zip)
  → CodeDeploy(블루그린 배포)
  → 그린 EC2(골든 AMI + EFS 설정) → ALB 전환
```

## 4. 골든 AMI

### 포함

- OS, JDK, JEUS 또는 스프링 부트 실행 환경
- CodeDeploy 에이전트
- EFS 마운트 도구(amazon-efs-utils)와 /etc/fstab 마운트 설정
- CloudWatch 에이전트(로그 중앙 수집)

### 제외

- 로그, 임시 파일, 캐시, 앱 데이터
- 앱별 설정·라이선스 키 → EFS

### 운영 원칙

- 운영 서버가 아닌 빌드용 EC2에서 생성 (EC2 Image Builder 또는 Packer로 자동화)
- AMI는 리전 단위 → A·C존 어디서든 기동 가능
- 생성은 수 분\~수십 분이지만 원본 변경 시에만 수행, 기동은 1\~2분 ⚠️
- 이름에 날짜·버전 표기, 런치 템플릿이 최신 AMI를 가리키는지 확인
- 최근 N개만 보관하는 수명 주기 정책 적용
- AMI 공유 권한 차단

## 5. EFS (앱별 설정)

- 대상: JEUS 설정 디렉터리, 라이선스 키 등 앱마다 다른 파일
- 그린 EC2가 어느 존에 떠도 부팅 시 자동 마운트
- 준비
  - 사용하는 모든 AZ에 마운트 타겟 생성
  - 보안 그룹 NFS 2049 포트 허용
  - JEUS 설정 경로를 EFS 경로로 심볼릭 링크
- 백업: AWS Backup 적용 (생성 방식에 따라 자동 백업 기본값이 다를 수 있어 확인 필요 ⚠️)
- 설정 파일은 Git에도 보관 → 변경 이력 추적·실수 즉시 복구
- 주의: 한 곳을 고치면 모든 서버에 즉시 반영됨
- ⚠️ JEUS 버전별로 설정 디렉터리를 바이너리와 분리 가능한지 확인

### EBS(블록 스토리지) 관련

- EBS는 생성된 AZ에 종속 → 다른 존 EC2에 연결 불가
- OS·바이너리·로그만 있으면 문제없음 (그린은 AMI로 새 볼륨 생성)
- 영속 데이터(업로드 파일 등)가 있으면 EFS 또는 S3로 이전
- 앱 인벤토리에 "EBS 영속 데이터 여부" 항목 추가

## 6. Jenkins

### 구조

- 마스터: 잡 관리·지시만 수행, 빌드 안 함
- 빌드 에이전트: 별도 EC2, 서비스 서버에서 에이전트 제거

### 이관 방법

- 잡 설정은 JENKINS\_HOME 그대로 신규 마스터로 이전
- 에이전트 연결: Jenkins EC2 플러그인 권장
  - 에이전트 AMI·인스턴스 타입·스팟 여부 등록
  - 빌드 요청 시 자동 기동 → SSH 연결 → 유휴 시 종료
  - 상시 최소 대수 설정 가능
- 잡 연결: 에이전트에 라벨(예: build) 지정, 잡·Jenkinsfile에서 라벨 지정
- 기존 잡이 서비스 서버 노드를 지정하고 있으면 빌드 라벨로 변경

### 준비

- 에이전트 AMI: JDK, Maven/Gradle, Git
- 마스터 → 에이전트 SSH 포트 허용
- 마스터 EC2 IAM 역할: EC2 기동 권한, CodeDeploy 호출 권한, S3 업로드 권한
- 키를 Secrets Manager에 넣는 대신 IAM 역할 사용 (키 관리 불필요)
- Maven 의존성은 Nexus 프록시 경유 → 에이전트 교체 시에도 속도 유지

### 추가할 잡

| 잡 | 동작 |
| --- | --- |
| 배포 | 빌드 → Nexus 업로드 → 배포 묶음 S3 업로드 → CodeDeploy 배포 요청 → 완료까지 동기 대기 |
| 전환 승인 | 그린 준비 후 대기 중인 배포의 트래픽 전환 계속 진행 |
| 즉시 롤백 | 블루 보존 시간 내, 배포 중지 + 자동 롤백으로 트래픽 블루 복귀 |
| 이전 버전 재배포 | 블루 삭제 후, 버전 번호 입력받아 해당 버전 재배포 |

- 동기 대기: AWS CLI 대기 명령(aws deploy wait deployment-successful) 또는 상태 조회 루프 ⚠️
- 전환 승인: continue-deployment 호출 ⚠️
- 즉시 롤백: stop-deployment + 자동 롤백 옵션 ⚠️

## 7. CodeDeploy

### 동작 방식

1. Jenkins가 GitLab에서 appspec.yml과 스크립트를 받아 zip으로 묶어 S3에 업로드
2. Jenkins가 CodeDeploy에 배포 요청 (버전 번호 전달)
3. EC2의 CodeDeploy 에이전트가 배포를 감지해 S3에서 묶음 다운로드
4. appspec 순서대로 스크립트 실행 (중지 → Nexus에서 WAR 다운로드 → 기동 → 헬스체크)

- 실행 내용은 Jenkins 명령이 아니라 배포 묶음의 appspec·스크립트가 결정
- ✅ 배포 묶음 저장소는 S3, GitHub, Bitbucket만 지원 → 사내 GitLab은 직접 불가, S3를 전달 통로로 사용
- S3 묶음은 수 KB 스크립트뿐, 수명 주기 정책으로 자동 삭제
- ⚠️ EC2 배포 시 별도 이용료 없음 (확인 필요)
- 골든 AMI에 에이전트 포함 → 새 그린 EC2가 바로 배포 대상

### appspec.yml 예시 (JEUS)

```yaml
version: 0.0
os: linux
files:
  - source: scripts/
    destination: /opt/deploy/scripts
hooks:
  ApplicationStop:
    - location: scripts/stop_jeus.sh
      timeout: 300
  BeforeInstall:
    - location: scripts/fetch_war_from_nexus.sh
      timeout: 300
  ApplicationStart:
    - location: scripts/start_jeus.sh
      timeout: 600
  ValidateService:
    - location: scripts/health_check.sh
      timeout: 300
```

- fetch\_war\_from\_nexus.sh: 배포 버전에 맞는 WAR를 Nexus에서 다운로드
- health\_check.sh: 앱 헬스체크 URL이 200을 반환할 때까지 재시도, 실패 시 배포 실패 처리
- 스프링 부트는 start/stop 스크립트만 JAR 실행 방식으로 교체

## 8. 블루그린 흐름

| 순서 | 주체 | 작업 |
| --- | --- | --- |
| 1 | Jenkins | 빌드, Nexus 업로드 |
| 2 | Jenkins | 배포 묶음 S3 업로드, CodeDeploy 배포 요청 |
| 3 | CodeDeploy | 블루 오토스케일링 그룹 복제 → 그린 EC2 생성 (골든 AMI) |
| 4 | 그린 EC2 | 부팅 시 EFS 자동 마운트 |
| 5 | 에이전트 | appspec 순서대로 앱 배포·기동·헬스체크 |
| 6 | 배포 담당자 | Jenkins 전환 승인 (수동 전환 옵션 사용 시) |
| 7 | CodeDeploy | ALB 대상 그룹을 그린으로 전환 |
| 8 | CodeDeploy | 블루를 30분\~1시간 보존 후 자동 종료 |

## 9. 롤백

| 상황 | 방법 | 소요 |
| --- | --- | --- |
| 블루 보존 시간 내 | 즉시 롤백 잡 → 트래픽 블루 복귀 | 수 초 |
| 블루 삭제 후 | 이전 버전 재배포 잡 (Nexus·S3에 이전 버전 보관) | 일반 배포와 동일 |
| 배포 중 헬스체크 실패 | CodeDeploy 자동 롤백 | 자동 |

## 10. 고려사항

- 블루 EC2가 오토스케일링 그룹에 속해야 자동 복제 가능 → SA에 사전 요청 ⚠️
- 블루 보존 시간 결정 (30분 또는 1시간)
- 세션: 서버 메모리 세션이면 전환 시 끊김 → 스티키 세션 또는 Redis
- DB 하위 호환: 롤백 시 이전 버전이 새 스키마로 동작해야 함
- 라이선스: OZ·JEUS 서버 대수 기준이면 그린 EC2 일시 증설 가능 여부 확인
- 앱 인벤토리 항목 추가: EBS 영속 데이터, 세션 방식, 설정 파일 위치

## 11. 구현 전 확인 (⚠️)

- [ ] CodeDeploy 블루그린의 오토스케일링 그룹 요구 조건
- [ ] 수동 전환·대기·자동 롤백 옵션과 CLI 명령
- [ ] EFS 자동 백업 기본값 (SA 생성 방식 기준)
- [ ] JEUS 설정 디렉터리 분리 가능 여부
- [ ] AMI 기동 시간 실측
