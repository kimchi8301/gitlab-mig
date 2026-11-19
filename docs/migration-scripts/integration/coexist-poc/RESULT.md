# Jenkins 1대 + GitLab 2개 공존 PoC 결과

- 시험일: 2026-11-19 (로컬 Docker)
- 구성: 구 Jenkins `mig-jenkins-src`(Tomcat, 2.346.3, Java 11) + 구 GitLab `gitlab-source`(CE 17.1.2) + 신 GitLab `gitlab-target`(EE 19.5.4)
- 결론: **가능함.** connection 2개(old/new)는 각자 API 토큰으로 동시에 동작합니다. job마다 소스 GitLab·checkout 자격증명·connection을 따로 지정할 수 있습니다. 웨이브 전환은 job 설정 3곳(URL, credentialsId, connection)만 바꾸면 되고, 빌드 번호와 이력이 그대로 이어집니다.
- 큰 위험 1개: 저장소 URL과 connection이 서로 다른 GitLab을 가리켜도 빌드가 성공합니다. 이때 커밋 상태(commit status)가 아무 데도 안 남거나 **엉뚱한 GitLab에 조용히 기록**됩니다. 오류 메시지는 없습니다 (6번 항목).
- 최종 실행: `logs/run-20261119-092413.log`. 결과표는 `logs/results.tsv`로, PASS 18건과 INFO 2건이며 FAIL은 없습니다.
- 같은 결과를 앞선 두 번의 전체 실행(`logs/run-20261119-090044.log`, `logs/run-20261119-090801.log`)에서도 얻었습니다. 다시 실행해도 안전합니다.
- 최종 실행에서는 커밋 상태 이름에 빌드 번호를 넣었습니다(`jenkins/<job>#<번호>`). 그래서 이전 실행이 남긴 상태와 섞이지 않습니다.
- 시험 범위는 **인라인 Pipeline job + JGit checkout**입니다. Freestyle, Pipeline from SCM(Jenkinsfile), Multibranch는 시험하지 않았습니다.

## 사용한 플러그인 버전

| 플러그인 | 버전 | 요구 코어 | 비고 |
|---|---|---|---|
| gitlab-plugin | **1.5.36** (2022-10-06) | 2.289.3 | updates.jenkins.io 공식 hpi, sha256 `vS8zVk0B…62yg=` 일치 |
| jersey2-api | 2.36-2 | 2.263.1 | gitlab-plugin의 의존성 중 유일하게 없던 것. sha256 일치 |
| (기존) git / git-client / credentials | 4.11.5 / 3.11.2 / 1143.vb_e8b_b_ceee347 | | 손대지 않음 |

버전을 고른 근거는 `plugin-versions.json`입니다.
- 코어 2.346.3에서 설치되는 최신판은 1.6.0(요구 코어 2.346.3)입니다. 하지만 1.6.0은 git 4.13.0, git-client 3.13.0, jackson2-api 2.13.4.x 이상을 요구합니다. 그러면 기존 플러그인을 올려야 합니다.
- 1.5.36은 **기존 플러그인을 하나도 올리지 않고** 설치되는 최신판입니다.
- 다만 1.5.36에는 아직 고쳐지지 않은 보안 경고가 3건 있습니다 (update-center.json 기준, 아래 운영 주의 1).
- 이 Jenkins 자체의 update center(Default 사이트)도 gitlab-plugin을 1.9.13(요구 코어 2.516.3, `isForNewerHudson=true`)으로만 보여 줍니다. Script Console로 확인했습니다. 플러그인 관리자 UI로는 호환 버전을 설치할 수 없으므로, hpi를 직접 올려야 합니다.

설치 방법은 이렇습니다.
1. hpi를 호스트에서 내려받아 sha256을 확인합니다.
2. `POST /pluginManager/uploadPlugin`으로 올립니다.
3. **재시작 없이 동적 로드**됩니다. Tomcat 환경에서도 확인했습니다.

2.346의 `doUploadPlugin`은 폼 필드 2개(`file`, `pluginUrl`)를 기대합니다. `file` 하나만 보내면 HTTP 500(IndexOutOfBoundsException)이 납니다.

## 항목별 결과

| # | 항목 | 판정 | 근거 (최종 실행) |
|---|---|---|---|
| 1 | gitlab-plugin 설치 + connection 2개 Test Connection | **PASS** | old(`http://gitlab-source`, `coexist-old-gitlab-api`) → `Success`. new(`http://gitlab-target`, `coexist-new-gitlab-api`) → `Success`. UI의 Test Connection과 같은 descriptor 메서드(`GitLabConnection/testConnection`)를 호출함 |
| 2 | checkout 자격증명 GitLab별 분리 + 도메인 호스트 제한 | **PASS** | 자격증명 도메인 2개: `coexist-old-gitlab`(host=gitlab-source), `coexist-new-gitlab`(host=gitlab-target). 각 도메인에 API 토큰 1개와 checkout용 사용자/비밀번호(read_repository PAT) 1개. 저장소 URL로 조회하면 그 호스트의 자격증명만 나옴. 음성 시험 ① new URL + old API 토큰 → Test Connection이 `HTTP 500: IllegalStateException: No credentials found for credentialsId: coexist-old-gitlab-api`. 음성 시험 ② new 저장소 + old checkout 자격증명(`coexist-wrongcred` #3) → `Warning: CredentialId "coexist-old-gitlab-checkout" could not be found.` 후 인증 실패로 빌드 FAILURE |
| 3 | job A(old)·job B(new) Pipeline 빌드 → 맞는 저장소 내용 | **PASS** | `coexist-job-a` #9: `marker=SOURCE=old gitlab-source 17.1.2`, 커밋 = gitlab-source main. `coexist-job-b` #7: `SOURCE=new gitlab-target 19.5.4`, 커밋 = gitlab-target main. 수동 빌드의 커밋 상태도 각자 맞는 GitLab에 `success`로 남음. 다른 쪽에는 그 커밋이 없음(404) |
| 4 | 웨이브 전환: job A의 URL·자격증명·connection만 new로 | **PASS** | 전환 후 #11은 `SOURCE=new …`이고 #10 바로 다음 번호. 빌드 목록 [1..10] → [1..11]. 전환 전 #9 콘솔(`SOURCE=old`)도 그대로 남음. new GitLab에 상태 `success`. 웹훅도 new 저장소로 옮긴 뒤 new에 push하면 A(#12)·B(#9) 둘 다 트리거되고 둘 다 new에 상태를 남김 |
| 5 | 웹훅(push) → 해당 job만, secret token, 커밋 상태 | **PASS** | old 저장소에 push → `coexist-job-a` #10만 빌드됨(B 번호 변화 없음). 원인 `Started by GitLab push by Administrator`. `gitlabSourceRepoHttpUrl=http://gitlab-source/...`. 상태는 gitlab-source에 `success`. new에 push → `coexist-job-b` #8만 빌드되고 상태는 gitlab-target에 기록됨. secret 음성 시험: 다른 job의 토큰, 토큰 없음, 틀린 토큰 모두 `HTTP 401`이었고 빌드되지 않음 |
| 6a | 잘못된 조합: new 저장소 + connection old (new에만 있는 SHA) | INFO | 빌드 SUCCESS. 커밋 상태가 **어디에도 안 남음**. 콘솔에 경고도 없음 |
| 6b | 같은 조합, 양쪽 GitLab에 같은 SHA가 있는 경우 | INFO (위험) | 빌드 SUCCESS. 상태(`jenkins/coexist-mismatch-shared#3`)가 **old GitLab의 `mig-coexist/app`에 `success`로 기록**되고 new에는 없음. 실제 이관에서는 저장소를 미러하므로 SHA가 같음. 이게 가장 현실적인 경우임 |

### 6번 증상의 원인 (플러그인 소스로 확인)

`CommitStatusUpdater` (gitlab-plugin-1.5.36 태그)의 동작입니다.
- 상태를 보낼 GitLab은 **job의 connection 하나로만** 정합니다.
- 프로젝트는 다음 두 경로로 찾습니다.
  - 수동 빌드: checkout 원격 URL의 경로(`mig-coexist/app`)
  - 웹훅 빌드: 웹훅 payload의 **project id**
- `existsCommit()`가 거짓이면 상태 기록을 오류 없이 건너뜁니다. 그래서 6a는 조용히 누락되고, 6b는 같은 경로의 다른 GitLab 프로젝트에 기록됩니다.
- 웹훅으로 트리거된 잘못된 조합에서는 신 GitLab의 project id를 구 GitLab에서 그대로 쓰게 됩니다. 그러면 **번호만 같은 무관한 프로젝트**에 상태가 갈 수 있습니다. 다른 프로젝트를 건드리지 않으려고 이 경우는 실행하지 않았습니다. 소스에서 추론한 내용입니다.

## 재현

```bash
# Windows Git Bash. Docker와 위 컨테이너 3개 실행 중이어야 함. 10~15분 걸림
cd /c/00.project/KTG/migration-scripts/integration/coexist-poc
bash run-coexist-poc.sh            # 끝나면 logs/results.tsv, logs/run-<시각>.log, logs/console-<job>-<번호>.txt
```

스크립트는 시험 순서를 1 → 2 → 3 → 5 → 6 → 4로 돌립니다. 웹훅 시험(5)은 job A가 old일 때 해야 해서 웨이브 전환(4)을 마지막에 둡니다.

다시 실행하면 job A가 old 설정으로 되돌아갑니다(롤백). 빌드 번호는 계속 이어집니다.

개별로 확인할 때 쓰는 명령입니다. 토큰은 표준입력으로만 넘깁니다.
```bash
export MSYS_NO_PATHCONV=1; JT=$(docker exec mig-jenkins-src cat /tmp/seed-admin-token)
# job 빌드 이력과 콘솔
printf 'user = "admin:%s"\n' "$JT" | curl -sS -K - "http://localhost:18080/jenkins/job/coexist-job-a/api/json?tree=builds[number,result]"
printf 'user = "admin:%s"\n' "$JT" | curl -sS -K - "http://localhost:18080/jenkins/job/coexist-job-a/11/consoleText" | grep ^POC_
# 커밋 상태 (만료 1일 PAT를 따로 발급해 넣고, 다 쓰면 폐기)
printf 'header = "PRIVATE-TOKEN: %s"\n' "$PAT" | curl -sS -K - "http://localhost:8081/api/v4/projects/mig-coexist%2Fapp/repository/commits/<sha>/statuses"
```

## 실행 중 일시 변경과 원복 (모두 EXIT trap에서 처리, 확인 완료)

| 대상 | 변경 | 원복 확인 |
|---|---|---|
| Docker 네트워크 | `mig-jenkins-src`를 `gitlab-dx_dx`에 추가 연결 | 분리됨. 남은 네트워크는 `mig-jenkins-net` 하나 |
| Jenkins quietDown | 원래 `true` → `cancelQuietDown` | `quietDown` 복원, `quietingDown=true` |
| Jenkins 루트 URL | 원래 미설정(null) → `http://localhost:18080/jenkins/`(커밋 상태의 target_url용, 미리 설정함) | null로 되돌림 |
| GitLab PAT | 실행마다 GitLab별 3개 발급: `coexist-poc-work`(api), `coexist-poc-jenkins-api`(api), `coexist-poc-jenkins-checkout`(read_repository). 만료 1일 | 양쪽 모두 `coexist-poc-*` 미폐기 0건. gitlab-target에는 UTC 자정을 넘겨 만료됐지만 폐기 표시가 없던 3건이 있어 수동으로 폐기함. 정리 로직도 '미폐기 전부'를 폐기하도록 고침 |
| GitLab 웹훅 | `mig-coexist/app`에 project hook 생성 | 삭제됨 (양쪽 0개) |
| GitLab 아웃바운드 허용목록 | 두 GitLab 모두 이미 `allow_local_requests_from_web_hooks_and_services=true`라서 **바꾸지 않음** | 해당 없음 (초기 실패 실행에서 잠깐 추가했다가 원복함, 현재 빈 목록) |

시험 창(quietDown 해제 동안)에 대기 중이던 기존 `pipeline-timer`가 실행됐습니다. 여러 차례 실행하는 동안 마지막 빌드 번호가 #4에서 #12로 올라갔습니다. 다른 기존 job은 실행되지 않았습니다.

## 남겨 둔 것

- **GitLab 두 곳 모두**: 그룹 `mig-coexist`(private)와 프로젝트 `mig-coexist/app`.
  - ID: old는 group 143 / project 48, new는 group 171 / project 56.
  - 브랜치 `shared`: 공통 기준 커밋 `406dbedc2220`, 양쪽 SHA 동일.
  - 브랜치 `main`: marker 커밋(old `52bad678…`, new `7dccc2da…`) 위에 웹훅 시험 커밋이 쌓여 있음.
  - `jenkins/coexist-*` 커밋 상태가 남아 있음.
- **Jenkins `mig-jenkins-src`**:
  - 플러그인 gitlab-plugin 1.5.36과 jersey2-api 2.36-2.
  - Git 도구 `jgit`.
  - GitLab connection `old`, `new`. 처음 설정할 때 이미 이름 없는 빈 connection 1개가 있었고, 그대로 둠. 출처는 확인하지 않았고, 플러그인 기본값으로 추정함.
  - 자격증명 도메인 `coexist-old-gitlab`, `coexist-new-gitlab`과 그 안의 자격증명 4개. 토큰은 이미 폐기돼 쓸 수 없음.
  - job 5개: `coexist-job-a`, `coexist-job-b`, `coexist-mismatch`, `coexist-mismatch-shared`, `coexist-wrongcred`.
- 지우려면 Jenkins에서 위 job·도메인·connection과 두 플러그인을 지우면 됩니다. GitLab에서는 그룹 `mig-coexist`를 지우면 됩니다.

## 운영 적용 시 주의점

1. **플러그인 보안**: 1.5.36에는 고쳐지지 않은 경고가 3건 있습니다.
   - SECURITY-3260: 자격증명 ID 열거 (1.9.7부터 해결)
   - SECURITY-4097: SSRF (1.9.13까지 해당. 경고 패턴 기준으로 1.9.14부터 해결)
   - SECURITY-3851: 캐시 혼동 (1.0~1.9.x 전부와 1.2148·1.2149 해당, 1.2150.x부터 해결)
   - 1.6.0도 세 경고에 그대로 해당합니다. 즉 **코어 2.346.3에 설치할 수 있는 버전 중 이 경고를 해소하는 것은 없습니다.** 해소하려면 코어를 업그레이드해야 합니다.
   - 공존 기간이 길면 이 위험을 받아들일지 먼저 결정해야 합니다. 아니면 코어를 먼저 올려야 합니다.
2. **connection과 저장소 URL은 반드시 함께 바꿔야 합니다** (6번). 어긋나도 빌드는 성공하고, 상태가 누락되거나 엉뚱한 GitLab에 기록됩니다. 대책은 다음과 같습니다.
   - 전환 스크립트로 세 값(URL, credentialsId, connection)을 한 번에 바꿉니다.
   - 전환 뒤에 "job의 connection URL 호스트 = SCM URL 호스트"를 일괄 점검합니다 (Script Console로 전 job 조회).
   - 웹훅이 트리거한 빌드는 payload의 project id를 쓰므로 무관한 프로젝트에 기록될 수 있습니다.
3. **자격증명 도메인(호스트 제한)은 효과가 있습니다**. 잘못된 조합의 checkout은 바로 실패합니다. 단, 잘못된 API 토큰으로 Test Connection을 하면 깔끔한 오류 메시지 대신 HTTP 500(Oops 화면)이 나옵니다. 도메인의 호스트명은 Jenkins가 실제로 쓰는 URL 호스트(`gitlab-source` 같은 이름이나 FQDN)와 정확히 같아야 합니다.
4. **웹훅은 저장소가 아니라 URL로 job을 고릅니다** (`/project/<job 경로>`). job을 가르는 것은 job별 secret token뿐입니다. 웨이브 전환 때는 순서를 지킵니다.
   1. 구 GitLab 프로젝트의 훅을 **지웁니다**. 남겨 두면 구 GitLab에 push할 때 job이 신 저장소를 빌드합니다 (소스 동작으로 추론, 시험하지 않음).
   2. 신 GitLab 프로젝트에 같은 URL과 토큰으로 훅을 만듭니다.
5. **GitLab의 로컬망 요청 허용**: 시험 GitLab 두 곳은 이미 허용돼 있었습니다. 운영에서는 기본값이 차단입니다. 신 GitLab 19.x에서 Jenkins 주소를 '아웃바운드 허용목록'에 넣는 것만으로 충분한지는 이번에 시험하지 못했습니다.
6. **토큰 권한**:
   - 커밋 상태를 쓰려면 connection 토큰에 `api` 범위가 필요합니다. checkout은 `read_repository`면 됩니다.
   - 이번에는 root PAT를 썼습니다. 운영에서는 GitLab별 봇 계정 또는 그룹 액세스 토큰을 쓰고, 만료 주기를 관리해야 합니다.
   - 신·구 GitLab의 토큰은 별개입니다. 신 GitLab으로 사용자나 토큰을 이관해도 Jenkins 자격증명은 새로 등록해야 합니다.
7. **git 실행 방식**: 시험 컨테이너에는 git CLI가 없습니다. 컨테이너를 고치지 않으려고 JGit(`gitTool: 'jgit'`)으로 checkout했습니다. 운영 Jenkins가 CLI git을 쓰면 다음 사항이 다를 수 있습니다.
   - 자격증명 전달 방식 (askpass 사용)
   - 오류 메시지
   - 원격 URL 정규화
8. **루트 URL**: 구 Jenkins는 루트 URL이 설정돼 있지 않았습니다. 이번에는 미리 임시 설정하고 시험했기 때문에, 설정이 없을 때 커밋 상태의 target_url이 어떻게 되는지는 시험하지 않았습니다. 운영에서는 루트 URL을 먼저 확인하고 설정해야 합니다.
9. **PAT 만료일**: `expires_at = 오늘 + 1일`은 UTC 날짜 기준입니다. KST 09:00(UTC 자정) 직전에 발급하면 몇 분 만에 만료됩니다. 실제로 그런 토큰 3건이 생겼습니다. 자동화에서는 +2일로 발급하고 끝나면 바로 폐기하는 편이 안전합니다.
10. **Windows curl.exe 한글 인자**: 명령줄 인자에 한글이 들어가면 GitLab API 요청이 깨졌습니다 (빈 응답). 스크립트는 API 인자에 ASCII만 씁니다.

권장안은 공존 기간 동안 gitlab-plugin 1.5.36과 자격증명 도메인을 쓰고, 세 값을 원자적으로 바꾸는 전환 스크립트를 함께 두는 것입니다.

가장 강한 반론은 이렇습니다. 1.5.36에는 고쳐지지 않은 SSRF 경고(SECURITY-4097)가 있고, 잘못된 조합이 조용히 성공합니다. 그래서 공존 기간이 길어질수록 코어와 플러그인을 먼저 올리거나, Jenkins를 GitLab별로 나누는 편이 운영 위험이 더 작을 수 있습니다.

## 산출물

- `run-coexist-poc.sh`: 재실행 가능한 PoC 스크립트. 비밀값은 메모리와 표준입력(curl `-K -`), 600 임시 파일로만 다룹니다. 명령줄 인자로는 넘기지 않습니다. 정리 단계에서 실제 토큰·secret 값이 로그나 작업 파일에 있는지 검사하고, 최종 실행 결과는 0건이었습니다.
- `logs/results.tsv`, `logs/run-*.log`, `logs/console-*.txt`: 최종 결과·실행 로그·빌드 콘솔. 비밀값 검사 결과 `glpat-` 0건, Jenkins 토큰 0건, 이번 실행의 토큰 값 0건
- `work/plugins/*.hpi`: 내려받은 공식 hpi (sha256 검증됨). `work/jobs-*.txt`: 기존 job 빌드 번호 전후
