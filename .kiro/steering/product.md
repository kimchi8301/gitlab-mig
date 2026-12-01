---
inclusion: always
---
# G/J/N 온프레미스 → AWS 이관 프로젝트

온프레미스 GitLab·Jenkins·Nexus를 AWS EC2(Rocky Linux 9.5)로 옮기며 최신 버전으로 바꾸는 프로젝트. 이 저장소에 이관 문서·스크립트·GitLab 싱크 대시보드가 있음.

## 확정된 결정 (재론하지 말 것)
| 항목 | 결정 | 이유 |
|---|---|---|
| 온프레미스 | 변경 없음. 읽기만 함 | 롤백 시 원본 보존. 예외 변경(이관용 계정·토큰 발급 등)은 승인 목록에 올린 뒤에만 |
| 대상 버전 | 최신 버전 신규 설치만. 이전 버전을 거친 업그레이드 없음 | 단계 업그레이드 위험·시간 제거 |
| 설치 형태 | 모놀리식: Nexus bundle + systemd, Jenkins RPM + systemd, GitLab Omnibus. 컨테이너 미사용 | 운영 단순성 |
| 배치 | 단일 AZ EC2. GitLab·Nexus 각 1대, Jenkins dev·stg·prod 3대 | 결정됨 |
| Jenkins 이관 | 온프레미스 dev·stg·prod를 각각 대응하는 TO-BE 서버로 1:1 홈 복사. 오픈 순서 dev → stg → prod | 자격증명이 환경별로 분리됨 |
| Nexus 이관 | 3.18.1은 그대로 두고 REST API로 hosted 콘텐츠 복사, docker는 skopeo, 설정은 REST로 재생성 | 온프레미스 무변경 |
| 배포 방식 | 기존 배포 방식 유지. 블루그린·CodeDeploy는 범위 밖 | 별도 검토 |
| 일정 | 웨이브 1~9, 1/15까지 웨이브1(6개: ZZJEN·ZZWIN·UNEXS·ZZSWP·UHARD·UETCL). 변경 동결 12/24~1/1, 월·수·금 점심 배포 시간 회피 | 고객 일정 |

## 미결정 (Kiro가 임의로 정하지 말 것 → 선택지와 근거만 제시)
- GitLab 오픈 방식(빅뱅 / 웨이브별)과 도메인(기존 재사용 / 신규)
- Nexus DB: 컴포넌트 수 확인 후 RDS PostgreSQL 또는 내장 H2
- 구 Jenkins에 GitLab 2개(구·신)를 공존시키는 방식 채택 여부

## 근거 문서
- 결정·논의: `docs/CICD-AWS-이관-논의정리.md`, 일정: `docs/CICD-AWS-이관-작업절차계획서.html`
- 도구별 절차: `docs/*-마이그레이션-작업가이드.html`(Nexus는 `.md`도 있음), AS-IS 확인 항목: `docs/ASIS-확인항목-*.md`
- 스크립트·검증 결과: `docs/migration-scripts/{gitlab,jenkins,nexus,integration}/` 의 README·RESULT
- `docs/CLAUDE.md`에는 지난 블루그린 결정이 남아 있음 → 이 파일의 결정이 우선
