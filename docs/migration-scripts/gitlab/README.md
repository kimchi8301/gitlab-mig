# GitLab 이관 선행 스크립트
- 백업·S3·복원·단계 업그레이드 방식 이관 스크립트: [`backup-restore/`](backup-restore/README.md) (검증 결과 `backup-restore/RESULT.md`)
- 백업 이후 생성·병합된 MR 옮기기(rails runner export → import): [`merged-mr/`](merged-mr/README.md)

## 00-token-inventory.sh — AS-IS 사용자별 토큰·키 현황 (이관 전 먼저 실행)

Direct Transfer는 PAT(개인 액세스 토큰)·배포 토큰·배포 키·SSH 키를 옮기지 않음 → 이관 전에 누가 무엇을 가지고 있는지 목록을 만들어 재발급 안내·자동화 교체 대상을 정함.

- **읽기 전용**: AS-IS GitLab REST API에 GET만 보냄. 소스 설정 변경 없음
- **승인 단계 없음**: 변경 작업이 없어서 넣지 않음
- 실행 위치: AS-IS GitLab에 HTTP(S)로 닿는 **별도 점프 서버**(Rocky 9 등). `curl`, `jq` 필요. AS-IS GitLab 서버에는 jq를 설치하지 않음(온프레미스 무변경)
- **예외 변경 1건**: 실행용 관리자 PAT(`read_api`, 만료 1일) 발급은 AS-IS에 대한 쓰기임 → 온프레미스 예외 변경 목록에 올리고, 실행 직후 폐기
- 이 PAT 자체도 결과에 root의 활성 토큰 1개로 잡힘 → 집계할 때 빼고 봄

### 실행

```bash
export GITLAB_URL=https://<as-is-gitlab>
read -rs GITLAB_TOKEN; export GITLAB_TOKEN   # 관리자 계정 PAT, read_api 범위. 화면·파일에 남기지 않음
bash 00-token-inventory.sh
```

| 변수 | 기본값 | 설명 |
|---|---|---|
| `OUT_DIR` | `./token-inventory-<시각>` | 결과 폴더 (권한 700, CSV 600) |
| `EXPIRY_WARN_DAYS` | 30 | 만료 임박 기준(일) |
| `STALE_DAYS` | 90 | 장기 미사용 기준(일) |
| `INCLUDE_KEYS` | 1 | 사용자별 SSH 키 수 조사(사용자 수만큼 요청). 0이면 건너뜀 |
| `CURL_EXTRA` | 없음 | 사설 인증서면 `-k` 등 |

### 결과

| 파일 | 내용 |
|---|---|
| `per-user.csv` | 사용자별 활성·만료·폐기 PAT 수, 만료 임박, 만료일 없음, 미사용·장기 미사용, 마지막 사용, SSH 키 수 |
| `pats.csv` | PAT 전체(이름·범위·상태·만료·마지막 사용). 프로젝트·그룹 액세스 토큰은 봇 사용자(`bot=true`)로 나옴 |
| `deploy-tokens.csv` | 인스턴스 전체 배포 토큰 |
| `deploy-keys.csv` | 인스턴스 전체 배포 키와 연결된 프로젝트 |
| `summary.txt` | 요약(상태별 개수, 범위별 개수, 상위 보유자) |
| `token-inventory-<시각>.log` | 실행 로그 (토큰 값 없음) |

토큰 값 자체는 API가 돌려주지 않으므로 결과에 없음. 관리자 토큰은 curl 설정 임시 파일(600)로만 전달하고 실행 후 지움.

### 결과 활용
- 활성 PAT 보유자 → 대상 GitLab에서 재발급 안내 (공지 N3)
- `api`·`sudo` 범위 토큰, 봇 토큰, 배포 토큰·배포 키 → Jenkins 등 자동화 사용처 확인 후 대상에서 재발급하고 교체 (공지 N4)
- 만료일 없음·장기 미사용 토큰 → 재발급하지 않고 정리 대상으로 분류

### 로컬 검증 (2026-11-18)
- 대상: `gitlab-source`(GitLab CE 17.1.2), Rocky 9.5 컨테이너에서 실행
- 시험 데이터: 사람 사용자 PAT(활성·폐기·만료 임박·최근 사용), 프로젝트 액세스 토큰(봇), 배포 토큰 1, 배포 키 1, SSH 키 27명
- 결과: 상태 판정·봇 구분·배포 토큰/키·SSH 키 수 모두 기대값과 일치, 5초 소요. 시험 데이터는 검증 후 폐기·삭제함
- impersonation 토큰: 관리자 PAT 목록에 포함됨을 확인 (일반 PAT와 구분 표시는 없음)
- 미검증: 사용자 수천 명 규모의 소요 시간
