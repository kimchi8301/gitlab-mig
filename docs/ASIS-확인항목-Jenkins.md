# AS-IS Jenkins 확인 항목과 방안

> 대상: 온프레미스 Jenkins (2.346.x LTS 이하 추정, Tomcat 9.0.83 위에서 구동)
> 원칙: 파일 읽기와 화면 조회만 한다. 플러그인 설치·설정 저장·스크립트 콘솔 실행은 하지 않는다.
> 표기: 📄 공식 문서 확인(작업가이드 기준) / ⚠️ 미확인(현장에서 검증)

절차는 [Jenkins-마이그레이션-작업가이드.html](Jenkins-마이그레이션-작업가이드.html) 에 있다. 이관 방식은 **경로 C(최신 LTS 신규 설치 + 홈의 설정·job·사용자·secrets 복사, 플러그인은 최신판으로 새로 받고 에이전트는 새로 구성)** 로 확정했다(2026-11-16). 이 문서는 그 작업에 필요한 값을 모은다.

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
| 목록·버전 | 아래 명령 | 새 서버에서 최신판으로 받을 플러그인 목록(plugins.txt) |
| 사내·직접 만든 것 | 목록 중 업데이트 센터에 없는 이름 | 업데이트 센터에서 새로 받을 수 없음 → 경로 C 의 가장 큰 위험. 대체 방법 먼저 결정 |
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
| job 수·유형 | 아래 명령 | 유형별 검증 표본 선정 |
| Maven 프로젝트 유형 | 유형 집계의 `maven2-moduleset`, 각 job 의 `<jdk>` | JDK 8·11 로 빌드하는 job 은 2.580.2 에서 실패(로컬 시험) → Freestyle·Pipeline 전환 대상. JDK 17 이상은 동작 |
| 빌드 JDK·Maven·Gradle | `$JH/config.xml` 의 `<jdks>`, `$JH/hudson.tasks.Maven.xml`, `hudson.plugins.gradle.Gradle.xml` | 새 빌드 에이전트에 같은 도구 설치 |
| 주기 실행 | `grep -rl '<spec>' $JH/jobs --include=config.xml \| wc -l` | 복사본을 띄울 때 실제 배포가 돌지 않게 막을 대상 |
| 실행 위치 | job 설정의 `<assignedNode>` | 서비스 서버에서 빌드하는 job 식별 → 새 빌드 에이전트 라벨 매핑표 작성 대상 |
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
| GitLab 연결 설정 | `ls $JH/*gitlab*`, 시스템 설정 화면, `grep useAuthenticatedEndpoint $JH/com.dabsquared.gitlabjenkins.connection.GitLabConnectionConfig.xml` | GitLab 플러그인을 쓰면 새 GitLab 토큰(`api` 범위)으로 재등록 |
| 웹훅 비밀 토큰 | `grep -l '<secretToken>' $JH/jobs/*/config.xml \| wc -l` | 토큰 없이 `useAuthenticatedEndpoint` 가 true 면 웹훅이 403(로컬 시험) → 컷오버 때 토큰을 job·GitLab 훅에 함께 넣음 |
| 웹훅(들어오는 쪽) | [GitLab 문서](ASIS-확인항목-GitLab.md) 스크립트의 "웹훅 대상 호스트별" | 새 Jenkins 주소로 target GitLab 에 훅 재등록 |
| Nexus 주소 | `grep -rhoE 'https?://[^<" ]*nexus[^<" ]*' $JH/*.xml $JH/jobs --include=config.xml \| sort \| uniq -c` ⚠️, 빌드 계정의 `~/.m2/settings.xml`, Config File Provider 의 `$JH/org.jenkinsci.plugins.configfiles.GlobalConfigFiles.xml` | 컷오버 때 바꿀 URL 목록 → [Nexus 문서](ASIS-확인항목-Nexus.md) 1.4 |
| 배포 대상 | job 의 SSH·스크립트 단계, Publish Over SSH 설정 | 새 Jenkins·에이전트에서 대상 서버로 가는 방화벽 요청 |
| 알림 | 메일·메신저 설정 | 새 서버에서 SMTP·웹훅 경로 확인 |

### 1.5 인증·자격증명

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| 인증 방식 | `grep -A3 '<securityRealm' $JH/config.xml` | LDAP/AD 면 EC2 → AD 389/636 경로 필요. 바인드 비밀번호는 화면에 띄우지 않음 |
| 권한 방식 | `grep '<authorizationStrategy' $JH/config.xml` | Matrix·Role 이면 해당 플러그인 필수 |
| 자격증명 | `ls -l $JH/credentials.xml $JH/secrets/` (내용은 열지 않음) | `secrets/` 를 함께 복사해야 복호화됨 |
| 사용자 수 | `ls $JH/users \| wc -l` | `users/` 를 복사해 유지. 2.516 비밀번호 처리 변경 영향은 로그인으로 검증 |

### 1.6 에이전트

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| 수·이름 | `ls $JH/nodes` | 서비스 서버에 붙은 에이전트 목록. 새 서버로 옮기지 않고 라벨만 참고 |
| 접속 방식 | 각 `nodes/<이름>/config.xml` 의 `<launcher class=…>` | SSH 면 새 Jenkins → 에이전트 22, 인바운드면 에이전트 → 새 Jenkins 포트 방화벽 |
| 에이전트 Java | 각 에이전트에서 `java -version` | 최신 LTS 는 에이전트도 Java 21 이상 필요 📄 → 기존 에이전트는 옮기지 않고 빌드 전용 EC2 에이전트를 새로 만듦 |
| 에이전트 디스크 | 각 에이전트 `df -h`, 워크스페이스·`.m2` 크기 | 디스크 풀 원인 확인, 빌드 분리 근거 |

### 1.7 화면 접속 없이 서버 셸에서 확인

사이트 주소나 관리자 계정이 없어도 파일·프로세스·로그로 확인할 수 있는 것들이다. 전부 읽기 전용이며 ⚠️ 현장 Jenkins 로 검증하지 않았다.
먼저 경로 두 개를 잡는다.

```bash
ps -ef | grep [c]atalina        # 실행 계정, java 경로, -Dcatalina.base, -DJENKINS_HOME, JVM 옵션
CB=<-Dcatalina.base 값>          # Tomcat 경로
JH=<JENKINS_HOME>               # 1.1 의 순서로 찾은 값
```

**접속 주소 찾기**

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| Tomcat 포트 | `grep -n '<Connector' $CB/conf/server.xml`, `sudo ss -lntp \| grep java` | HTTP 포트(기본 8080)와 AJP 사용 여부. AJP 면 앞단에 Apache 가 있음 |
| 컨텍스트 경로 | `ls $CB/webapps`, `ls $CB/conf/Catalina/localhost` | `jenkins.war` 면 `/jenkins`, `ROOT.war` 면 `/` |
| Jenkins 가 아는 자기 주소 | `grep -o '<jenkinsUrl>[^<]*' $JH/jenkins.model.JenkinsLocationConfiguration.xml` | 사용자·웹훅이 쓰는 주소. 가장 확실함 |
| 로컬 응답·버전 | `curl -sI http://localhost:<포트>/<컨텍스트>/login \| grep -iE 'HTTP/\|X-Jenkins'` | `X-Jenkins` 헤더가 정확한 버전 |
| 앞단 프록시 | `sudo nginx -T 2>/dev/null \| grep -E 'server_name\|proxy_pass'`, `grep -rE 'ServerName\|ProxyPass\|JkMount' /etc/httpd /etc/apache2 2>/dev/null` | 도메인과 HTTPS 종단 위치 → 새 서버의 프록시·인증서 준비 |
| 서버 주소 | `hostname -f`, `ip -4 addr` | `http://<IP>:<포트>/<컨텍스트>/` 로 사내 PC 에서 접속 시도 |

**Tomcat·JVM**

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| Tomcat 버전 | `$CB/bin/version.sh` (없으면 `CATALINA_HOME/bin`) | 9.0.83 확인. AWS 에서는 Tomcat 을 쓰지 않으므로 설정 이전 대상만 추림 |
| war 버전 | `unzip -p $CB/webapps/jenkins.war META-INF/MANIFEST.MF \| grep Jenkins-Version` | `config.xml` 의 버전과 다르면 war 만 바꾼 이력이 있음 |
| JVM 옵션 | `cat $CB/bin/setenv.sh`, `ps` 출력의 `-Xmx`, `-D…` | 힙 크기 → EC2 사양. `-Dhudson.…`·`-Djenkins.…` 옵션은 새 서버에 옮길 대상 |
| 같은 Tomcat 의 다른 앱 | `ls $CB/webapps` | 다른 war 가 함께 있으면 그 앱의 이전 계획이 따로 필요 |
| JNDI·컨텍스트 설정 | `cat $CB/conf/context.xml $CB/conf/Catalina/localhost/*.xml 2>/dev/null` | `JENKINS_HOME` 을 여기서 주는 경우가 있음 📄 |
| 기동 방식 | `systemctl cat tomcat 2>/dev/null`, `ls /etc/init.d \| grep -i tomcat` | 정지·재기동 절차와 실행 계정 |
| 가동 기간 | `ps -o lstart= -p <PID>` | 마지막 재기동 시점 |

**사용 현황 (파일로 판단)**

```bash
# 최근 30일 동안 빌드가 있었던 job 과 횟수
find "$JH/jobs" -path '*/builds/*' -name build.xml -mtime -30 \
  | sed -E 's#/builds/[^/]+/build.xml##' | sort | uniq -c | sort -rn | head -30

# 1년 넘게 빌드가 없는 job 수 (옮기지 않을 후보)
for d in "$JH"/jobs/*/; do
  [ -z "$(find "$d" -name build.xml -mtime -365 -print -quit)" ] && echo "$d"
done | wc -l

# 꺼 둔 job
grep -rl --include=config.xml '<disabled>true</disabled>' "$JH/jobs" | grep -v '/builds/' | wc -l

# 요일·시간대별 빌드 수 (배포 시간대 확인)
find "$JH/jobs" -path '*/builds/*' -name build.xml -mtime -30 -printf '%Ta %TH\n' | sort | uniq -c

# 최근 실패 빌드
grep -rl --include=build.xml '<result>FAILURE</result>' "$JH/jobs" | xargs -r ls -t | head

# 용량 상위 job, 워크스페이스
du -s "$JH"/jobs/* 2>/dev/null | sort -rn | head -20
du -sh "$JH/workspace" 2>/dev/null
```

| 결과 | 방안 |
|---|---|
| 최근 30일 빌드가 있는 job 이 일부뿐 | 그 job 을 우선 검증 대상으로 삼음 |
| 1년 넘게 안 돈 job·꺼 둔 job 다수 | 담당자 확인 후 이전 대상에서 제외 |
| 빌드가 월·수·금 점심에 몰림 | 컷오버·복사 시간은 그 시간대를 피함 |
| 몇 개 job 이 용량 대부분 | 그 job 의 보관 개수부터 정함 |

**로그**

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| 기동 오류·플러그인 실패 | `grep -nE 'SEVERE\|Failed Loading plugin\|Failed to load' $CB/logs/catalina.out \| tail -30` | 지금도 로드에 실패하는 플러그인은 plugins.txt 에서 제외 후보 |
| 접속 로그 유무 | `ls -lt $CB/logs/localhost_access_log* \| head -3` | 없으면 아래 세 항목은 건너뜀 |
| 요청을 보내는 곳 | `awk '{print $1}' $CB/logs/localhost_access_log.<날짜>.txt \| sort \| uniq -c \| sort -rn \| head` | 사용자 PC 대역, GitLab 서버 IP 식별 |
| 들어오는 웹훅 | `grep -E '"POST [^ ]*/(project\|gitlab\|generic-webhook-trigger\|git/notifyCommit)' <접속 로그> \| awk '{print $1, $7}' \| sort \| uniq -c` | GitLab 이 호출하는 주소 목록 → target GitLab 에 새 주소로 재등록 |
| 원격 호출(API·CLI) | `grep -E '/(buildWithParameters\|build\|cli)[ ?]' <접속 로그> \| awk '{print $1}' \| sort \| uniq -c` | 스크립트로 빌드를 거는 외부 시스템 → 주소·토큰 변경 공지 대상 |
| 에이전트 접속 상태 | `ls -lt $JH/logs/slaves 2>/dev/null \| head`, 각 폴더의 `slave.log` 끝부분 | 끊긴 채 방치된 에이전트는 이전 대상에서 제외 |
| 로그 크기 | `du -sh $CB/logs $JH/logs` | 디스크 풀의 원인일 수 있음 → 새 서버에 로그 순환 설정 |

**그 밖의 파일**

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| 기동 시 스크립트 | `ls $JH/init.groovy.d 2>/dev/null` | 있으면 내용을 읽고 새 버전에서도 동작하는지 검토 |
| 대기 중인 빌드 | `ls -l $JH/queue.xml 2>/dev/null` | 복사 시점에 대기 작업이 있으면 복사본 기동 때 실행될 수 있음 |
| 고정된 플러그인 | `ls $JH/plugins/*.pinned 2>/dev/null` | 코어에 묶인 버전을 덮어쓴 흔적 → 업그레이드 때 수동 처리 |
| 전역 설정 파일 | `ls $JH/*.xml` | 플러그인별 설정 목록. 새 플러그인 목록에 없는 설정은 Manage Old Data 로 감 → 대조 |
| 사용자 정의 콘텐츠 | `ls $JH/userContent $JH/fingerprints 2>/dev/null \| head` | `userContent` 를 배포 스크립트 보관에 쓰면 함께 복사 |
| 백업 흔적 | `sudo crontab -l -u <실행 계정>`, `ls /etc/cron.d`, ThinBackup 설정 `ls $JH/thinBackup.xml` | 기존 백업이 있으면 그 사본으로 리허설 가능 |
| 빌드 계정의 도구 | 실행 계정의 `~/.m2/settings.xml`, `~/.gradle/gradle.properties`, `~/.npmrc`, `~/.ssh/config` (내용 중 비밀번호는 가림) | Nexus·GitLab 주소와 접속 방식 확인 |
| SSH 키 | `ls -l ~<실행 계정>/.ssh` (키 내용은 열지 않음) | 배포 대상 서버·GitLab 에 등록된 키 → 새 서버에서 재사용 또는 재발급 결정 |

**하지 않는 것**

- 스크립트 콘솔 실행, `jenkins-cli` 로 설정 변경, 설정 화면에서 저장
- `credentials.xml`·`secrets/` 내용 열람이나 복사(승인 전)
- Tomcat 재기동, `workspace`·`builds` 정리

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

경로 C 로 확정. 경로 A·B 는 선택하지 않았다. 아래는 확인 결과에 따라 경로 C 안에서 바꿀 것이다.

| 확인 결과 | 방안 |
|---|---|
| 사내 플러그인이 있고 소스가 없음 | 해당 기능을 파이프라인 스크립트로 대체한 뒤 plugins.txt 에서 제외 |
| 유지보수가 끊긴 플러그인 | 대체 플러그인을 정하고, 해당 설정을 쓰는 job 을 고침 |
| 보관 정책 없는 job 이 다수 | 옮기기 전에 이력 보관 개수를 정하고, 넘는 이력은 복사에서 제외 |
| 서비스 서버에서 빌드하는 job | 빌드 전용 에이전트로 옮기고 산출물은 Nexus 에 보관 |

AWS 에서는 Tomcat 을 쓰지 않고 OS 패키지(내장 Jetty)로 설치한다. 📄
가장 강한 반론: 2.346 → 2.580 변경이 한 번의 기동에 몰려, 실패해도 원인 구간을 가르기 어렵다 → 첫 기동 전 스냅샷과 기동 로그 정리가 필수.

---

## 4. job 스크립트 교체 검토 (2.346.x → 최신 LTS 2.580.x)

결론: **job 스크립트·설정의 대량 교체는 필요 없다.** 실제 작업은 Java 런타임 전환, 플러그인 버전 정렬, 일부 설정 정리에 있다. 아래는 공식 문서 기준 조사 결과다.
표기: 📄 공식 문서 확인 / 🔸 추정(간접 근거) / ⚠️ job별 실제 검증 필요

### 4.1 교체 불필요

| 대상 | 근거 |
|---|---|
| Pipeline(Groovy) 문법·DSL·`Jenkinsfile` 구조 | 번들 Groovy 가 계속 2.4.21 로 유지됨(Groovy 2→4 전환 트래커가 아직 미해결) → 문법 변경 없음 🔸. 2.361·2.555·2.580 업그레이드 가이드에 Pipeline step 제거·DSL 변경 공지 없음 📄 |
| CPS·`@NonCPS`·샌드박스 동작 | workflow-cps 문서상 동작 변경·deprecation 없음 📄 |
| Freestyle `config.xml`·코어 빌드 스텝(Execute shell, Invoke Maven) | job 설정은 XStream 하위 호환으로 구버전 XML 을 그대로 읽음. 코어 번들 빌더는 클래스 경로가 유지됨 📄🔸 |
| 빌드 대상 JDK(Java 8) 유지 | 컨트롤러 JVM 이 Java 21 이어도, 빌드는 Global Tool Configuration 에 등록한 JDK 8 로 따로 할 수 있음(공식 지원) 📄 |
| Tomcat → OS 패키지(내장 Jetty) 이전 | job 은 `JENKINS_HOME` 에 있어 컨테이너와 무관. 내장 Jetty 가 공식 권장 배포 📄 |
| `Jenkinsfile`(SCM) vs inline 스크립트 | 같은 Pipeline 엔진·같은 Groovy → 마이그레이션 관점 문법 차이 없음 📄 |

### 4.2 교체가 아니라 반드시 해야 하는 것 (스크립트 밖)

| 작업 | 내용 |
|---|---|
| Java 21 로 시작 📄 | 필수 Java 경계는 **2.361**(11+) → **2.479**(17+) → **2.555**(21·25, 17 제거). 경로 C 는 중간 버전을 띄우지 않으므로 컨트롤러·에이전트 모두 처음부터 Java 21 |
| 에이전트 JVM 교체 📄 | 에이전트 remoting 실행용 Java 를 21·25 로 올림. 빌드용 JDK 8 은 Tool 로 병행 설치(에이전트 OS 에 둘 다 설치) |
| 플러그인 전수 교체 📄 | 구버전 `plugins/` 는 쓰지 않고, 2.580 WAR 기준 최신판을 의존성까지 새로 받음(Pipeline: Groovy, Script Security 포함) |
| JCasC 쓰는 경우 📄 | 2.555 부터 기본 crumb issuer 가 바뀌어, JCasC 의 `crumbIssuer` 섹션을 지우지 않으면 기동 실패 |
| 오프라인 설치 시 📄 | 2.580.1 에서 bouncycastle API 등 9개 플러그인이 war 에서 분리 → 업데이트 센터 접근 불가면 수동 설치 |

### 4.3 job별로 실제 확인할 것

| 점검 | 방법 |
|---|---|
| 구형 플러그인이 쓰는 빌드 스텝 ⚠️ | Invoke Gradle, Publish over SSH 등 코어 밖 스텝은 그 플러그인이 최신 코어(jakarta)에서 로드되는지 확인. 로드 실패하면 그 스텝을 쓰는 job 이 깨짐 |
| Maven project 타입(maven2-moduleset) | 빌드 JDK 가 8·11 이면 `UnsupportedClassVersionError` 로 실패, 17 은 경고 후 성공, 21 은 성공(로컬 시험, maven-plugin 3.28) → Java 8·11 job 은 Freestyle·Pipeline 으로 전환 |
| Groovy 2.4.21 + 신형 JDK ⚠️ | 대표 job 몇 개를 최신 LTS + Java 21 환경에서 실제 실행해 보고 전체 승격 |
| 스크립트 승인 재요청 ⚠️ | script-security 갱신 후 inline 스크립트가 승인을 재요청할 수 있음 → 승인 목록 백업·재승인 절차 준비 |
| Groovy 2.5+ 전용 문법·`@Grab` ⚠️ | 번들이 2.4.21 이라, 2.5+ 문법을 가정한 스크립트가 있으면 동작 안 함 → 해당 패턴 스캔 |

### 4.4 판단

- job 이 많아도 "스크립트를 하나씩 고쳐야 하는" 작업은 아니다. 양이 많다고 교체 비용이 선형으로 늘지 않음
- 핵심은 ① 최신 LTS + Java 21 신규 설치, ② 최신 플러그인 확보, ③ 빌드 전용 에이전트 Java 21 정비. 이 셋이 끝나면 대부분의 job 은 그대로 돈다
- 가장 강한 반론: "번들 Groovy 2.4.21 유지"의 근거가 미해결 트래커라는 간접 증거라, 최신 코어가 Groovy 를 올렸을 가능성을 완전히 배제하려면 대표 job 실제 실행 검증(4.3)이 반드시 필요하다

### 4.5 참고 (공식 문서)

- [LTS Upgrade Guide 2.361](https://www.jenkins.io/doc/upgrade-guide/2.361/) · [2.479](https://www.jenkins.io/doc/upgrade-guide/2.479/) · [2.555](https://www.jenkins.io/doc/upgrade-guide/2.555/) · [2.580](https://www.jenkins.io/doc/upgrade-guide/2.580/)
- [Java support policy](https://www.jenkins.io/doc/book/platform-information/support-policy-java/)
- [Managing tools (JDK 분리)](https://www.jenkins.io/doc/book/managing/tools/)
- [Pipeline: Groovy (workflow-cps)](https://plugins.jenkins.io/workflow-cps/)
- [Script approval](https://www.jenkins.io/doc/book/managing/script-approval/)

---

## 5. 미확인·주의

- ⚠️ 복사본을 EC2 에서 처음 띄울 때 주기 실행·웹훅으로 실제 배포가 돌 수 있음 → 작업가이드 6장 격리 스크립트로 막음
- ⚠️ `credentials.xml`, `secrets/` 는 열람·복사 범위를 승인받고 다룸. 문서와 메신저에 내용을 남기지 않음
- ⚠️ 1.3·1.4 의 `grep`·`find` 명령은 현장 Jenkins 로 검증하지 않음 → 결과를 화면의 job 수와 대조
- ⚠️ 최신 LTS 의 최소 Remoting 버전과 EC2 OS 지원 등급은 설치 직전에 공식 문서로 다시 확인

## 참고 (공식 문서)

- [LTS Upgrade Guides](https://www.jenkins.io/doc/upgrade-guide/)
- [Servlet container support policy](https://www.jenkins.io/doc/book/platform-information/support-policy-servlet-containers/)
- [Java support policy](https://www.jenkins.io/doc/book/platform-information/support-policy-java/)
