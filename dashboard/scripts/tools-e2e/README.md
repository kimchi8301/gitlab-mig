# tools-e2e: Jenkins·Nexus 비교·동기화 통합 테스트

실제 컨테이너 4대와 대시보드 dev 서버로 `lib/tools/*`(Jenkins job 설정·Nexus 파일 비교·동기화)를 API만으로 검증함.

| 역할 | 컨테이너 | 버전 | 주소 |
|---|---|---|---|
| Jenkins source | `mig-jenkins-t2-src` | 2.346.3 (Tomcat 9, `/jenkins`) | 127.0.0.1:18180 |
| Jenkins target | `mig-jenkins-t2-tgt` | 2.580.2 LTS (Java 21, `jenkins-tgt/` 이미지) | 127.0.0.1:18190 |
| Nexus source | `mig-nexus-t2-src` | 3.18.1 | 127.0.0.1:18181 |
| Nexus target | `mig-nexus-t2-tgt` | 3.98.1 (EULA 동의) | 127.0.0.1:18191 |

- 필요한 것: Docker, Node.js 24, `mig-jenkins-src:2.346.3` 이미지(`migration-scripts/jenkins/local-test`), `sonatype/nexus3:3.18.1`·`3.98.1`
- up.sh가 하는 일
  - 비밀값을 무작위로 만들어 `$E2E_STATE/secrets.env`(600)에만 둠. 출력하지 않음
  - 소스 `jobs/`(빌드 기록 제외)를 대상 홈에 tar로 옮기고 reload함(백업·복원과 같은 조건)
  - Nexus 관리자 비밀번호 변경, 3.98 EULA 동의
  - 저장소 생성: `raw-e2e`·`raw-scale`·`npm-e2e`(양쪽), `raw-srconly`(source만), `fmt-x`(source raw ↔ target maven2)
- run.mjs는 실행마다 `e2e<runid>` 접두사로 job·경로를 만들고, 시작할 때 이전 실행의 `e2e*` job과 테스트 저장소 파일을 지움

## 실행

```bash
export E2E_STATE=<임시 폴더>               # 비밀값이 들어가므로 저장소 밖
timeout 1800 bash scripts/tools-e2e/up.sh

# 다른 터미널: 격리된 데이터 폴더로 dev 서버 (실제 data/ 를 쓰지 않음)
DX_DATA_DIR=$E2E_STATE/data DX_NEXUS_MAX_ITEMS=300 timeout 5400 npx next dev -H 127.0.0.1 -p 3100 > $E2E_STATE/dev.log 2>&1

set -a; . "$E2E_STATE/e2e.env"; set +a
DEV_LOG=$E2E_STATE/dev.log timeout 3000 node --no-warnings scripts/tools-e2e/run.mjs   # 약 15분
ONLY=11,12 node --no-warnings scripts/tools-e2e/run.mjs                               # 일부만

timeout 300 bash scripts/tools-e2e/down.sh   # 컨테이너·이미지·상태 폴더 삭제
```

- 결과는 시나리오별 PASS/WARN/FAIL 표와 측정값(JSON)으로 출력함. FAIL이 있으면 종료 코드 1
- WARN: 제품 결함은 아니지만 이관 때 알아야 할 현실성 데이터(예: 복원 직후 설정 차이)
- 환경변수: `SCALE_N`(규모 시나리오 파일 수, 기본 3100), `BIG_MB`(큰 파일 크기, 기본 20)
- 17번(자동 동기화)은 주기 1분으로 바꾸고 약 3분 기다림. 끝나면 `syncEnabled=false`, 주기 0, `autoTools=[]`로 되돌림
- 기준선은 dev 서버 메모리에 캐시됨. `baseline.json`을 손으로 고치면 dev 서버를 다시 띄워야 함
- 22번(실행당 상한·도중 중단)은 dev 서버를 `DX_NEXUS_MAX_ITEMS=300`으로 띄워야 함. 기본 상한(20000)이면 한 번에 다 써서 판정이 안 됨
- 23~26번: 동기화 도중 정체·옛 건수 유지 재발 방지
  - 23: Nexus 선택 동기화가 고른 경로만 조회(raw·maven2), 다시 고르면 건너뜀
  - 24: 큰 파일(기본 600MB) 전송 중 진행 표시, 스위치를 끄면 바로 중단, 다시 실행
  - 25: Jenkins 없는 폴더 안 job 선택 → 만든 폴더도 기준선에 기록
  - 26: 기준선 채택 후 `/api/status`의 `lastWrite`가 올라가 화면이 다시 비교함
