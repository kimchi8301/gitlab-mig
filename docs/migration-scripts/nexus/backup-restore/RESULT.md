# Nexus 백업·S3·복원·업그레이드 방식 결과 (2026-11-26)

## 요약

- **백업·복원(이번 범위 핵심) 통과**: 실제 온프렘 설치본·db 사본으로 만든 모사 소스에서 12 사전 동기화(가동 중) → 13 최종 동기화(중단 25s) → S3 → 대상 3.18.1 복원 → 수치 일치. 소스·대상 재실행도 안전(건너뜀/차분만)
- **업그레이드 통과(실제 db 기준)**: 3.18.1 → 3.70.5 → OrientDB→H2 → 3.98.1(CE) → 07 검증까지 완주. 단, 처음 07은 시험 설정 문제로 FAIL → 정규식 수정 후 재실행 OK(아래 표)
- **CE 한도 위험 큼**: 실제 db 컴포넌트 38,826개(한도 40,000의 97%). 대부분 proxy 캐시
- **rsync 경로 추가·통과**(TRANSFER_MODE=rsync): 대상이 SSH로 직접 pull → 3.18.1 복원 → 수치 일치, 이어받기·재실행·게이트 제한 확인(D절)
- 범위 축소 지시(코디네이터)에 따라 PostgreSQL 경로는 EULA 재동의 수정까지만 하고 확장하지 않음

## 결과 표

### A. 실제 온프렘 구성 (`run-real.sh`, `results-real.tsv` / `results-real-rerun.tsv`)

| 항목 | 결과 | 근거 |
|---|---|---|
| 온프렘 모사 기동(실제 db, WAL 포함 사본) | 통과 | OrientDB WAL 복구 후 20s 기동, 리포 24·사용자 6 (`onprem-emu.sh`) |
| source/00 배치 자동 판별 | 통과 | vmoptions `../sonatype-work/nexus3` → 실제 `/DATA/UNEXS/sonatype-work/nexus3`, 실행 계정 `unexs`(프로세스), 중지 `runuser … bin/nexus stop` |
| source/12 사전 동기화(가동 중) ×2 | 통과 | 1회차 blob 333개, 변경 시드 뒤 2회차 차분만 |
| source/13 최종 동기화 | 통과 | 중단 25s(중지 3s·메타 tar 479M·차분 31개 2s·재기동 20s), 업로드 26s |
| 마지막 사전 동기화 뒤 변경분 전달 | 통과 | 13 직전 올린 maven `1.2.<시각>`·docker `v2-<시각>`이 대상 3.98.1에서 200 |
| 소스 설정 무변경 | 통과 | 설치본 bin·etc + data etc·keystores sha256 전후 동일 |
| 소스 재기동 | 통과 | 13 뒤 status 200 |
| server/00(최종 동기화 전) | 통과 | LATEST 없으면 sync/ 만 확인하고 WARN 후 계속 |
| server/01b blob 미리 받기 | 통과 | 3s |
| server/02 복원(s3sync) | 통과 | 메타 sha256 OK, blob 455개 목록(경로·크기) 일치, DB 집계 컴포넌트 38,846, 3.18.1 기동 20s, 수치 비교 OK |
| [실험] OrientDB data에 3.98.1 바로 기동 | 기동 불가 확인 | `This instance is using a legacy Orient database. You must migrate to H2 or PostgreSQL…` |
| server/03 3.70.5 | 통과 | 76s, 수치 OK |
| server/04 OrientDB→H2 | 통과 | 126s(마이그레이터 35s, nexus.mv.db 289M), 수치 OK |
| server/05 3.98.1 | 통과 | 144s, `Nexus/3.98.1-01 (COMMUNITY)`, Rebuild search 30s, 수치 OK |
| server/07 1회차 | **실패** | 다운로드 확인이 blob 없는 실제 asset을 골라 HTTP 500 → 시험 설정(`VERIFY_DOWNLOAD_MATCH=ktng`)이 너무 넓었음 |
| server/07 재실행(`ktng/(mig\|hello)/`) | 통과 | maven·npm sha1 일치, 로그인, writable. CE 한도 WARN(38,846/40,000) |
| docker 커넥터 5개(3.98.1) | 통과 | 8080·8090·8091·8092·8093 모두 `/v2/` 401(인증 요구 = 커넥터 열림) |
| docker hosted pull | 통과 | `docker-registry`(8080) manifest 200 |
| 재실행 안전성(대상 00~07) | 통과 | 모두 0~5s 건너뜀, 01b는 02 뒤 "건너뜀", 07은 다시 검증 OK |
| 재실행 안전성(소스 12·13·20) | 통과 | 12 차분만, 13 같은 ID면 "이미 완료됨", 20 "있음(크기 같음)" |
| 비밀값 로그 노출 | 없음 | 대상·소스 로그·state 검색 0건 |

### B. 실제 구성 핫 백업(리허설) (`run-real-hot.sh`, `results-real-hot.tsv`)

| 항목 | 결과 | 근거 |
|---|---|---|
| Export databases 태스크 생성(로컬 1회, UI RPC) | 통과 | 운영은 UI에서 1회 = 소스 예외 변경 |
| source/11 `HOT_BLOBS=s3sync` | 통과 | 내보내기 6s, `.bak` 3개, blob은 S3 sync/blobs |
| 핫 백업 중 무중단 | 통과 | status 200 유지 |
| server/02 핫 복원 | 통과 | restore-from-backup, blob 목록 ⊆ 내려받은 파일, 3.18.1 기동 31s, 수치 OK |

### C. 기존 시드 흐름 회귀 (`run-all.sh`, `run-pg.sh`)

| 항목 | 결과 | 근거 |
|---|---|---|
| run-all: 핫·콜드(tar)·업로드 → 00~07 → 재실행 → 핫 복원 | 통과 | `results-run-all.tsv`, 소스 읽기 전용(request.log GET/HEAD + 태스크 run만) |
| run-all 소스 단계 재검증(10·11 수정 뒤) | 통과 | `results-run-all-src2.tsv` |
| run-pg(H2→PostgreSQL) 1차 | **실패** | 06: 마이그레이터 3.98.1이 Java 25 빌드 → 번들 Java 21에서 `UnsupportedClassVersionError` |
| run-pg 수정 뒤 | 통과(처음부터 재실행) | 06 54s, 07 OK, PG 테이블 249개 (`results-pg.tsv`). 수정 4건은 아래 |

### D. rsync 경로 (TRANSFER_MODE=rsync, 실제 온프렘 구성) (`run-rsync.sh`, `results-rsync.tsv`)

| 항목 | 결과 | 근거 |
|---|---|---|
| 소스 rsync 기본 설치 여부 | 없음 | Rocky 9 `dnf group info core`(최소 설치)에 rsync 없음, 모사 소스도 미설치 → 소스 예외 변경(설치) 필요 |
| rrsync 위치 | 조건부 | `/usr/share/doc/rsync/support/rrsync`(rsync 3.2.7). 컨테이너(tsflags=nodocs)에서는 빠져 1회 **실패** → 게이트가 원인 메시지를 내도록 수정, 모사는 문서 포함 재설치 |
| 00 사전 점검(rsync) | 통과 | rsync·ssh 설치, ssh-keyscan 결과 지문 = `SRC_SSH_HOSTKEY_FP` 일 때만 known_hosts 작성 |
| 호스트 키 고정 | 통과 | 다른 키를 known_hosts 에 두면 `Host key verification failed` |
| 게이트: 임의 명령 | 거부 | `id` → denied |
| 게이트: 쓰기(push) | 거부 | `--sender` 아닌 rsync → denied |
| 게이트: data dir 밖 | 거부 | rrsync `do not use .. in arg` |
| 01r 중단(5MB/s, 25s에서 종료) | 의도한 FAIL | 300MB 시험 파일 중 104,464,384 bytes가 `.rsync-partial`에 남음 |
| 01r 이어받기 | 통과 | Matched data 104,458,600 bytes(받다 만 부분 재사용), 10s |
| 01r 재실행 | 통과 | 차분만 7s |
| 01s 최종 pull | 통과 | 소스 중지(게이트) → 목록 1,118개 → 차분 pull 2s → 목록 일치 → 재기동, **서비스 중단 27s**, 전체 40s |
| 마지막 01r 뒤 변경분 | 통과 | 01r 뒤 올린 maven `1.2.<시각>`이 대상 3.18.1에서 200 |
| 삭제 반영(RSYNC_DELETE=1) | 통과 | 01r 뒤 소스에서 지운 시험 파일이 대상에서도 지워짐 |
| 소스 설정 무변경·재기동 | 통과 | 설치본 bin·etc + data etc·keystores sha256 동일, status 200 |
| 02 복원(S3 없이 로컬 경로) | 통과 | 43s, 3.18.1 기동 26s, 수치 비교 OK, 로그에 S3 경로 없음 |
| 재실행 안전성(00·01·01r·01s·02) | 통과 | 0~1s 건너뜀(01r·01s는 복원 뒤 "건너뜀") |
| 비밀값·비공개 키 노출 | 없음 | 로그·state 검색 0건 |

- 이번에 고친 실패(검증 중 발견, 숨기지 않음)
  - ssh-keyscan 주석 줄(`# host:22 SSH-2.0-…`)을 키로 읽어 00 실패 → 주석 줄 제외
  - 병렬 작업 목록을 `--list-only`(재귀)로 만들어 vol·chap 디렉터리가 겹쳐 rename 충돌 → `--no-recursive --dirs`
  - 01s 재실행이 복원 뒤 오류로 끝남 → "건너뜀"으로
  - 로컬 하니스가 시험용 비밀번호를 `docker exec -e K=값`으로 넘겨 호스트 프로세스 목록에 보임 → `-e 이름`만 넘기게 수정(run-rsync·run-real·run-real-hot·run-all)

- S3 경로 회귀(02 분기 수정 뒤, 새 대상, `results-real-s3-regress.tsv`): 00~07 모두 통과(02 60s). 같은 실행의 `docker-pull-hosted`·`late-change-maven` 2건은 **FAIL**이나 시험 하니스 문제임 → `SKIP_SOURCE=1`이라 "마지막 변경" ID를 rsync 시험의 나중 업로드(S3 최종 백업 뒤)에서 읽음. 스크립트 결함 아님, 하니스는 미수정

### S3 vs rsync 로컬 실측 (같은 실제 db, blob 시드 수백 개 + 시험 파일 300MB)

| 단계 | s3 (`results-real.tsv`) | rsync (`results-rsync.tsv`) |
|---|---|---|
| 사전 전송 | source/12 3s + server/01b 3s | 01r 10s(이어받기 포함), 재실행 7s |
| 최종(소스 쪽) | source/13 60s (중단 25s, 업로드 26s 포함) | 01s 40s (중단 27s, 차분 pull 2s) |
| 복원 02 | 48s (메타 내려받기 8s) | 43s (내려받기 없음) |
| 소스에 필요한 것 | aws cli(사용자 경로), S3 아웃바운드 | rsync, authorized_keys + 게이트, 인바운드 22 |

- 운영 예상(**추정**): 01r 1차 = 261G ÷ 회선(1Gbps≈110MB/s면 약 40분, `RSYNC_BWLIMIT`로 제한하면 그만큼 늘어남). 01s 중단 = 중지 + 양쪽 약 27만 파일 목록 비교(수 분) + 차분 + 재기동 → 10~20분. s3 보다 S3 업로드·내려받기 2단계가 없어 전체는 짧지만 사본이 남지 않음 → EBS 스냅샷 필수(미검증)
- 미검증: 실제 온프렘 sshd·방화벽·SELinux 환경, 회선 속도, `-A -X`(ACL·xattr)가 실제 파일시스템에서 쓰는 비용, EBS 스냅샷 명령

## 문서와 다르게 한 점 / 실험으로 정한 점

| 내용 | 문서 | 이렇게 함 / 근거 |
|---|---|---|
| 261G 백업 방식 | OrientDB 백업 문서(현재 help.sonatype.com에서 내려감)는 DB 내보내기 + blob 복사 | `/BACKUP` 199G < 261G → 로컬 tar 대신 blob을 S3로 바로 동기화(12 가동 중, 13 중지 후 차분) + db 등 메타만 tar. 중지 상태 파일 목록으로 대상에서 대조 |
| 마이그레이터 3.98.1 Java | 호환표: 3.87+ = Java 21, Java 25 열은 "None". 마이그레이터 Java 요구 명시 없음 | jar `Build-Jdk-Spec: 25`(class 69) → 06이 매니페스트를 읽어 Rocky AppStream `java-25-openjdk-headless`로 실행 |
| H2→PG 뒤 EULA | 언급 없음 | 마이그레이터가 EULA 동의를 옮기지 않아 `/repository` 403("You must accept the EULA") → 06이 기동 뒤 재동의(`accept_eula`) |
| PG 재시도 | 언급 없음 | 실패 뒤 재실행 시 "Target database has content" → 이전 시도 표시가 있으면 `--force=true` |
| `nexus-store.properties` 이스케이프 | properties 형식 | `:`·`=` 앞 역슬래시. 이전 코드가 `&`로 바꾸는 버그 → 수정 |
| 수치 수집 범위 | REST assets API 페이지당 10건 | 실제 db에서 1페이지 약 0.4s → asset 135,701개 full = 약 1.6시간·약 17,000건. CE는 REST도 하루 100,000건 한도 → `INV_MODE=hosted`(+`INV_ASSET_SKIP='^docker-registry$'`) 기본, proxy는 02의 OrientDB 직접 집계로 |
| CE 한도 사전 점검 | 공식: CE 40,000 컴포넌트·100,000 요청/일 | 02가 기동 전 OrientDB 콘솔로 리포별 컴포넌트·asset 집계(5s) → 90% 이상 WARN, 07이 같은 값 사용 |
| 가동 중 복사한 db | 공식은 중지 또는 내보내기 권장 | 온프렘 사본(WAL 포함)은 WAL 복구로 열림(로컬). 운영 컷오버는 13(중지 상태)만 사용 |
| dnf 미러 오류 | — | Rocky `extras` 미러가 HTML을 돌려 dnf 실패(2회 관찰) → `--setopt=*.skip_if_unavailable=True` |
| 소스 로그·상태 위치 | BRIEF: `/var/log/<도구>-migration` | 소스는 `/BACKUP/nexus-migration/{log,state}`(소스 시스템 경로 무변경). 대상은 BRIEF대로 |
| aws cli(소스) | 지시: 없으면 점프 서버 경유 | 우선 root 없이 `/BACKUP/aws-cli`에 사용자 설치(시스템 무변경, 로컬 검증). 불가하면 점프 서버가 data dir을 읽기 전용 마운트해 실행(README) |
| 이전 RESULT의 그 밖의 항목 | — | 3.18→3.70.5 직접, 3.70 태스크 생성 extdirect, 핫 복원 뒤 `.bak` 정리, npm 루트 메타데이터 제외, systemd Type=simple, versitygw 등은 그대로 유지 |

## 검증 범위 구분

- 검증됨(로컬): 백업 3방식(s3sync·tar·hot) → S3 → 3.18.1 복원, 3.70.5·H2·3.98.1 업그레이드, PostgreSQL 전환, 재실행 안전성
- 미검증
  - 실제 AWS S3·IAM 역할·온프렘→AWS 회선 속도(S3 호환 서버로만 확인)
  - 261G·27만 파일 규모 시간(로컬은 db 471MB + blob 455개). README 운영 예상은 **추정**
  - 실제 온프렘 data dir 링크 구조(`/APP/UNEXS/sonatype-work` → `/DATA/UNEXS`는 가정)·실행 계정·기동 방식(systemd 여부)
  - proxy 리포 원격 연결(외부 다운로드 금지 범위라 proxy 요청 안 함), CE 한도 초과 동작, `MID_JAVA=11`
  - 실제 blob이 있는 상태의 3.98.1 Rebuild search·Compact 시간

## 운영 위험

- **CE 한도(최우선)**
  - 컴포넌트 38,826개 = 40,000의 97%. yarn-registry 18,913, maven-central 9,834, npm-registry 4,040, gradle-m2 3,593 등 proxy가 98%. 이관 직후 조금만 늘어도 한도 초과
  - 하루 요청 100,000건: Jenkins 빌드가 maven-public·npm-group으로 내려받는 요청이 포함될 것으로 추정 → 소스 `request.log` 일일 줄 수로 사전 측정 필요(읽기 전용)
  - 대응: 이관 전 proxy cleanup 정책(대상 3.98.1에서 적용 권장, 소스 변경 금지) 또는 Pro 라이선스. jcenter(원격 종료) 정리 검토
  - 초과 시 동작: 이전 작업자 기록은 "새 컴포넌트 추가 차단, 읽기 가능, 반영 최대 1시간 지연(공식)". 이번 재확인에서는 해당 문구를 찾지 못함 → 운영 전 공식 문서 재확인
- **디스크**: 실제 asset 바이트 합 약 131GB vs `/DATA/UNEXS` 261G → 나머지(soft-delete blob·기타 파일) 정체 확인 필요(`du -sh /DATA/UNEXS/*`). db는 OrientDB 471MB → H2 1.3GB로 커짐(로컬), 단계별 사본(pre-mid 548M, pre-final 1.3G) + 마이그레이터 db 3배 공간
- **DB 마이그레이션 시간·메모리**: 로컬 heap 2g로 35s. 공식 권장 RAM 16GB. 4코어 EC2에서 리허설(핫 백업)로 실측
- **서비스 중단(13)**: 차분 sync는 파일 수(약 27만)에 비례. 13 직전에 12를 한 번 더 돌려 차분 최소화. 수치 수집은 쓰기 중지 후·중지 전에 돌아 쓰기 중지 시간에 포함
- **같은 서버 GitLab 영향**: 12는 대역폭 상한(50MB/s)·nice/ionice. 그래도 디스크 읽기 경합 → 야간 실행
- **Java 전환**: 3.18.1·3.70.5 OS Java 8, 3.98.1 번들 Java 21, 마이그레이터 3.98.1(06)만 Java 25. 3.87+는 이전 truststore 미사용 → 사설 인증서 재등록
- **복원된 설정이 그대로 살아남**: Health Check 태스크 6개(외부 Sonatype 호출), Cleanup·Compact 태스크, 익명 접근 켜짐, Base URL 미설정 → 대상 기동 뒤 점검
- **롤백**
  - 컷오버 전·직후: 13이 소스를 다시 올려 두므로 DNS를 안 바꾸거나 되돌리면 끝
  - 단계별: `nexus-db-snapshots/<pre-mid|pre-final|pre-postgres>` + 이전 설치본 링크. 운영은 EBS 스냅샷 병행
  - 컷오버 뒤 대상에 새로 쓴 데이터는 3.18.1로 되돌릴 방법 없음(다운그레이드 미지원) → 역방향은 `nexus/server/`의 콘텐츠 복사 방식으로만
- 비밀값: 06 `--db_url`에 PG 비밀번호가 실행 중 프로세스 목록에 보임(마이그레이터 제약, 로그는 마스킹)

## 참고한 공식 문서

- Migrating to a New Database: https://help.sonatype.com/en/migrating-to-a-new-database.html (RAM 16GB, db 3배 디스크, 마이그레이터 명령)
- Java Runtime Compatibility Matrix: https://help.sonatype.com/en/java-compatibility-matrix.html
- Upgrade Java version(3.87+ 번들 Java 21): https://help.sonatype.com/en/upgrade-nexus-repository-java-version.html
- Editions and Feature Availability(CE 40,000 컴포넌트·100,000 요청/일): https://help.sonatype.com/en/nexus-repository-tiers-and-feature-availability.html
- 3.98.0~3.98.3 Release Notes(OCI 테이블 이슈 3.98.1 해결): https://help.sonatype.com/en/sonatype-nexus-repository-3-98-0-release-notes.html
- Release Notes(3.70.x가 OrientDB 마지막): https://help.sonatype.com/en/release-notes.html
- 위 페이지 일부는 요약으로만 확인됨(본문 잘림) → 운영 적용 전 원문 재확인
