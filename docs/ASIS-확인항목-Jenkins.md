# AS-IS Jenkins 확인 항목과 방안

> 대상: 온프레미스 Jenkins (2.346.x LTS 이하 추정, Tomcat 9.0.83 위에서 구동)
> 원칙: 파일 읽기와 화면 조회만 한다. 플러그인 설치·설정 저장·스크립트 콘솔 실행은 하지 않는다.
> 표기: 📄 공식 문서 확인(작업가이드 기준) / ⚠️ 미확인(현장에서 검증)

경로별 절차는 [Jenkins-마이그레이션-작업가이드.html](Jenkins-마이그레이션-작업가이드.html) 에 있다. 이 문서는 경로 A(홈 복사 후 EC2 에서 단계 업그레이드)와 B(신규 설치 + job 설정만 이전)를 고르는 데 필요한 값만 모은다.

---

## 1. 확인 항목

### 1.1 서버·버전

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| `JENKINS_HOME` | `ps -ef \| grep catalina` 의 `-DJENKINS_HOME`, Tomcat `bin/setenv.sh`, `conf/context.xml`, 없으면 실행 계정의 `~/.jenkins` 📄 | 아래 명령의 `$JH` 로 사용 |
| 정확한 버전 | `grep -m1 '<version>' $JH/config.xml` | 업그레이드 단계 수 결정. Tomcat 9 는 2.462.3 까지만 가능 📄 |
| Java | `ps` 출력의 java 경로, `<java> -version` | 최신 LTS 는 Java 21 또는 25 필요 📄 → EC2 에서 올림 |
| 컨텍스트 경로·URL | `$JH/jenkins.model.JenkinsLocationConfiguration.xml`, Tomcat `webapps/` | 새 서버에서 같은 경로를 쓸지 결정(웹훅·북마크 영향) |
| 홈 용량 | `du -sh $JH`, `du -sh $JH/jobs $JH/workspace $JH/plugins` | 전송 시간과 EBS 크기. `workspace` 는 복사에서 제외 가능 |
| 빌드 이력 비중 | `du -sh $JH/jobs/*/builds 2>/dev/null \| sort -h \| tail` | 이력이 대부분이면 보관 개수를 정한 뒤 옮김 |
| OS·디스크 | `cat /etc/os-release`, `df -h` | 디스크 풀 증상의 원인 위치 확인 |

### 1.2 플러그인

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| 목록·버전 | 아래 명령 | EC2 복사본에서 올릴 플러그인 목록 |
| 사내·직접 만든 것 | 목록 중 업데이트 센터에 없는 이름 | 소스가 없으면 경로 A 의 가장 큰 위험 → 대체 방법 먼저 결정 |
| 유지보수가 끊긴 것 | 플러그인 사이트에서 최종 릴리스 시기 확인 | javax → jakarta 전환(2.479 이상) 미대응이면 제거·대체 📄 |
| 비활성 플러그인 | `ls $JH/plugins/*.disabled` | 옮기지 않을 후보 |

```bash
for d in "$JH"/plugins/*/; do
  m="$d/META-INF/MANIFEST.MF"
  [ -f "$m" ] && printf '%s %s\n' \
    "$(grep -m1 '^Short-Name:' "$m" | cut -d' ' -f2 | tr -d '\r')" \
    "$(grep -m1 '^Plugin-Version:' "$m" | cut -d' ' -f2 | tr -d '\r')"
done | sort
```

### 1.3 job·빌드

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| job 수·유형 | 아래 명령 | 수십 개 이하면 경로 B 가 실패 지점이 적음 |
| Maven 프로젝트 유형 | 유형 집계의 `maven2-moduleset` | 빌드 JDK 제약이 있어 job 별 JDK 확인 필요 |
| 빌드 JDK·Maven·Gradle | `$JH/config.xml` 의 `<jdks>`, `$JH/hudson.tasks.Maven.xml`, `hudson.plugins.gradle.Gradle.xml` | 새 빌드 에이전트에 같은 도구 설치 |
| 주기 실행 | `grep -rl '<spec>' $JH/jobs --include=config.xml \| wc -l` | 복사본을 띄울 때 실제 배포가 돌지 않게 막을 대상 |
| 실행 위치 | job 설정의 `<assignedNode>` | 서비스 서버에서 빌드하는 job 식별 → 빌드 전용 에이전트로 옮길 대상 |
| 보관 정책 | job 설정의 `<logRotator>` 유무 | 없으면 디스크 풀의 원인 → 새 서버에서 보관 개수 설정 |

```bash
# 폴더 안의 job 까지 포함해 유형별 개수를 센다
find "$JH/jobs" -name config.xml -not -path '*/builds/*' \
  | while read -r f; do sed -n '2p' "$f" | sed -E 's/^<([^ >]+).*/\1/'; done | sort | uniq -c
```

첫 줄이 XML 선언이 아닌 파일은 유형이 잘못 나올 수 있다. ⚠️ 표본 몇 개를 열어 대조한다.

### 1.4 연동

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| GitLab 주소 | `grep -rhoE '(git@\|https?://)[^<" ]+' $JH/jobs --include=config.xml \| sed -E 's#(://\|@)([^/:]+).*#\2#' \| sort \| uniq -c` ⚠️ | 컷오버 때 바꿀 저장소 주소 형태(SSH/HTTP)와 개수 |
| GitLab 연결 설정 | `ls $JH/*gitlab*`, 시스템 설정 화면 | GitLab 플러그인을 쓰면 새 GitLab 토큰으로 재등록 |
| 웹훅(들어오는 쪽) | [GitLab 문서](ASIS-확인항목-GitLab.md) 스크립트의 "웹훅 대상 호스트별" | 새 Jenkins 주소로 target GitLab 에 훅 재등록 |
| Nexus 주소 | `grep -rl 'nexus' $JH/*.xml $JH/jobs --include=config.xml`, 빌드 계정의 `~/.m2/settings.xml`, Config File Provider 의 `$JH/org.jenkinsci.plugins.configfiles.GlobalConfigFiles.xml` | 컷오버 때 바꿀 URL 목록 → [Nexus 문서](ASIS-확인항목-Nexus.md) 1.4 |
| 배포 대상 | job 의 SSH·스크립트 단계, Publish Over SSH 설정 | 새 Jenkins·에이전트에서 대상 서버로 가는 방화벽 요청 |
| 알림 | 메일·메신저 설정 | 새 서버에서 SMTP·웹훅 경로 확인 |

### 1.5 인증·자격증명

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| 인증 방식 | `grep -A3 '<securityRealm' $JH/config.xml` | LDAP/AD 면 EC2 → AD 389/636 경로 필요. 바인드 비밀번호는 화면에 띄우지 않음 |
| 권한 방식 | `grep '<authorizationStrategy' $JH/config.xml` | Matrix·Role 이면 해당 플러그인 필수 |
| 자격증명 | `ls -l $JH/credentials.xml $JH/secrets/` (내용은 열지 않음) | 경로 A 는 `secrets/` 를 함께 복사해야 복호화됨. 경로 B 는 전부 다시 등록 |
| 사용자 수 | `ls $JH/users \| wc -l` | 내장 사용자 DB 면 경로 B 에서 계정 재생성 대상 |

### 1.6 에이전트

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| 수·이름 | `ls $JH/nodes` | 서비스 서버에 붙은 에이전트 목록 |
| 접속 방식 | 각 `nodes/<이름>/config.xml` 의 `<launcher class=…>` | SSH 면 새 Jenkins → 에이전트 22, 인바운드면 에이전트 → 새 Jenkins 포트 방화벽 |
| 에이전트 Java | 각 에이전트에서 `java -version` | 최신 LTS 는 에이전트도 Java 21 이상 필요 📄 → OS 가 설치 가능한지 확인 |
| 에이전트 디스크 | 각 에이전트 `df -h`, 워크스페이스·`.m2` 크기 | 디스크 풀 원인 확인, 빌드 분리 근거 |

---

## 2. 결과 기록

| 항목 | 값 |
|---|---|
| 버전 / Java / Tomcat | |
| `JENKINS_HOME` 경로 / 용량 (builds 비중) | |
| 플러그인 수 / 사내 플러그인 | |
| job 수 (Freestyle / Pipeline / Maven) | |
| 주기 실행 job 수 | |
| 보관 정책 없는 job 수 | |
| 인증 / 권한 방식 | |
| 에이전트 수 / 접속 방식 / Java | |
| GitLab·Nexus 주소 형태 | |
| 배포 대상 서버 | |

---

## 3. 결과에 따른 경로

| 확인 결과 | 방안 |
|---|---|
| job 이 많거나 빌드 이력·번호·자격증명을 유지해야 함 | 경로 A: 홈 복사 후 EC2 에서 단계 업그레이드 |
| job 이 수십 개 이하이고 구형 플러그인을 정리하고 싶음 | 경로 B: 최신 LTS 신규 설치 + job 설정만 이전 |
| 사내 플러그인이 있고 소스가 없음 | 경로 B 로 가면서 해당 기능을 파이프라인 스크립트로 대체 |
| 보관 정책 없는 job 이 다수 | 옮기기 전에 이력 보관 개수를 정하고, 넘는 이력은 복사에서 제외 |
| 서비스 서버에서 빌드하는 job | 빌드 전용 에이전트로 옮기고 산출물은 Nexus 에 보관 |

어느 경로든 AWS 에서는 Tomcat 을 쓰지 않고 OS 패키지(내장 Jetty)로 설치한다. 📄
가장 강한 반론: 경로 A 는 쓰지 않는 플러그인과 설정까지 그대로 가져와, Java 8 → 21 과 jakarta 전환이 겹치는 구간에서 구형 플러그인이 깨질 수 있다.

---

## 4. 미확인·주의

- ⚠️ 복사본을 EC2 에서 처음 띄울 때 주기 실행·웹훅으로 실제 배포가 돌 수 있음 → 띄우기 전에 트리거를 막는 방법을 정함(작업가이드 4.3)
- ⚠️ `credentials.xml`, `secrets/` 는 열람·복사 범위를 승인받고 다룸. 문서와 메신저에 내용을 남기지 않음
- ⚠️ 1.3·1.4 의 `grep`·`find` 명령은 현장 Jenkins 로 검증하지 않음 → 결과를 화면의 job 수와 대조
- ⚠️ 최신 LTS 의 최소 Remoting 버전과 EC2 OS 지원 등급은 설치 직전에 공식 문서로 다시 확인

## 참고 (공식 문서)

- [LTS Upgrade Guides](https://www.jenkins.io/doc/upgrade-guide/)
- [Servlet container support policy](https://www.jenkins.io/doc/book/platform-information/support-policy-servlet-containers/)
- [Java support policy](https://www.jenkins.io/doc/book/platform-information/support-policy-java/)
