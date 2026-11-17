# Jenkins 이관 스크립트 결과 (2026-11-17)

## 요약
- 경로 C(2.346.3/Tomcat → 2.580.2 RPM + systemd, Java 21)의 설치·이관 스크립트를 `server/`에 작성함. 실행 순서는 00~06, 격리 스크립트는 `prepare-home.sh`, 검증용 Groovy는 `groovy/`에 둠
- 로컬 Docker(소스 Tomcat 9.0.83 + 2.346.3 / 대상 Rocky 9.5 + systemd PID 1)에서 server/ 스크립트를 수정 없이 그대로 실행함 → **전체 28/28 PASS, FAIL 0**
- 환경 이름(`ENV_NAME=dev|stg|prod`)과 env 파일만 바꾸면 3대에 같은 스크립트를 적용할 수 있음. 로컬에서는 1대(`local`)만 검증함
- 승인 지점은 3개: 02(홈 복사 전), 04(첫 기동 전, 백업 뒤), 06(컷오버 전)

## 만든 것
| 경로 | 내용 |
|---|---|
| `server/env.sample` | 설정 자리표시자(비밀값 없음). 토큰·비밀번호는 환경변수로만 받음 |
| `server/lib.sh` | 로그(tee)·단계 시작/종료/소요/결과(`stages.log`)·`confirm`(/dev/tty, `AUTO_APPROVE`)·rsync·백업·기동 로그 검토·API |
| `server/00-preflight.sh` | 소스를 ssh로 읽기만 함. 버전·플러그인·job 유형·이력 번호·사용자·자격증명·노드·assignedNode·용량을 집계하고, 선택 시 자격증명 해시도 뽑음 |
| `server/01-install.sh` | 고정 uid/gid → java-21-openjdk → rpm-stable 저장소·키 → `jenkins-2.580.2` → disable → override → fstab(선택) |
| `server/02-copy-home.sh` | [승인] 루트 기준 제외 목록으로 rsync하고 종료 코드 0을 확인함. plugins·nodes는 `ref/`로 복사함 |
| `server/03-plugins.sh` | plugins.txt 생성(.disabled 제외) → 업데이트 센터에 없는 이름이면 중단(제외 목록 필요) → PIMT 2.16.0으로 받음 → 홈 plugins/ 교체 → `plugins-lock-<env>.txt` 기록 |
| `server/04-first-start.sh` | prepare-home → 아웃바운드 실제 접속 시험 → 백업 → [승인] → 기동 → 저널·failedPlugins·Old Data 검토 → 기준점 백업 |
| `server/05-verify.sh` | 소스와 비교: item·유형·이력 번호, 뷰·사용자, 자격증명 해시, 비밀번호 로그인, 시험 빌드 |
| `server/06-cutover.sh` | [승인] 소스 quietDown·진행 중 빌드 종료 대기(선택) → 백업 → 최종 rsync → 격리 → 기동·검토 → 재적용 Groovy → URL → 05 → 빌드 대기 해제 → 수동 작업 목록 출력 |
| `local-test/` | 소스·대상 Dockerfile, 시드(사용자 2·자격증명 2·노드 1·job 6·폴더 1·뷰), 구버전 플러그인 선별기, 격리(nft), `run-all.sh` |

## 로컬 검증 결과 (`local-test/run-all.sh`, 최종 코드 기준 `local-test/work/run-all-20261117-174254.log`)
| 항목 | 결과 | 근거 |
|---|---|---|
| systemd PID 1 (Rocky 9.5 컨테이너) | PASS | running |
| 시작 시 대상 아웃바운드 열림(설치용) | PASS | pkg.jenkins.io 200 |
| 00-preflight | PASS | rc=0 |
| 01-install | PASS | rc=0 |
| 01-install 재실행(건너뜀) | PASS | rc=0 |
| 01 재실행 시 설치 건너뜀 | PASS | - |
| uid 1500·jenkins-2.580.2·disabled | PASS | uid=1500(jenkins) gid=1500(jenkins) groups=1500(jenkins) jenkins-2.580.2-1.noarch |
| 02 승인 거부(n) → 중단 | PASS | rc=3 |
| 02 승인(y) → 홈 복사 | PASS | rc=0 |
| 02 제외(plugins·nodes·workspace)·secrets 복사 | PASS | 68 ref files |
| 03-plugins | PASS | rc=0 |
| 03-plugins 재실행(같은 목록 → 건너뜀) | PASS | rc=0 |
| 04 아웃바운드 열린 상태 → 중단 | PASS | rc=1 |
| 04-first-start (격리 후) | PASS | rc=0 |
| 04 재실행(건너뜀) | PASS | rc=0 |
| quiet down 중 타이머 빌드 미시작 | PASS | next 34→34, queue=[pipeline-timer] |
| dispatcher가 대기 해제 중 다른 job 차단 | PASS | WHY=blocked-by-test NEXT=34->34 |
| 05-verify | PASS | rc=0 |
| 05-verify 재실행 | PASS | rc=0 |
| 06-cutover | PASS | rc=0 |
| 최종 rsync가 대상 전용 설정을 덮어씀 → 재적용됨 | PASS | MSG=AWS 이관 완료 (local)/QUIET=false/NEXT=9/URL=http://localhost:18090//EXEC=0 |
| 최종 rsync로 소스 새 빌드 반영 | PASS | next=9 |
| 컷오버 후 빌드 대기 해제 | PASS | - |
| Jenkins Location URL 변경 | PASS | - |
| quiet-down 스크립트 삭제 | PASS | - |
| 온프레미스(소스) quietDown 상태 유지 | PASS | - |
| 06 재실행(건너뜀) | PASS | rc=0 |
| 호스트 18090 → 새 Jenkins 로그인 화면 | PASS | - |


컷오버 뒤 05를 다시 실행한 경우를 따로 확인함(빌드 대기가 풀린 상태에서 시험 빌드만 하고 대기·큐는 건드리지 않음): PASS

시험 데이터: 2.346.3에 2022-08 이전 플러그인 62개를 넣음(WAR 분리 플러그인 포함 67개, timestamper는 .disabled, ace-editor는 업데이트 센터에서 삭제된 플러그인). 대상은 PIMT로 84개를 받았고 로드 실패 0건, Old Data 0건이었음. 단계별 소요 시간은 01 약 45초, 02 2초, 03 28초, 04 52초, 06 29초(홈 약 0.5MB)임.

## 가이드와 다르게 한 점
| 항목 | 가이드 | 스크립트 | 이유 |
|---|---|---|---|
| rsync 제외 | `--exclude 'plugins/'` 등 경로 고정 없음 | `/plugins/`처럼 루트 기준으로 고정. `.cache/`·`.java/`·`queue.xml.bak`·quiet-down 스크립트도 제외 | 경로를 고정하지 않으면 `jobs/plugins`처럼 이름이 같은 job까지 빠짐 |
| 시험 빌드 | 큐를 비운 뒤 대기를 해제 | 큐 비우기 + 임시 QueueTaskDispatcher(시험 job만 허용) + **빌드가 끝날 때까지** 대기 해제 | 빌드 대기 중에는 실행 중인 Pipeline도 `Pausing (Preparing for shutdown)`에서 멈춤(로컬 확인). 대기를 오래 풀어 두면 타이머 job이 실제로 돌았음(로컬에서 1회 발생) → dispatcher로 막음 |
| 백업 | EBS 스냅샷 | 기본은 홈 tar(600 권한). `SNAPSHOT_CMD`를 주면 스냅샷 명령 사용 | 로컬에 EBS 없음 |
| 아웃바운드 차단 | 보안 그룹 수동 | 04가 `ISOLATION_PROBE_URLS`에 실제로 접속해 보고, 열려 있으면 중단 | 사람이 빠뜨리는 것을 막기 위함 |
| 재적용 | 최종 rsync 뒤 Groovy/JCasC 재적용 | `REAPPLY_GROOVY_DIR/*.groovy`를 스크립트 콘솔 API로 실행 | init.groovy.d에 넣으면 실행 결과를 확인할 수 없고 남은 파일도 치워야 함 |
| 업데이트 센터에 없는 플러그인 | 대체 방법을 정함 | `PLUGINS_EXCLUDE_FILE`에 없으면 03이 중단됨 | 판단 없이 빠지는 것을 막기 위함 |
| 버전 고정 | 패키지 버전 지정 | 설치 후 jenkins.repo에 `excludepkgs=jenkins`를 넣음 | `dnf update`로 코어가 올라가는 것을 막기 위함 |
| JAVA 지정 | 언급 없음 | override에 `JENKINS_JAVA_CMD`·`JAVA_HOME`=jre-21 지정 | maven 등을 설치하면 기본 java가 17로 바뀔 수 있음(가이드 4.3) |
| 사용자 수 비교 | - | `User.getAll()`에서 SYSTEM·unknown·anonymous 제외 | 2.580은 SYSTEM을 사용자로 셈(로컬 확인) |

## 로컬에서 찾아 고친 문제
- 승인 입력이 사라짐: `ssh`가 표준입력을 읽어 y/n을 먹어 버림 → 입력이 필요 없는 ssh 호출에 `< /dev/null`을 붙임
- `grep`에 일치하는 줄이 없어 pipefail로 중단됨(06 one-off 실행기, 05 로그 출력) → `|| true`로 감쌈
- Rocky 최소 이미지에 `cmp`·`diff`가 없음 → bash 비교와 `comm`(coreutils)으로 바꿈
- env 파일의 `<자리표시자>`를 bash가 리다이렉션으로 해석함 → 따옴표로 감싸고, 값이 그대로 남아 있으면 `require_vars`가 중단시킴
- 컷오버 뒤 05를 다시 실행하면 빌드 대기가 다시 걸림 → 처음 상태를 보존하도록 고침
- 시험 하네스: 멈춘 줄 알았던 이전 run-all이 계속 돌면서 새 컨테이너에 격리를 걸어 dnf가 막힘 → lock을 추가하고, 시작할 때 격리 해제와 아웃바운드를 확인함

## 시험하지 않은 것 / 서버 적용 시 남은 위험
- **EBS·fstab·RequiresMountsFor 실제 동작**: 컨테이너라 `REQUIRE_HOME_MOUNT=0`, `HOME_FS_LABEL=` 빈 값으로 실행함. EC2에서 볼륨 레이블·`findmnt`를 처음 확인해야 함
- **SNAPSHOT_CMD**: AWS CLI 명령을 시험하지 않음. 스냅샷 완료 대기까지 넣어야 함
- **SRC_RUN_AS(sudo 경유 읽기)**: 로컬은 ssh 계정이 실행 계정(tomcat)이었음. 원격 sudoers에 `rsync`·`bash` 허용이 필요하고, sudo 경로는 시험하지 않음
- **보안 그룹**: 로컬은 nftables로 흉내만 냄. 04의 접속 시험 URL에 GitLab·Nexus 주소를 추가해야 함
- **빌드 에이전트(8장)·GitLab 웹훅·LDAP/AD·HTTPS**: 스크립트 범위 밖이라 06 체크리스트로만 남김. Freestyle·Maven 유형 시험 빌드는 실행기 0이라 에이전트를 연결한 뒤에만 가능함(로컬 시험 빌드는 `agent none` Pipeline만)
- **시험 빌드 중 대기 해제**: dispatcher가 새로 큐에 들어오는 빌드는 막지만, 복사 시점에 재개된 Pipeline의 `node` 밖 단계는 해제 시간 동안 진행될 수 있음 → `VERIFY_BUILD_JOBS`는 짧은 job만 쓰고, 배포 job은 넣지 말 것
- **대용량 홈**: 시험 홈은 1MB 미만임. 실제 전송·tar 시간과 디스크(백업 3개분)는 리허설에서 재야 함. tar 백업은 홈 크기 × 3 정도 공간이 필요함
- **plugins-lock 재사용**: dev lock으로 stg·prod를 설치하는 경로(`PLUGINS_LOCK_FILE`)는 시험하지 않음
- **Rocky 9.5 고정 여부**: 이미지 기본 저장소가 9 최신(9.7 계열 패키지)을 받음. AMI에서 마이너 버전 고정이 필요하면 별도로 설정해야 함
- 업데이트 센터 계층은 2.516.3 미만을 지원하지 않음 → 소스의 구버전 플러그인을 다시 받을 수 없으므로 참고용 `ref/plugins`를 보관해야 함

## 남겨 둔 상태 (마스터 확인용)
- 컨테이너 `mig-jenkins-src`(:18080/jenkins, 컷오버 결과로 quietDown 상태), `mig-jenkins-tgt`(:18090, 컷오버 완료·대기 해제), 네트워크 `mig-jenkins-net`
- 대상 로그: `/var/log/jenkins-migration/`(stages.log, *-review.txt, *-verify.txt), 산출물: `/data/jenkins-migration/ref/`(preflight, plugins.txt, plugins-lock-local.txt)
- 시험 계정 비밀번호: `local-test/work/test-secrets.env`(무작위 생성, 로컬 전용)
