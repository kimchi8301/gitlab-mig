# Jenkins 이관 스크립트 (경로 C: 2.346.x/Tomcat → 2.580.2 RPM + systemd)

근거: `C:\00.project\KTG\Jenkins-마이그레이션-작업가이드.html` (0·1·3~11장). 로컬 검증 결과는 `RESULT.md`.

## 구성
```
server/                  최종 서버(AWS EC2, Rocky 9.5)에서 root로 실행
  env.sample             설정 예시 (자리표시자만, 비밀값 없음)
  lib.sh                 공통: 로그·단계 기록·승인·rsync·백업·기동 로그 검토·Jenkins API
  00-preflight.sh        소스 읽기 전용 집계 (버전·플러그인·job·사용자·자격증명·노드·용량)
  01-install.sh          고정 uid jenkins, Java 21, 저장소·키, jenkins-2.580.2 고정, systemd override, fstab
  02-copy-home.sh        [승인] 홈 rsync (plugins·nodes는 참고용 폴더로만)
  03-plugins.sh          plugins.txt 생성 → UC에 없는 이름 확인 → PIMT로 최신판 → 홈 plugins/ 교체 → lock 파일
  04-first-start.sh      격리(prepare-home) → 아웃바운드 차단 확인 → 백업 → [승인] → 첫 기동 → 로그 검토 → 기준점 백업
  05-verify.sh           job·이력·뷰·사용자·자격증명(해시 비교)·로그인·시험 빌드 비교표
  06-cutover.sh          [승인] 온프레미스 quietDown(선택) → 최종 rsync → 재기동 → 재적용 → URL → 05 → 대기 해제
  prepare-home.sh        격리 스크립트(가이드 7.1). 04·06이 호출, 단독 실행 가능
  groovy/                API로 실행하는 읽기 전용·검증용 Groovy
local-test/              로컬 Docker 검증 (소스 Tomcat+2.346.3, 대상 Rocky 9.5 systemd)
```

## 실행 순서 (환경마다 같은 스크립트, env만 다름)
```bash
cd server && cp env.sample env && chmod 600 env   # ENV_NAME=dev|stg|prod 등 채움
# 환경별 1:1: 온프레미스 dev→TO-BE dev, stg→stg, prod→prod. 서버마다 env의 ENV_NAME과 SRC_SSH_TARGET(해당 환경 AS-IS Jenkins)을 맞춘다
# 오픈 순서: dev → stg → prod (앞 환경 오픈·검증 뒤 다음 환경)
sudo ./00-preflight.sh          # 결과: $WORK_DIR/ref/preflight/summary.txt → NODE_LABEL_MAP_FILE 작성
sudo ./01-install.sh            # 골든 AMI 빌드 단계로도 사용
sudo ./02-copy-home.sh          # [승인 1] 대량 복사 시작 전
sudo ./03-plugins.sh            # 아웃바운드(UC·GitHub) 필요. 끝나면 보안 그룹 443 아웃바운드 닫기
sudo TARGET_API_TOKEN=... ./04-first-start.sh   # [승인 2] 첫 기동 전 (백업 경로 확인)
sudo TARGET_API_TOKEN=... VERIFY_LOGIN_PASSWORD=... ./05-verify.sh
#   (8장 빌드 에이전트 연결은 수동. 새 Jenkins에서만 한 설정은 REAPPLY_GROOVY_DIR에 Groovy로 준비)
sudo TARGET_API_TOKEN=... SRC_API_TOKEN=... ./06-cutover.sh     # [승인 3] 컷오버 전
```
- 다른 env 파일: `ENV_FILE=/path/env.prod sudo -E ./0X-...sh`
- 비밀값(API 토큰·비밀번호)은 환경변수로만. env 파일·로그에 남기지 않음
- stg·prod: dev의 `$WORK_DIR/ref/plugins-lock-dev.txt`를 `PLUGINS_LOCK_FILE`로 지정 → 같은 플러그인 버전
- 재실행: 01·02·03·05는 다시 돌려도 안전(02는 차이만 rsync, 03은 같은 목록이면 건너뜀). 04·06은 완료 표시가 있으면 건너뜀, 다시 하려면 `FORCE=1`
- 대화형 승인은 `/dev/tty`에서 y 입력. 무인 실행은 `AUTO_APPROVE=1`(로그에 `AUTO_APPROVED` 기록)

## 승인 지점 (3개)
| 단계 | 시점 | 확인할 것 |
|---|---|---|
| 02 | 홈 rsync 직전 | 소스 경로·버전·용량, 제외 목록, 빌드 없는 시간 |
| 04 | 첫 기동 직전 | 백업(스냅샷/tar) 경로, 격리 상태 |
| 06 | 컷오버 시작 | 온프레미스 빌드 정지, 최종 rsync로 지워지는 설정, 재적용 목록 |

## 로그
- `LOG_DIR`(기본 `/var/log/jenkins-migration/`)에 단계별 `<시각>-<env>-<단계>.log` (tee)
- `stages.log`: 단계마다 한 줄 `시각 env stage result(OK/FAIL/SKIP/REJECTED) duration log`
- 04·06: `*-journal.log`(기동 저널), `*-review.txt`(로드 실패·SEVERE·Old Data) / 05: `*-verify.txt`(비교표)
- 상태·백업 목록: `$WORK_DIR/state/` (`*.done`, `backups.txt`)

## 서버 적용 전 준비 (스크립트 밖)
- 홈 EBS(gp3, 암호화) `mkfs.xfs -L jenkins-home` 후 연결. `REQUIRE_HOME_MOUNT=1`이면 마운트가 아닐 때 중단
- 소스 접속: Jenkins 실행 계정(또는 그 계정으로 sudo 가능한 계정 + `SRC_RUN_AS`, 원격 sudoers에 rsync·bash 허용)
- 보안 그룹: 03 끝난 뒤 443 아웃바운드 닫기(04가 `ISOLATION_PROBE_URLS`로 실제 접속 시험), 06 뒤 운영 기준 개방
- `SNAPSHOT_CMD`로 EBS 스냅샷 명령을 주면 tar 백업 대신 사용 (완료 대기까지 넣을 것)

## 로컬 검증 실행
```bash
cd local-test
python resolve-old-plugins.py work/plugin-versions.json <플러그인,...> > work/old-plugins.txt  # 구버전 플러그인 세트
docker build -t mig-jenkins-src:2.346.3 -f src/Dockerfile .
docker build -t mig-jenkins-tgt:rocky9.5 -f tgt/Dockerfile .
docker network create mig-jenkins-net
docker run -d --name mig-jenkins-src --network mig-jenkins-net -p 18080:8080 --env-file work/test-secrets.env mig-jenkins-src:2.346.3
bash seed-builds.sh        # 빌드 이력
bash run-all.sh            # 대상 컨테이너 재생성 → 00~06 실행 → RESULT 표
```
- 소스 http://localhost:18080/jenkins , 대상 http://localhost:18090 (계정 admin, 비밀번호는 `work/test-secrets.env`)
- 대상은 systemd PID 1(`--privileged --cgroupns=host`)로 server/ 스크립트를 그대로 실행함
- 아웃바운드 차단은 `isolate-target.sh on|off`(nftables)로 보안 그룹을 흉내냄
- 시험 후 소스는 컷오버 결과로 quietDown 상태. 풀려면 소스 스크립트 콘솔에서 `Jenkins.get().doCancelQuietDown()`
