# AS-IS Nexus 확인 항목과 방안

> 대상: 온프레미스 Nexus Repository 3.18.1 (OrientDB, Java 8 추정)
> 원칙: 조회만 한다. 태스크 실행·스크립트 등록·재기동은 하지 않는다.
> 표기: 📄 공식 문서 확인(작업가이드 기준) / ✅ 로컬 Docker `sonatype/nexus3:3.18.1`에서 실행 확인(2026-11-16) / ⚠️ 미확인

경로별 절차는 [Nexus-마이그레이션-작업가이드.md](Nexus-마이그레이션-작업가이드.md) 에 있다. 이 문서는 그 경로를 고르는 데 필요한 값만 모은다.

---

## 1. 확인 항목

### 1.1 서버·버전

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| 버전 | 화면 좌측 상단, 또는 `curl -s http://<nexus>:8081/service/rest/v1/status -o /dev/null -w '%{http_code}\n'` 와 응답 헤더 `Server` (`curl -sI http://<nexus>:8081/ \| grep -i ^server` → `Nexus/3.18.1-01 (OSS)`, 인증 불필요) ✅ | 3.70.5 미만이면 Instance Migrator 의 소스로 바로 쓸 수 없음 📄 → 경로 D 또는 온프레미스 업그레이드 |
| 에디션 | 화면 상단 로고 옆 `OSS` / `PRO`, Administration > System > Licensing 메뉴 유무 | Pro 면 복제 기능·PostgreSQL 선택지가 늘어남 |
| 설치·데이터 경로 | `ps -ef \| grep -i nexus` 의 `-Dkaraf.data`, `bin/nexus.vmoptions`. 값이 상대 경로(`../sonatype-work/nexus3`)라 1.6 방법으로 절대 경로를 구한다 ✅ | 아래 명령의 `$DATA` 로 사용 |
| Java | 같은 `ps` 출력의 java 경로, `<java> -version` | 복제본 업그레이드(D-3) 때 3.70.5 까지는 Java 8·11 📄 |
| DB 종류 | `ls $DATA/db` → `component` `config` `security` 폴더면 OrientDB 📄 ✅ (3.18.1은 `OSystem`도 있음) | H2(`nexus.mv.db`)·PostgreSQL 이면 경로 B |
| 실행 계정·기동 방식 | `ps` 의 사용자, `systemctl status nexus` | D-3 에서 정지·복사 절차 작성에 필요 |
| 포트·컨텍스트 | `$DATA/etc/nexus.properties`, `ss -lntp \| grep java` | docker 커넥터 포트가 여기에 함께 보임 |
| 앞단 프록시 | Apache·Nginx 설정, 접속 URL | 새 주소 설계와 인증서 준비 |

### 1.2 용량·규모

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| Blob Store | Administration > Repository > Blob Stores (종류·경로·건수·크기) | File → S3 전환 여부, 전송 시간 산정 |
| 디스크 | `du -sh $DATA/blobs/* $DATA/db`, `df -h` | D-3 복사 시간과 EC2 볼륨 크기 |
| 리포지토리 목록 | `curl -s -u "$NX_USER:$NX_PASS" http://<nexus>:8081/service/rest/v1/repositories` ✅ (이름·format·type·url만 나오고 blob store·docker 포트 등 상세 설정은 없음) | 포맷·유형(hosted/proxy/group)별 개수 정리. hosted 만 옮길 대상 |
| 컴포넌트 수 | 리포지토리별로 `…/service/rest/v1/components?repository=<이름>` 을 `continuationToken` 이 없어질 때까지 넘기며 센다 ✅ (한 페이지 10개) | 합계가 40,000 을 넘으면 새 Community Edition 한도 초과 📄 → 사전 정리 또는 Pro 검토 |
| 미지원 포맷 | 위 목록의 `format` | Bower·커뮤니티 포맷은 새 DB 에서 지원하지 않음 📄 → 대체 방법 필요 |
| 정리 정책·태스크 | Administration > Repository > Cleanup Policies, System > Tasks | 정리 정책이 없으면 이관 전에 오래된 스냅샷부터 줄일지 결정 |

3.18.1 에는 사용량 화면이 없어 컴포넌트 수를 직접 세어야 한다(3.66.0 이상에만 있음 📄).
자격증명은 `NX_USER`·`NX_PASS` 환경변수로 넣고 명령 이력에 남기지 않는다.

### 1.3 인증·권한

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| LDAP | Administration > Security > LDAP | 연결 설정은 어떤 경로로도 자동으로 안 넘어감 📄 → 새 인스턴스에 다시 입력 |
| Realm | Administration > Security > Realms | docker·npm 토큰 Realm 을 쓰면 새 인스턴스에서도 켜야 함 |
| 로컬 사용자·역할 | Security > Users, Roles | 수가 적으면 손으로, 많으면 REST 로 재생성. 비밀번호는 재설정 ⚠️ |
| 익명 접근 | Security > Anonymous | 빌드가 익명으로 받는지 여부 → 새 인스턴스 설정과 CE 요청 한도에 영향 |
| 인증서 | Administration > Security > SSL Certificates | 3.87.0 이상은 기존 truststore 를 재사용하지 않음 📄 → 다시 등록 |

### 1.4 사용처

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| Jenkins·빌드 | Jenkins 의 `settings.xml`, `build.gradle`, `.npmrc` 에서 Nexus 주소 검색 ([Jenkins 문서](ASIS-확인항목-Jenkins.md) 1.4) | 컷오버 때 바꿀 URL 목록 |
| 개발자 PC | 사내 표준 `settings.xml` 배포 방식 | 공지 대상과 시점 결정 |
| 요청량 | `$DATA/log/request.log` 하루치 줄 수 `wc -l` | 100,000 건을 넘으면 CE 한도 초과 📄 |
| docker 커넥터 | 리포지토리 설정의 HTTP/HTTPS 포트, `ss -lntp` | 닫혀 있으면 D-2 의 이미지 복사에 온프레미스 설정 변경이 필요 |
| REST 엔드포인트 | `curl -s http://<nexus>:8081/service/rest/swagger.json \| jq -r '.paths \| keys[]'` (인증 불필요) ✅ | D-2 스크립트가 쓸 수 있는 API 확정. 3.18.1 기본 목록은 [작업가이드](Nexus-마이그레이션-작업가이드.md) 5.3 |

### 1.5 네트워크

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| AWS → 온프레미스 Nexus | 새 EC2 에서 `curl -sI http://<nexus>:8081/` | 열려야 D-1(proxy)·D-2(API 복사) 가능 |
| 대역폭 | 큰 파일 1개 내려받기 속도 | Blob 용량 ÷ 속도로 이관 시간 산정 |

### 1.6 사이트 주소 없이 서버 셸에서 확인

화면과 관리자 계정 없이 파일·프로세스·로그만으로 확인한다. 전부 읽기 전용이다. ✅ 표시는 로컬 Docker 3.18.1 컨테이너에서 그대로 실행해 본 것이고, 컨테이너에 없는 `ss`·`ip`·`systemctl`·nginx·Apache 관련 명령은 ⚠️ 그대로 둔다.
먼저 경로 두 개를 잡는다. ✅ 3.18.1은 `-Dkaraf.home=.`, `-Dkaraf.data=../sonatype-work/nexus3` 처럼 상대 경로로 뜨므로 프로세스의 작업 디렉터리를 기준으로 푼다.

```bash
ps -ef | grep -i [n]exus                       # 실행 계정, java 경로, -Dkaraf.data, -Dexe4j.moduleName(<설치 경로>/bin/nexus)
PID=$(pgrep -f NexusMain | head -1)
HOME_DIR=$(sudo readlink /proc/$PID/cwd)       # 예: /opt/nexus-3.18.1-01 (tar 설치는 폴더 이름에 버전이 있음, 공식 docker 이미지는 /opt/sonatype/nexus)
DATA=$(cd $HOME_DIR && readlink -f <-Dkaraf.data 값>)   # 예: /opt/sonatype-work/nexus3
```

**접속 주소 찾기**

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| 포트·컨텍스트 | `grep -E 'application-(port\|host)\|context-path' $DATA/etc/nexus.properties $HOME_DIR/etc/nexus-default.properties` ✅ (`nexus.properties` 쪽은 보통 `#` 주석) | 없으면 기본값 8081, `/` |
| 실제 열린 포트 | `sudo ss -lntp \| grep java` | 8081 외의 포트는 docker 커넥터 후보 |
| 서버 주소 | `hostname -f`, `ip -4 addr` | `http://<IP>:<포트>/` 로 사내 PC 에서 접속 시도 |
| 로컬 응답 | `curl -sI http://localhost:<포트>/`, `curl -s http://localhost:<포트>/service/rest/swagger.json \| head -c 300` ✅ | 200 이면 계정 없이도 REST 목록 확인 가능 |
| 앞단 프록시 | `sudo nginx -T 2>/dev/null \| grep -E 'server_name\|proxy_pass'`, `grep -rE 'ServerName\|ProxyPass' /etc/httpd /etc/apache2 2>/dev/null` | `server_name` 이 사용자들이 쓰는 도메인 |
| HTTPS 직접 제공 | `grep -n 'jetty-https' $DATA/etc/nexus.properties`, `ls $HOME_DIR/etc/ssl $DATA/etc/ssl 2>/dev/null` ✅ (HTTPS 미사용이면 출력 없음, `$HOME_DIR/etc/ssl`은 빈 폴더) | 인증서의 CN 이 도메인. 3.26.0 을 넘는 업그레이드 때 설정 위치 확인 📄 |
| 사용처에서 역추적 | 빌드 설정에 적힌 Nexus 주소 → [Jenkins 문서](ASIS-확인항목-Jenkins.md) 1.4 의 "Nexus 주소" 항목 결과를 가져옴 | 빌드가 실제로 쓰는 주소. 가장 확실함 |
| 리포지토리 주소 형태 | 아래 요청 로그의 `/repository/<이름>/` | 주소 + 이 경로가 빌드 설정의 URL |

**버전·에디션·기동 정보**

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| 버전 | `HOME_DIR` 폴더 이름, `ls $HOME_DIR/system/org/sonatype/nexus/nexus-core 2>/dev/null` ✅ (`3.18.1-01`) | 3.70.5 미만이면 경로 D |
| 에디션 | `grep -E 'Started Sonatype Nexus\|Loading (OSS\|PRO) Edition' $DATA/log/nexus.log \| tail -2` (없으면 `nexus-*.log.gz` 를 `zgrep`) ✅. `edition` 으로 찾으면 OSS 에서도 `nexus-edition='nexus-pro-edition'` 줄이 먼저 나와 Pro 로 오인한다 | 시작 배너의 `OSS` / `PRO` |
| JVM 설정 | `cat $HOME_DIR/bin/nexus.vmoptions` ✅ (docker 이미지는 힙을 `INSTALL4J_ADD_VM_PARAMS` 로 주므로 `ps` 출력의 `-Xmx` 도 본다) | 힙·direct memory 값 → EC2 사양 산정 |
| 기동 방식 | `systemctl cat nexus 2>/dev/null`, `ls /etc/init.d \| grep -i nexus` ⚠️ | D-3 의 정지·재기동 절차 |
| 가동 기간 | `ps -o lstart= -p $PID` ✅ | 마지막 재기동 시점. 오래됐으면 정지 작업의 위험 설명에 사용 |
| 오류 | `grep -c ' ERROR ' $DATA/log/nexus.log`, `grep ' ERROR ' $DATA/log/nexus.log \| tail -20` ✅ | DB·Blob 오류가 있으면 복사 전에 원인 확인 |
| 예약 작업 흔적 | `ls -lt $DATA/log/tasks \| head -20` ✅. 로그를 남기는 태스크가 한 번도 돌지 않았으면 폴더가 없다 | 정리·백업 태스크가 도는지, 주기가 어떤지 |
| OS 예약 작업 | `sudo crontab -l -u <실행 계정>`, `ls /etc/cron.d` | 자체 백업 스크립트가 있으면 백업 위치·주기 확인 |

**DB·Blob**

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| DB 종류·크기 | `ls $DATA/db`, `du -sh $DATA/db/*` ✅ | `component` `config` `security` 면 OrientDB 📄 |
| DB 백업 위치 | `ls -lt $DATA/backup 2>/dev/null \| head`, 태스크 로그의 경로 ✅ | `.bak` 파일이 있으면 백업 태스크가 돌고 있음 |
| Blob Store 목록 | `ls $DATA/blobs`, `du -sh $DATA/blobs/*` ✅ | 기본 위치 밖에 있을 수 있음 → 아래 지표 파일로 재확인 |
| 건수·용량 지표 | `find $DATA/blobs -maxdepth 2 -name '*metrics.properties' -exec cat {} +` ✅ | `blobCount`·`totalSize` 로 자산 수와 용량을 빠르게 파악 |
| 리포지토리별 자산 수 | `ionice -c3 nice grep -rL --include='*.properties' '^deleted=true' $DATA/blobs/<이름>/content \| xargs grep -h '^@Bucket.repo-name' \| sort \| uniq -c` ✅. 삭제 표시된 blob 을 빼야 한다(빼지 않으면 시험에서 app-releases 27 / 실제 24, maven-snapshots 24 / 실제 18) | 리포지토리 이름 목록과 규모. 디스크를 많이 읽으므로 한가한 시간에 실행 |
| 삭제 표시 | 같은 방식으로 `'^deleted=true'` 를 `grep -rl … \| wc -l` ✅ | 많으면 compact 태스크 미실행 → 실제 옮길 양은 더 적음 |
| 마운트 | `df -h $DATA $DATA/blobs`, `mount \| grep -E 'nfs\|cifs'` ✅ | NFS 면 복사 경로·속도 계획이 달라짐 |

자산 수는 컴포넌트 수보다 크다(컴포넌트 하나에 jar·pom·체크섬 등 여러 자산). CE 한도 40,000 과 비교할 때는 상한으로만 쓴다.

**요청 로그 (`$DATA/log/request.log`)**

```bash
L=$DATA/log/request.log
wc -l $L                                                        # 오늘 요청 수 (CE 하루 100,000 과 비교)
ls -l $DATA/log/request-*.log.gz | tail -7                      # 날짜별 크기로 평일 수준 가늠 (자정에 회전, 설치 첫날은 없음)
awk '{print $1}' $L | sort | uniq -c | sort -rn | head -20      # 요청을 보내는 서버·PC (Jenkins, 에이전트)
awk '{print $3}' $L | sort | uniq -c | sort -rn | head          # 사용 계정 ('-' 는 익명)
grep -oE '/repository/[^/ ]+' $L | sort | uniq -c | sort -rn    # 실제로 쓰이는 리포지토리
grep -E '"(PUT|POST) /repository/' $L | grep -oE '/repository/[^/ ]+' | sort | uniq -c   # 배포(업로드)가 일어나는 리포지토리
awk -F'"' '{print $4}' $L | cut -d/ -f1 | sort | uniq -c | sort -rn | head               # 클라이언트 종류 (Maven, Gradle, npm, docker)
grep -c '/repository/[^/ ]*/v2/' $L                             # docker 요청 여부 (커넥터 요청도 /repository/<리포>/v2/ 로 기록됨)
```

✅ 위 명령은 3.18.1 기본 형식(`%clientHost %l %user [%date] "%requestURL" %statusCode … "%header{User-Agent}" [%thread]`)에서 확인했다. 줄 끝이 `[스레드]` 라 `'"[^"]*"$'` 로는 User-Agent 가 잡히지 않고, docker 커넥터 요청은 `/v2/` 로 시작하지 않아 `'"[A-Z]+ /v2/'` 로는 0 건이 나온다.

| 로그 결과 | 방안 |
|---|---|
| 요청 IP 가 Jenkins·에이전트 몇 대뿐 | 컷오버 때 바꿀 곳이 적음 → 해당 서버의 설정 파일만 수정 |
| 개발자 PC 대역에서도 요청 | 사내 공지와 표준 `settings.xml` 재배포 필요 |
| 익명(`-`) 요청이 대부분 | 새 인스턴스도 익명 읽기를 허용해야 빌드가 깨지지 않음 |
| 업로드가 있는 리포지토리 | hosted 로 옮길 대상. D-1 만으로는 부족하고 신규 hosted 를 따로 둠 |
| 한 번도 요청이 없는 리포지토리 | 옮기지 않을 후보(보관 기간 로그 범위 안에서만 판단) |
| `/v2/` 요청 있음 | docker 커넥터 포트 확인, 이미지 복사 계획(D-2 skopeo) 필요 |

로그 형식이 기본값과 다르면 `awk` 열 번호가 달라진다. 첫 줄을 `head -1` 로 확인한 뒤 맞춘다.

**하지 않는 것**

- OrientDB 콘솔로 가동 중인 DB 를 여는 것(잠금·손상 위험), `$DATA/db` 파일 복사
- 관리자 비밀번호 초기화, 태스크 실행, 재기동

---

## 2. 결과 기록

| 항목 | 값 |
|---|---|
| 버전 / 에디션 | |
| DB 종류 / Java | |
| 데이터 경로 / Blob 용량 | |
| 리포지토리 수 (hosted / proxy / group) | |
| 포맷 목록 | |
| 총 컴포넌트 수 | |
| 하루 요청 수 | |
| LDAP / Realm / 로컬 사용자 수 | |
| docker 커넥터 포트 | |
| 사용처(Jenkins·PC) URL 형태 | |
| 온프레미스 폐기 여부·시점 | |

---

## 3. 결과에 따른 경로

| 확인 결과 | 방안 |
|---|---|
| 온프레미스를 3.70.5 로 올릴 수 있음 | 경로 A: Instance Migrator |
| 올릴 수 없고, 당분간 병행 운영 | 경로 D-1: 새 Nexus 가 3.18.1 을 proxy 로 사용 |
| 올릴 수 없고, 온프레미스 폐기 확정 | 경로 D-2: API 로 hosted 복사 (docker 는 skopeo) |
| 사용자·권한·리포 정의까지 그대로, 한 번 정지 가능 | 경로 D-3: 복제본을 AWS 에서 업그레이드 |
| 컴포넌트 40,000 개 또는 하루 100,000 요청 초과 | 이관 전 정리, 또는 Pro 라이선스 검토 |
| Bower·커뮤니티 포맷 사용 | 해당 리포지토리만 별도 보관 방법 결정 |

권장은 D-1 로 먼저 붙여 두고 폐기 시점에 D-2 로 hosted 를 채우는 순서다.
가장 강한 반론: D-1 은 요청된 것만 넘어와서, 폐기 전에 D-2 를 하지 않으면 오래된 버전(롤백용 산출물)이 사라진다.

---

## 4. 미확인·주의

- ✅ 3.18.1 기본 설치에서 `/service/rest/v1/status`, `/repositories`, `/components` 는 위와 같이 응답한다. 운영 인스턴스도 `swagger.json` 으로 한 번 확인
- ⚠️ 최신 Nexus 가 3.18.1 을 proxy 할 때의 포맷별 호환성 → 포맷마다 1건씩 받아 보기 (로컬 시험에서 maven·npm·raw·docker 는 동작, pypi 미확인. docker 는 OCI 형식 이미지가 복사 안 됨 → 작업가이드 5.2)
- ⚠️ `Admin - Export databases for backup` 태스크는 인스턴스 간 복사용이 아니며 실행 중 읽기 전용이 됨 📄 → 이번 확인에서는 실행하지 않음
- ⚠️ Groovy 스크립트로 설정을 뽑는 방법은 스크립트 등록이 온프레미스 DB 에 쓰기 1건을 만듦 → 승인 후에만

## 참고 (공식 문서)

- [Upgrading Nexus Repository](https://help.sonatype.com/en/upgrading-nexus-repository.html)
- [Migrating to a New Database](https://help.sonatype.com/en/migrating-to-a-new-database.html)
- [Components API](https://help.sonatype.com/en/components-api.html)
