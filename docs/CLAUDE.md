# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 프로젝트 개요

온프레미스 GitLab·Jenkins·Nexus를 AWS EC2로 이관하면서 각 도구를 최신 버전으로 올리는 프로젝트. 이 도구들로 빌드·배포하는 서비스도 AWS로 함께 이관함.

| 도구 | 소스(온프레미스) | 대상(AWS) | 방식 |
|---|---|---|---|
| GitLab | CE 17.1.2 | EE 19.5.4 | 백업·복원(CE 17.1.2) → EE 전환 → 단계 업그레이드(`migration-scripts/gitlab/backup-restore/`). Direct Transfer + 싱크 대시보드는 이전 방식 |
| Jenkins | 2.346.x (Tomcat) | 2.580.2 (RPM + systemd, Java 21) | 홈 rsync + 플러그인 최신화 |
| Nexus | 3.18.1 | 3.98.1 (bundle) | 백업·복원(3.18.1) → 3.70.5 → DB 마이그레이션(OrientDB→H2) → 3.98.1(`migration-scripts/nexus/backup-restore/`, 전송은 S3 또는 rsync). REST 재구성 + 콘텐츠 복사(`nexus/server/`)는 대안 |

- 대상 OS: Rocky Linux 9.5. 단일 AZ에 GitLab·Nexus 각 1대, Jenkins는 환경별 3대(dev·stg·prod)
- 서비스 배포: 서비스당 EC2 2대(Multi-AZ) + 블루그린. Jenkins 배포 잡 하나로 처리(SSM 배포, CodeDeploy 미사용), 골든 AMI 기반
- 결정 사항·근거: `CICD-AWS-이관-논의정리.md`. 도구별 상세 절차: `*-마이그레이션-작업가이드.html/.md`. 일정: `gitlab-dx/CI CD AWS 이관 일정.xlsx`

## 디렉터리와 git

- 루트(`C:\00.project\KTG`)는 git 저장소가 아님. git 저장소는 `gitlab-dx/` 하나뿐임
- 루트의 문서(`*.md`, `*.html`, `*.pdf`)와 `migration-scripts/`는 `gitlab-dx/docs/` 아래에 같은 내용의 사본이 있고, 커밋은 그쪽에 함. 한쪽을 고치면 다른 쪽도 맞춰야 함
- `gitlab-dx/`
  - `dashboard/`: GitLab 싱크 대시보드(Next.js)
  - `specs/`: 대시보드 요구사항·설계·테스트 결과(01~04)
  - `docker-compose.yml`: 로컬 GitLab 쌍. source=Rocky 9.5에 CE 17.1.2(:8081), target=EE 19.5.4(:8082)
  - `*.sh`: 로컬 검증용 스크립트(PAT 발급, 샘플 데이터 생성, Direct Transfer 시작, 사용자·변수 동기화)
- `migration-scripts/`: GitLab·Nexus 백업·복원·업그레이드(`*/backup-restore/`), Jenkins·Nexus 설치·이관 셸 스크립트, 온프렘 정보 수집(`onprem-collect/`), 통합 테스트

## GitLab 싱크 대시보드 (`gitlab-dx/dashboard`)

Node.js 24와 git이 필요함. 서버가 `git ls-remote`·`fetch`·`push`를 직접 실행함.

```bash
npm install
npm run dev                         # http://127.0.0.1:3100
npm run lint && npm run typecheck
npm test                            # vitest 단위 테스트 (tests/**/*.test.ts)
npx vitest run tests/conflict.test.ts   # 단일 테스트
npm run e2e                         # 실제 source/target에 대한 통합 테스트. 약 40분 걸림, 운영 인스턴스에서는 실행 금지
```

- Next.js 16.4는 학습 데이터와 API가 다름. 코드를 쓰기 전에 `node_modules/next/dist/docs/`부터 확인할 것(`dashboard/AGENTS.md`)
- 구조
  - 종류별 비교·동기화 모듈이 `lib/kinds/*`에 있고 `lib/kinds/index.ts` 레지스트리에 모임
  - 동기화 순서: 사용자 → 그룹 → 소스 → 멤버 → 라벨 → 마일스톤 → 이슈 → MR → 변수
- 충돌 판정
  - 기준선 `data/baseline.json`에 필드 해시를 저장함
  - 이슈·MR은 기준선이 없으면 수정 시각으로 판단함
  - 브랜치는 커밋 이력과 `--force-with-lease`로 판단함
  - 충돌 항목은 전체·자동 동기화 대상에서 빠짐
- 자동 동기화는 source → target 방향만 실행함. 역방향(롤백)은 수동으로만 실행함. 서버는 한 번에 작업 하나만 실행함
- 보안
  - 관리자 토큰을 다루므로 `127.0.0.1`에만 바인딩함
  - Host·Origin을 검사하고, 연결 URL을 바꾸면 토큰을 다시 입력해야 함
  - `data/`(config·baseline·history)는 git에서 제외함
- 세부 동작 규칙은 `dashboard/README.md`와 `specs/02-design.md`에 있음

## Jenkins·Nexus 이관 스크립트 (`migration-scripts/`)

- 공통 규칙: `BRIEF-common.md`. 도구별 실행 순서·승인 지점: `jenkins/README.md`, `nexus/README.md`. 검증 결과: 각 폴더의 `RESULT.md`
- `server/`의 `00-preflight.sh`부터 번호 순서대로 대상 EC2에서 root로 실행함
  - 설정: `cp env.sample env && chmod 600 env`
  - 비밀값은 환경변수로만 넘기고 env 파일·로그에 남기지 않음
- 스크립트 규칙
  - bash `set -Eeuo pipefail`
  - 각 스크립트는 재실행해도 안전해야 함. `$WORK_DIR/state/*.done`이 있으면 건너뛰고, 다시 하려면 `FORCE=1`
  - 승인은 `confirm` 함수로 받고, 되돌리기 어려운 지점 3개에만 둠. `AUTO_APPROVE=1`이면 자동 승인하고 로그에 기록함
  - 로그는 `/var/log/<도구>-migration/`에 남기고, 단계 요약은 `stages.log`에 한 줄씩 기록함
  - 온프레미스(소스)는 **읽기 전용**. 소스의 설정 변경·업그레이드 금지
  - 외부 다운로드는 공식 배포처에서만 받음
- `jenkins/server/01-install.sh`는 골든 AMI 빌드 단계로도 씀
- 로컬 검증: 각 `local-test/run-all.sh`. 대상 OS는 `rockylinux/rockylinux:9.5` systemd 컨테이너로 흉내 냄
  - 컨테이너 이름에 `mig-nexus-*`·`mig-jenkins-*`·`mig-integ-*` 접두사를 붙임
  - 기존 `gitlab-source`·`gitlab-target` 컨테이너는 건드리지 않음
- 통합 테스트: `integration/run-integration.sh`. 대상 GitLab(`mig-integ` 그룹) → 대상 Jenkins(에이전트 실행 Java 21, 빌드 JDK 8) → 대상 Nexus 배포 흐름을 확인함
- 명령마다 `timeout`을 둠. 10분이 넘는 작업은 중간에 상태를 확인함
