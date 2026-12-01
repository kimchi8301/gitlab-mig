# CI/CD AWS 이관 논의 정리

> 범위: 온프레미스 GitLab·Jenkins·Nexus → AWS 이관 (1차 과제)
> 표기: ✅ 공식 문서 확인 / ⚠️ 공식 문서 미확인(검증 필요)

---

## 1. 결론 요약

| 영역 | 결정·권장안 |
|---|---|
| GitLab 버전 차이 | 17 → 최신 Direct Transfer 테스트 성공. 문서상 버전 차이 제약은 이번 테스트에서 문제 없었음 |
| GitLab 롤백 대비 동기화 | 기성 툴 대신 **커스텀 싱크 대시보드 개발** (웨이브 1~9, 그룹 대 그룹) |
| GitLab 오픈 방식·도메인 | 권장: **일괄(빅뱅) 오픈 + 기존 도메인 재사용** → Jenkins 잡 수정 최소화. 11/20 고객 합의 필요 (작업절차계획서 3장) |
| CI/CD 도구 배치 | **GitLab·Jenkins·Nexus 모두 단일 AZ(가용영역)의 EC2에 설치** (결정). GitLab·Nexus 1대, Jenkins는 환경별 3대(dev·stg·prod). HA는 하지 않고 **백업은 세 도구 모두 Multi-AZ에 보관** (S3 Standard·EBS 스냅샷) |
| GitLab AWS 구성 | **단일 노드(1K 레퍼런스 아키텍처) + S3 + 스냅샷**. HA(고가용성)·3K 구성은 하지 않음. **백업은 Multi-AZ에 보관** (S3 Standard·EBS 스냅샷, 2.4) |
| AD 연동 | LDAP(디렉터리 인증 프로토콜)로 연동 가능. 그룹 동기화는 유료 기능 |
| Jenkins 부하·디스크 풀 | **빌드와 실행 분리** + 산출물 Nexus 보관이 핵심 |
| 배포 방식 | 서비스당 EC2 2대(Multi-AZ) + **블루그린**, **Jenkins 배포 잡 하나로 일원화** (green EC2 생성 → SSM 배포 → 헬스체크 → 전환 → blue 삭제). CodeDeploy 미사용 |
| 롤백 | Nexus 버전별 산출물 재배포. 초기엔 AMI(서버 이미지) 백업 병행 |
| Nexus | 버전·DB 확인 후 경로 확정 → 별도 문서 `Nexus-마이그레이션-작업가이드.md` |

---

## 2. GitLab

### 2.1 현황
- 소스: 온프레미스 GitLab 1대, 프로젝트 약 170개, 그룹 약 30개, 유저 170~200명
- 디스크: 300~600GB 중 약 50% 사용
- 사용 형태: 소스 저장소 용도. CI/CD 변수 없음, MR(머지 요청) 정도 사용, 이슈는 공지 용도
- 메타데이터 변경 빈도: 거의 없을 것으로 예상

### 2.2 롤백 대비 동기화
- 문제: 이관 후 운영 기간이 지나면 소스·타겟 간 데이터가 달라져 롤백 시 불일치 발생
- 기성 수단의 한계
  - 푸시 미러링(Push mirroring): Git 데이터(커밋·브랜치·태그)만 동기화. 이슈·MR·권한 등은 미포함
  - 양방향 미러링: 충돌 가능성으로 롤백 용도 부적합
- **결정: 커스텀 싱크 대시보드 개발**
  - 동기화 방향 선택: 단방향 / 양방향
  - MR·이슈: 차이점 표시 → 선택 시 API로 전송
  - 사용자: 변경된 사용자만 표시
  - 단위: 웨이브 1~9, 그룹 대 그룹 (신규 그룹 영향 적음)
- 설계 시 미리 정할 사항
  - 양방향 충돌 규칙: 자동 덮어쓰기 금지, 충돌 상태로 표시
  - 사용자 매핑 키: 인스턴스 간 ID가 다르므로 이메일 또는 username 사용
  - 웨이브 상태: 이관 전 → 동기화 중 → 전환 완료 → 롤백

### 2.3 AD 연동
- LDAP 연동: `gitlab.rb`에 AD 서버, Base DN, 바인드 계정 설정. 식별 속성은 보통 `sAMAccountName`
- 그룹 동기화(LDAP Group Sync): AD 그룹 → GitLab 그룹 권한 자동 매핑, 퇴사자 자동 차단. 유료 기능
- 네트워크: AWS → 온프레미스 AD로 389/636(LDAPS) 포트 경로 필요 (VPN 또는 Direct Connect)
- 이관 유저와 AD 계정을 사전에 매칭해 중복 계정 방지
- ⚠️ 라이선스 티어별 기능 범위는 구매 전 공식 문서 확인 필요

### 2.4 AWS 구성
- ✅ 최소 레퍼런스 아키텍처는 피크 20 RPS(초당 요청수), 실측상 최대 약 1,000명 기준. 200명은 여유 있게 해당
- ✅ 이 구성은 HA와 Cloud Native Hybrid를 지원하지 않음 → 단일 AZ 결정과 맞음
- 권장 구성
  - 단일 AZ의 EC2 1대에 Omnibus 설치 (Gitaly 동일 서버, Praefect 불필요)
  - EBS gp3 약 500GB + 정기 스냅샷
  - 아티팩트·LFS·업로드·백업은 S3
  - DB: RDS PostgreSQL 분리 또는 내장 DB (규모상 둘 다 가능)
- 백업: **서버는 단일 AZ, 백업은 Multi-AZ** (결정). GitLab EC2가 있는 AZ가 멈춰도 다른 AZ에서 복구할 수 있게 함
  - ✅ S3 Standard는 리전 내 AZ 3개 이상에 저장함 → 백업 버킷은 S3 Standard 사용. One Zone-IA는 단일 AZ라 쓰지 않음
  - ✅ EBS 스냅샷은 리전 내 모든 AZ에 복제되고, 어느 AZ에서든 볼륨으로 복원 가능함
  - ✅ `gitlab-backup create`는 `gitlab-secrets.json`·`gitlab.rb`와 S3(오브젝트 스토리지)에 있는 데이터를 백업하지 않음 → 설정·비밀값은 따로 S3에 복사하고, LFS·아티팩트 버킷은 버전 관리(versioning)를 켬
  - ✅ 디스크 스냅샷은 공식 문서상 best-effort 백업임 → `gitlab-backup`(S3 업로드)을 기본으로 하고 EBS 스냅샷을 병행함
  - 상세 절차: GitLab 작업가이드 3.5
- ⚠️ 권장 vCPU·메모리 사양은 공식 페이지에서 추가 확인 필요

---

## 3. Jenkins

### 3.1 현황
- 구조: 마스터 + 각 서비스 서버에 에이전트 설치
- 배포: 월·수·금 점심 수동 배포, 서버 한 대씩 수동 롤링 → 에이전트가 GitLab에서 소스 받아 빌드·배포
- 증상: 배포 시 서비스 다운, 디스크 풀, 부하
- 고객 요구: Jenkins 유지 + EC2 배포 (리호스트)

### 3.2 원인
- 서비스 서버에서 빌드까지 수행 → 서비스와 CPU·메모리·디스크 경합
- 워크스페이스, 빌드 산출물(WAR/JAR), 빌드 로그 누적 (보관 정책 부재 추정)
- Maven/Gradle 의존성 캐시(.m2) 서버마다 누적
- 서비스당 서버 1대 → 재기동 순간 다운
- 그대로 리호스트하면 문제도 그대로 이관됨

### 3.3 해결안 (Jenkins·EC2 유지 전제)
1. **빌드 전용 에이전트 분리**: 상시 일부 + 스팟(Spot) 인스턴스. 서비스 서버에서 에이전트 제거
2. **산출물 Nexus 보관**: 버전 붙여 업로드, 서비스 서버는 받아서 기동만
3. **정리 정책**: 빌드 보관 개수 제한, 워크스페이스 자동 정리, JENKINS_HOME 전용 EBS, CloudWatch 디스크 알람
4. **배포 시간 분산**: 서비스별 배포 시간대 분리

### 3.4 배포 흐름
```
빌드 에이전트(빌드) → Nexus(버전별 보관) → 서비스 EC2(산출물 받아 기동) → ALB 헬스체크 → 트래픽 전환
```
- 원칙: **새 EC2는 절대 빌드하지 않고 검증된 산출물만 받는다**
- 오토스케일링 시 기동 지연 대응: 골든 AMI 또는 런치 템플릿 + 산출물 다운로드, 웜 풀(Warm Pool), 점심 예약 스케일링

### 3.5 배포 전략
- Jenkins 자체에는 롤링·블루그린 기능이 없음 → **Jenkins 배포 잡(별도 잡) 하나가 스크립트로 수행**. CodeDeploy는 미사용
- **결정: 블루그린(Blue/Green)**
  - 순서: green EC2 생성(런치 템플릿, 비동기) → Nexus 산출물 배포(SSM) → green 헬스체크(ALB 대상 상태) → 운영 트래픽 green 전환 → 관찰 후 blue 삭제
  - 장점: 신·구 버전 혼재 없음, blue 삭제 전까지 즉시 롤백
  - 비용: 배포 중에만 EC2가 2배. OZ·JEUS 라이선스가 동시 기동을 허용해야 함
- 대안 (라이선스상 green 동시 기동이 불가할 때): 인플레이스 롤링
  - 순서: A를 ALB에서 제외(드레이닝) → 산출물 교체·기동 → 헬스체크 → 복귀 → B 동일 반복
  - 주의: 배포 중 신·구 버전 혼재 → DB 스키마·API 하위 호환 필요

### 3.5.1 배포 잡 구성 (SSM)
- 잡 분리: 빌드 잡(빌드 → Nexus 업로드) 완료 후 배포 잡 호출. 배포 잡 파라미터: 서비스명, 환경, 배포 버전
- SSH 미사용 → 키 배포·22번 포트 개방 불필요, 실행 이력은 SSM에 남음
- 서비스 EC2: SSM Agent 설치(골든 AMI 포함), 인스턴스 프로파일에 `AmazonSSMManagedInstanceCore` ✅
- Jenkins prod 역할: `ec2:RunInstances`·`iam:PassRole`(green 프로파일 한정)·`ec2:CreateTags`·`ec2:Describe*`, `ssm:SendCommand`·`ssm:GetCommandInvocation`, `elasticloadbalancing:RegisterTargets`·`DeregisterTargets`·`ModifyListener`·`DescribeTargetHealth`, 태그 조건부 `ec2:TerminateInstances`
- Private 서브넷 VPC 엔드포인트: `ssm`, `ssmmessages`, `ec2messages`, `s3`(게이트웨이) ✅. NAT가 없으면 `ec2`·`elasticloadbalancing`·`sts` 추가 (⚠️ 미확인)
- 명령 출력: 콘솔 표시 대신 S3(`--output-s3-bucket-name`) 또는 CloudWatch Logs로 저장 ✅
- 환경별 컨트롤러로 자격증명 분리: dev·stg 컨트롤러에는 prod 역할·자격증명을 두지 않음

### 3.6 롤백
- blue 삭제 전: 대상 그룹을 blue로 되돌림 (즉시)
- blue 삭제 후: Nexus에 버전별 산출물 보관 + 같은 배포 잡에 "배포 버전" 파라미터로 이전 버전 재배포 (재빌드 불필요)
- 헬스체크 실패 시 잡이 전환 전에 중단하고 green을 삭제 → 운영 영향 없음
- AMI 백업
  - 초기 전환 기간: 교체 전 AMI 생성, 최근 3개만 수명 주기 정책으로 보관
  - 서버 설정이 코드화되면 AMI 제외, 산출물 버전만으로 롤백

### 3.7 Multi-AZ 구성 시 체크 (서비스 서버 대상)
- Jenkins 마스터·GitLab·Nexus는 단일 AZ EC2라서 이 항목 대상 아님. 단, 세 도구의 백업은 Multi-AZ에 보관함(GitLab 2.4, Jenkins·Nexus 작업가이드)
- 서비스당 2대를 서로 다른 AZ(가용영역)에 배치
- 세션: 서버 메모리 세션이면 교체 시 로그아웃 → 스티키 세션 또는 Redis 외부 세션
- 공유 파일: EBS는 AZ 종속 → EFS 또는 S3
- DB: RDS Multi-AZ로 단일 장애점 제거

### 3.8 로그·모니터링
- 서버별 로그 분산 시 간헐 장애 추적 어려움 → **중앙 수집**
- CloudWatch 에이전트 또는 Fluent Bit → CloudWatch Logs (인스턴스 ID·AZ 태그 포함)
- ALB 액세스 로그로 대상 서버별 5xx 확인
- 대상 그룹 지표를 AZ별로 분리 조회
- ALB 추적 헤더(X-Amzn-Trace-Id)를 앱 로그에 기록해 요청 단위 추적

---

## 4. 라이선스 (OZ Report, JEUS)

- 상황: 서버 수에 따라 라이선스가 늘어 고정 대수·고사양 EC2로 운영
- ⚠️ 두 제품의 정확한 클라우드 라이선스 기준(vCPU·서버·코어)은 벤더 확인 필요
- 해결안 (우선순위 순)
  1. 벤더와 클라우드용·구독형 라이선스, 오토스케일링 허용 조건 협상
  2. OZ 전용 리포트 서버 1~2대로 집약 → 앱 서버 증설과 분리
  3. 표준 서블릿만 쓰는 서비스는 Tomcat 등 오픈소스 WAS로 전환 (2차 과제)
  4. 물리 코어 기준이면 EC2 전용 호스트(Dedicated Host)
  5. AWS License Manager로 한도 초과 방지

---

## 5. 비용

- 상황: 3년 선결제 반영 후에도 월 약 3억 초반 (LG전자 대비 규모는 작으나 비용은 높음)
- 원인 추정
  - 라이선스로 인한 서비스별 상시 고사양 EC2 × Multi-AZ
  - 오라클 라이선스 비중
  - 리호스트 직후 큰 사양을 3년간 고정할 위험
- 확인 포인트
  - 견적을 EC2 / DB / 라이선스 / 네트워크로 분해해 비중 확인
  - 약정이 예약 인스턴스인지, 서비스 변경에도 적용되는 Compute Savings Plans인지 확인
- 중장기: 오라클 → PostgreSQL, JEUS → 오픈소스 WAS 리플랫폼 로드맵
- CI/CD 영역에서 직접 줄일 수 있는 부분: 빌드 에이전트 스팟·업무 시간 운영

---

## 6. 남은 결정·확인 사항

AS-IS 서버에서 확인할 항목과 결과별 방안: [GitLab](ASIS-확인항목-GitLab.md) · [Nexus](ASIS-확인항목-Nexus.md) · [Jenkins](ASIS-확인항목-Jenkins.md)

- [ ] Nexus 현재 버전, DB 종류(OrientDB/H2/PostgreSQL), 에디션(CE/Pro)
- [ ] GitLab 라이선스 티어 및 LDAP 그룹 동기화 포함 여부
- [x] GitLab HA 필요 여부 → 단일 AZ 단일 노드로 결정 (Jenkins·Nexus도 단일 AZ EC2). 백업은 세 도구 모두 Multi-AZ 보관
- [ ] GitLab·Jenkins·Nexus 백업 주기·보관 기간 합의, 다른 AZ 복구 시험 일정 (GitLab 작업가이드 3.5, Jenkins 4.4, Nexus 2.2)
- [ ] GitLab 오픈 방식(빅뱅/웨이브별)·도메인(재사용/신규) 결정 (11/20)
- [x] 웨이브1 대상 확정 (11/25): 6개 시스템. CI/CD 도구 ZZJEN(Jenkins-리눅스)·ZZWIN(Jenkins-윈도우)·UNEXS(GitLab·Nexus) + 업무 ZZSWP(표준웹플랫폼)·UHARD(웹하드)·UETCL(넷클라이언트)
- [ ] 웨이브1 업무 3개(ZZSWP·UHARD·UETCL) DBA 전환 일정 협의
- [ ] 서비스별 EC2 2대 운영·블루그린 동시 기동 가능 여부 (라이선스 협상 결과 연동)
- [ ] OZ·JEUS 벤더 클라우드 라이선스 조건
- [ ] 싱크 대시보드 화면 구성·API 흐름 설계 (추후 요청 예정)

---

## 참고 (공식 문서)
- [GitLab Reference architecture: up to 20 RPS or 1,000 users](https://docs.gitlab.com/administration/reference_architectures/1k_users/)
- [GitLab Reference architectures](https://docs.gitlab.com/administration/reference_architectures/)
- [Systems Manager VPC 엔드포인트](https://docs.aws.amazon.com/systems-manager/latest/userguide/setup-create-vpc.html)
- [Systems Manager 인스턴스 권한](https://docs.aws.amazon.com/systems-manager/latest/userguide/setup-instance-permissions.html)
- [SendCommand API](https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_SendCommand.html)
- [EC2 iam:PassRole](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/permission-to-pass-iam-roles.html)
