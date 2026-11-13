# AS-IS GitLab 확인 항목과 방안

> 대상: 온프레미스 source GitLab (17.1.2 추정, AD/LDAP 연동)
> 원칙: 조회만 한다. 설정 변경·재기동·`reconfigure` 는 하지 않는다.
> 표기: ✅ 로컬 17.1.2 컨테이너에서 실행 확인 / 📄 공식 문서 확인 / ⚠️ 미확인(현장에서 검증)

관련 문서: [CICD-AWS-이관-논의정리.md](CICD-AWS-이관-논의정리.md), [`../dashboard/README.md`](../dashboard/README.md)

---

## 1. 확인 항목

### 1.1 서버·버전

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| 버전·에디션 | `sudo gitlab-rake gitlab:env:info` ✅ | 17.1.2 가 아니면 direct transfer 와 대시보드를 그 버전으로 다시 시험 |
| 설치 방식 | `gitlab-ctl status` 가 되면 Omnibus | 소스 설치·Docker 면 아래 경로와 명령을 그에 맞게 바꿈 |
| OS·사양 | `cat /etc/os-release`, `nproc`, `free -g` | target EC2 사양 산정의 기준 |
| 디스크 | `df -h`, `sudo du -sh /var/opt/gitlab/git-data /var/opt/gitlab/gitlab-rails/shared` | EBS 크기와 S3 로 뺄 대상(LFS·업로드·산출물) 결정 |
| 서비스 상태 | `sudo gitlab-ctl status` | 내려가 있는 서비스가 있으면 이관 전에 원인 확인 |
| 외부 URL·인증서 | `gitlab.rb` 의 `external_url`, 브라우저 인증서 정보 | 사설 인증서면 target·대시보드 서버에 CA 를 넣어야 함 |

### 1.2 인증 (AD/LDAP)

target 에 같은 AD 를 같은 서버 ID 로 등록해야 옮긴 사용자가 그대로 로그인한다. 📄

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| LDAP 사용 여부 | `gitlab:env:info` 의 `Using LDAP` ✅ | `no` 면 이 절은 건너뜀 |
| LDAP 서버 ID | `gitlab.rb` 의 `gitlab_rails['ldap_servers']` 해시 키 (예: `main`) | target `gitlab.rb` 에 같은 키로 등록. provider 는 `ldap` + 키 (`ldapmain`) 📄 |
| 연결 설정 | 같은 블록의 `host` `port` `uid` `base` `encryption` `bind_dn` `user_filter` `active_directory` | 값을 그대로 target 에 복사. 비밀번호는 문서에 적지 않고 별도 전달 |
| 서버가 여러 개인지 | 해시 키 개수 | 2개 이상이면 유료(Premium) 기능 📄 → target 라이선스 확인 |
| provider 별 사용자 수 | 2절 스크립트의 "인증 연동 provider별" ✅ | 키와 실제 provider 가 다르면(과거에 이름을 바꾼 경우) 실제 값을 기준으로 함 |
| 연동 없는 사용자 | 2절 스크립트의 "연동 없는 활성 사용자" ✅ | 로컬 계정 → target 에서 비밀번호 재설정 절차 필요 |
| LDAP 동작 | `sudo gitlab-rake gitlab:ldap:check` 📄 | 실패하면 source 설정부터 정상화 후 복사 |
| 차단 사용자 | 스크립트의 "사용자 상태별" 중 `ldap_blocked` | target 에는 `blocked` 로 만들어짐(대시보드 동작) |
| 그룹 동기화·SAML | `gitlab.rb` 의 `group_base`, `omniauth_providers` | 있으면 유료 기능·별도 설정 대상. 대시보드는 그룹 SAML 연동을 옮기지 않음 |

`gitlab.rb` 를 볼 때는 비밀번호가 화면에 나오지 않게 가린다.

```bash
sudo grep -n -A25 "ldap_servers" /etc/gitlab/gitlab.rb | sed -E "s/(password['\"]?[[:space:]]*(=>|:)).*/\1 <가림>/"
```

### 1.3 데이터 규모

2절 스크립트 한 번으로 모은다.

| 항목 | 결과에 따른 방안 |
|---|---|
| 그룹·프로젝트·사용자 수 | 웨이브(그룹 묶음) 나누기와 작업 시간 산정 |
| 저장소 용량, LFS 객체 | LFS 가 있으면 direct transfer 로 넘어오는지 한 프로젝트로 먼저 시험 ⚠️ |
| 이슈·MR·댓글 수 | 대시보드 비교 시간 산정. 댓글 생성은 분당 300건 제한 📄 |
| 위키·스니펫·릴리스 | 대시보드 동기화 대상이 아님 → 1건이라도 있으면 이관 후 변경을 막거나 수동 반영 |
| 패키지·컨테이너 저장소 | 0 이 아니면 별도 이관 계획 필요(direct transfer 범위 밖) ⚠️ |
| CI 변수·러너·파이프라인 | 논의정리 기준 "CI 미사용". 0 이 아니면 러너 재등록과 변수 동기화 순서 추가 |

### 1.4 외부 연동

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| 웹훅 | 스크립트의 "웹훅 대상 호스트별" ✅ | Jenkins 호스트가 나오면 컷오버 때 target 에 같은 훅을 새 Jenkins 주소로 등록 |
| 시스템 훅·연동 | "시스템 훅 수", "활성 연동" ✅ | 메신저·Jira 등은 target 에서 다시 설정(토큰은 옮겨지지 않음) |
| 미러 | "켜진 push 미러", "pull 미러 프로젝트" ✅ | 이관 중 미러가 target 을 덮어쓰지 않게 방향·대상 확인 |
| 배포 키·배포 토큰 | "배포 키 / 배포 토큰" ✅ | 토큰은 값이 옮겨지지 않음 → 사용처(Jenkins 등)에서 재발급 |
| 서버 훅 | `sudo ls -R /var/opt/gitlab/gitaly/custom_hooks 2>/dev/null`, `gitlab.rb` 의 `custom_hooks_dir` ⚠️ | 있으면 target 에 파일로 직접 복사 |
| 개인 액세스 토큰 사용처 | Jenkins 자격증명, 스크립트 | 토큰은 옮겨지지 않음 → target 에서 재발급 후 교체 |
| SSH 호스트 키 | `ls /etc/gitlab/ssh_host_*` | 도메인을 그대로 옮기면 사용자 PC 에서 호스트 키 경고 → 키 복사 여부 결정 |

### 1.5 direct transfer·대시보드 전제

| 항목 | 확인 방법 | 결과에 따른 방안 |
|---|---|---|
| direct transfer 허용 | 스크립트의 "direct transfer 허용" ✅ | `false` 면 관리자 화면 Settings > General > Import and export 에서 켜야 함(설정 변경 → 승인 후) |
| 관리자 토큰 | 관리자 계정으로 `api` + `sudo` 범위 발급 | 대시보드 설정에 입력. 문서·메신저에 값을 남기지 않음 |
| API 속도 제한 | 스크립트의 "API 속도 제한" ✅, 관리자 화면 Settings > Network | 기본값보다 낮으면 대시보드가 429 를 받고 기다렸다 재시도 → 소요 시간 증가 |
| 네트워크 | target EC2 에서 `curl -sI https://<source>/api/v4/version` | 401 이 오면 도달 가능. 타임아웃이면 방화벽·VPN 경로 요청 |
| AD 경로 | target EC2 에서 `nc -vz <AD> 636` (또는 389) | 막혀 있으면 LDAP 로그인 불가 → 방화벽 요청 |
| 사용자 메일 주소 | 스크립트 결과와 AD 메일 대조(표본) | 대시보드는 username 으로 사용자를 맞춤. 메일이 다르면 첫 LDAP 로그인 때 계정이 따로 생길 수 있음 📄 |

---

## 2. 현황 수집 스크립트

읽기만 한다. `/tmp` 에 파일 하나를 만들었다가 지운다. 실행에 1분쯤 걸린다. ✅

```bash
cat > /tmp/asis.rb <<'EOF'
def show(label)
  puts "#{label}: #{yield}"
rescue StandardError, NameError => e
  puts "#{label}: 조회 실패 (#{e.class})"
end
show("버전") { "#{Gitlab::VERSION} #{Gitlab.ee? ? 'EE' : 'CE'}" }
show("외부 URL") { Gitlab.config.gitlab.url }
show("그룹 수") { Group.count }
show("프로젝트 수") { Project.count }
show("사용자 상태별") { User.group(:state).count }
show("사용자 유형별") { User.group(:user_type).count }
show("인증 연동 provider별") { Identity.group(:provider).count }
show("연동 없는 활성 사용자") { User.active.where.not(id: Identity.select(:user_id)).count }
show("2단계 인증 사용자") { User.with_two_factor.count }
show("저장소 용량 합(MB)") { ProjectStatistics.sum(:repository_size) / 1024 / 1024 }
show("위키가 있는 프로젝트") { ProjectStatistics.where("wiki_size > 0").count }
show("LFS 객체 수 / MB") { "#{LfsObject.count} / #{LfsObject.sum(:size) / 1024 / 1024}" }
show("패키지 수") { Packages::Package.count }
show("컨테이너 저장소 수") { ContainerRepository.count }
show("이슈 / MR / 댓글") { "#{Issue.count} / #{MergeRequest.count} / #{Note.count}" }
show("라벨 / 마일스톤 / 릴리스 / 스니펫") { "#{Label.count} / #{Milestone.count} / #{Release.count} / #{Snippet.count}" }
show("CI 변수(프로젝트 / 그룹)") { "#{Ci::Variable.count} / #{Ci::GroupVariable.count}" }
show("러너 수") { Ci::Runner.count }
show("파이프라인 수") { Ci::Pipeline.count }
show("웹훅 대상 호스트별") { ProjectHook.all.map { |h| URI(h.url).host rescue "?" }.tally }
show("시스템 훅 수") { SystemHook.count }
show("활성 연동(integration)") { Integration.where(active: true).map { |i| i.class.name }.tally }
show("켜진 push 미러") { RemoteMirror.where(enabled: true).count }
show("pull 미러 프로젝트") { Project.where(mirror: true).count }
show("배포 키 / 배포 토큰") { "#{DeployKey.count} / #{DeployToken.count}" }
show("보호 브랜치 규칙") { ProtectedBranch.count }
show("direct transfer 허용") { Gitlab::CurrentSettings.bulk_import_enabled }
show("API 속도 제한(켜짐 / 횟수 / 초)") do
  s = Gitlab::CurrentSettings
  "#{s.throttle_authenticated_api_enabled} / #{s.throttle_authenticated_api_requests_per_period} / #{s.throttle_authenticated_api_period_in_seconds}"
end
show("가입 허용") { Gitlab::CurrentSettings.signup_enabled }
EOF
chmod 644 /tmp/asis.rb
sudo gitlab-rails runner /tmp/asis.rb
rm -f /tmp/asis.rb
```

웹훅 주소는 호스트만 출력한다(경로에 토큰이 들어 있을 수 있음). 결과는 3절 표에 옮겨 적는다.

---

## 3. 결과 기록

| 항목 | 값 |
|---|---|
| 버전·에디션 | |
| LDAP 서버 ID / provider | |
| provider 별 사용자 수 | |
| 연동 없는 활성 사용자 | |
| 그룹 / 프로젝트 / 사용자 | |
| 저장소 용량 / LFS | |
| 위키·스니펫·릴리스·패키지·컨테이너 | |
| CI 변수 / 러너 | |
| 웹훅 대상 호스트 | |
| 미러 | |
| direct transfer 허용 | |
| API 속도 제한 | |
| target → source 443, target → AD 636 | |

---

## 4. 진행 방안

1. 2절 스크립트와 1.2 의 `gitlab.rb` 확인으로 3절 표를 채움
2. target `gitlab.rb` 에 같은 LDAP 서버 ID 로 AD 등록 → `gitlab-ctl reconfigure` → `gitlab-rake gitlab:ldap:check`
3. 대시보드에 source·target URL 과 관리자 토큰 입력, 그룹 매핑 등록(동기화 스위치는 끈 채로 비교만)
4. 사용자 비교에서 "인증 연동" 차이와 충돌을 확인한 뒤, 시험용 그룹 1개로 direct transfer → 대시보드 비교
5. 문제 없으면 웨이브 순서대로 진행: 사용자 → 그룹 → 소스 → 멤버 → 라벨 → 마일스톤 → 이슈 → MR → CI/CD 변수

가장 강한 반론: 로컬 시험은 LDAP 없이 identity 값만 넣어 본 것이라, 실제 AD 에서 옮긴 DN 으로 로그인되는지는 2번 뒤에 계정 1개로 직접 확인해야 한다.

---

## 5. 미확인·주의

- ⚠️ 서버 ID 를 다르게 등록했다면 `gitlab-rake gitlab:ldap:rename_provider[old,new]` 로 연동을 일괄 변경할 수 있음 📄 (target 에서만 실행)
- ⚠️ 최근 활동일·로그인 시각·가입일은 API 로 옮길 수 없음(17.1.2·19.5.4 실측)
- ⚠️ LFS·패키지·컨테이너 저장소가 있는 경우의 이관 범위는 해당 데이터가 확인된 뒤 공식 문서로 다시 확인
- ⚠️ source 가 Omnibus 가 아니면 `gitlab-rails runner` 대신 설치 방식에 맞는 실행 방법을 씀

## 참고 (공식 문서)

- [LDAP](https://docs.gitlab.com/administration/auth/ldap/)
- [LDAP Rake tasks](https://docs.gitlab.com/administration/raketasks/ldap/)
- [Migrate groups and projects by using direct transfer](https://docs.gitlab.com/user/group/import/)
- [Rate limits](https://docs.gitlab.com/security/rate_limits/)
