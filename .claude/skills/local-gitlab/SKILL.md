---
name: local-gitlab
description: 로컬 Docker GitLab 쌍(source CE 17.1.2 :8081, target EE 19.5.4 :8082)을 띄우고 샘플 데이터 생성·Direct Transfer·사용자/변수 동기화를 실행할 때 사용. 대시보드 e2e나 통합 테스트 전 환경 준비에 적용.
---

# 로컬 GitLab 쌍 준비

저장소 루트(`gitlab-dx/`)에서 Git Bash로 실행함. 모든 명령에 `timeout`을 둠.

## 1. 상태 확인 먼저
```bash
docker ps -a --filter name=gitlab- --format '{{.Names}} {{.Status}}'
```
- 이미 떠 있으면 재생성하지 않음. 컨테이너를 지우면 기존 데이터·토큰이 사라지므로 사용자 확인 후에만 `down -v` 실행
- 다른 작업의 컨테이너(`mig-*`, `heimdall-*`)는 건드리지 않음

## 2. 기동
```bash
test -f .env || { echo ".env 없음: .env.example 복사 후 GL_ROOT_PASSWORD 설정 필요"; exit 1; }
timeout 900 docker compose up -d --build
```
- source 이미지는 `source-rocky/Dockerfile`로 빌드함(Rocky 9.5 + gitlab-ce 17.1.2 rpm, systemd 없이 runit으로 실행)
- 기동 확인: `curl -s -o /dev/null -w '%{http_code}' http://localhost:8081/users/sign_in`이 200이 될 때까지 대기. 보통 수 분 걸림. 10분이 넘으면 `docker logs --tail 50 gitlab-source`로 원인 확인

## 3. 데이터·이관 스크립트 (순서대로)
| 스크립트 | 하는 일 | 산출물 |
|---|---|---|
| `./seed-source.sh` | source에 alice·bob, `dx-demo` 그룹·프로젝트·변수 생성, bulk import 허용 | `.src_token` |
| `./run-transfer.sh` | target에서 `dx-demo` Direct Transfer 시작(alice는 target에 미리 생성 → 기여 매핑 확인용) | `.tgt_token` |
| `SRC_TOKEN=... TGT_TOKEN=... ./sync-users.sh` | 사람 사용자 생성(이메일 기준)·SSH 키 동기화. 멱등 | - |
| `SRC_TOKEN=... TGT_TOKEN=... ./sync-variables.sh [그룹]` | CI/CD 변수 동기화(기본 `dx-demo`, Direct Transfer가 옮기지 않음). 멱등 | - |

- Direct Transfer 진행 확인: `source lib.sh; api $TGT "$(cat .tgt_token)" GET /bulk_imports`
- `seed-source.sh`는 멱등하지 않음. 이미 시드된 source에 다시 돌리면 중복 오류가 남
- PAT 만료는 30일. 만료되면 `mkpat`으로 다시 발급함

## 4. 대시보드 연결
- `dashboard/data/config.json` 또는 환경변수 `DX_SOURCE_URL=http://localhost:8081`, `DX_TARGET_URL=http://localhost:8082`, 토큰은 위 파일 값
- 대시보드 토큰은 `api`+`sudo` 범위를 권장함. `mkpat`이 만드는 토큰은 `api`만 있으므로 작성자 유지 기능을 검증하려면 sudo 범위 토큰을 따로 발급해야 함

## 보고
- 토큰·비밀번호 값은 출력하지 않음. 파일 경로만 알림
