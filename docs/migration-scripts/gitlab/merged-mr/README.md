# 병합 MR 옮기기 (백업 이후 생성·병합분)

백업·복원 뒤 원본에서 새로 만들어져 병합된 MR은 GitLab API로 만들 수 없음 → 원본에서 `gitlab-rails runner`로 JSON을 뽑고, 대상에서 같은 번호·병합 상태로 넣음.

- 대상: SINCE 이후에 **만들어진** 병합 MR(같은 프로젝트 브랜치 간). 백업 전에 만들어지고 나중에 병합된 MR은 소스 싱크 뒤 GitLab이 병합 상태로 바꾸므로 대상 아님
- 원본: 읽기만 함(DB·저장소 변경 없음). 결과 파일만 `/tmp`에 씀
- 대상: GitLab이 지원하지 않는 모델 직접 쓰기 → **실행 전 대상 백업(스냅샷) 필수**
- 알림 메일·웹훅·파이프라인은 생기지 않음. 같은 번호의 MR이 대상에 있으면 건너뜀(다시 실행해도 안전)

## 옮기는 항목

| 항목 | 방식 |
|---|---|
| 번호(iid)·제목·설명·생성/수정 시각·브랜치 | 그대로. 이후 대상에서 만드는 MR 번호는 그 다음부터 |
| 상태·병합 시각·병합한 사람·병합/squash 커밋 | 그대로(병합 이벤트 포함) |
| 작성자·담당자·리뷰어·승인자 | username으로 연결. 대상에 없는 작성자는 Ghost(또는 `FALLBACK_USER`)로 넣고 본문 앞에 원래 작성자를 적음 |
| 라벨·마일스톤 | 제목으로 연결(상위 그룹 포함). 대상에 없으면 빼고 결과에 표시 |
| 댓글·스레드·답글·해결 상태 | 작성자·시각 그대로 |
| 줄 코멘트(diff note) | 같은 커밋 기준이면 줄 코멘트 그대로, 아니면 `파일:줄`을 앞에 적은 스레드로 |
| 변경 내용(Changes)·커밋 목록 | 대상 저장소의 커밋으로 다시 만듦. squash 병합 후 브랜치를 지운 MR은 squash 커밋 1개 기준(내용은 같음) |
| 옮기지 않음 | 시스템 노트(커밋 추가 등 기록), 포크에서 온 MR, 첨부 파일(링크는 원본 경로), 이모지 반응, 파이프라인 |

## 실행 순서

1. 대시보드로 사용자 → 소스 싱크 → 라벨 → 마일스톤을 먼저 맞춤(커밋·사용자가 있어야 함)
   - 소스 싱크 전에 대시보드 설정의 "MR에만 있는 커밋을 보관 태그로 올림"을 켬. 브랜치·태그에서 닿지 않는 MR 커밋(squash 병합 뒤 브랜치 삭제, 대상 브랜치 이력 재작성 등)의 head·병합·squash·base·start 커밋을 대상 `mr-archive/<iid>/<종류>` 태그로 올림
   - 켜지 않으면 점검(DRY_RUN)에 "대상 저장소에 없는 커밋 …"·"병합 커밋 …이 대상에 없음"이 남음. 비교 화면 "MR 커밋" 항목이 모두 "동일"이 된 뒤 다음 단계로
2. 원본 서버
   ```bash
   sudo SINCE=2026-11-01 OUT=/tmp/merged_mrs.json gitlab-rails runner /path/export_merged_mrs.rb
   # GROUP=dx-demo 로 그룹(하위 포함)만 뽑을 수 있음
   ```
3. 파일을 대상 서버로 옮김(scp 등, 권한 600 유지). 대상 백업(스냅샷)
4. 대상 서버: 점검 → 실제 넣기
   ```bash
   sudo IN=/tmp/merged_mrs.json gitlab-rails runner /path/import_merged_mrs.rb            # 점검(DRY_RUN=1 기본)
   sudo IN=/tmp/merged_mrs.json DRY_RUN=0 gitlab-rails runner /path/import_merged_mrs.rb  # 넣기
   sudo IN=/tmp/merged_mrs.json SKIP_PROJECTS=grp/app1,old-group gitlab-rails runner /path/import_merged_mrs.rb  # 특정 프로젝트·그룹 제외
   sudo IN=/tmp/merged_mrs.json DRY_RUN=0 FORCE=1 gitlab-rails runner /path/import_merged_mrs.rb  # 부가 항목 실패해도 MR은 넣음
   ```
5. 결과 줄의 `created`·`exists`·`failed`와 경고 목록 확인. 대시보드 MR 탭을 다시 비교해 "동일"인지 확인
   - export의 SHA는 DB 기록이라 원본 저장소에 커밋이 없어도 JSON에 들어감(브랜치 force push·삭제 뒤 GC로 지워진 경우). export가 MR마다 원본에 없는 SHA를 `missing_on_source`로 적고 건수를 출력함
   - `FORCE=1`: 커밋이 없어 변경 내용·줄 코멘트를 못 만들거나 승인·댓글·병합 기록 넣기가 실패해도 MR 자체는 넣음. 실패한 항목만 savepoint로 되돌려 빼고 "넣기 실패 → 빼고 넣음(FORCE=1)"로 적음(`forced_skip` 건수). MR 검증 오류도 무시하고 저장함. 대상에 프로젝트가 없거나 같은 번호 MR이 있으면 그대로 건너뜀
   - import 경고가 "원본에도 없음(지워진 커밋)"이면 되살릴 방법이 없음 → MR은 변경 내용(diff) 없이 들어감(정상). "소스 싱크·archiveMrRefs 먼저 확인"이면 대시보드에서 먼저 맞춤
6. 끝나면 양쪽 `/tmp/merged_mrs.json` 삭제

## 로컬 검증 (2026-12-17, 원본 CE 17.1.2 → 대상 EE 19.5.4 docker)

- 시험 데이터: 일반 병합 MR(커밋 2, 라벨·마일스톤·담당자·리뷰어·승인, 댓글·스레드+답글·줄 코멘트), squash 병합 + 브랜치 삭제 MR(대상에 없는 작성자)
- 결과: API로 비교한 제목·설명·상태·작성자·생성/병합 시각·병합자·병합/squash 커밋·라벨·담당자·리뷰어·마일스톤·댓글 수·댓글(작성자·시각·스레드 구조)·변경 파일·승인자 모두 원본과 일치
- 대시보드 MR 비교 "동일", 다시 실행 시 `exists`로 건너뜀, 대상에서 새로 만든 MR 번호는 다음 번호(3)
- 대상에 없는 작성자는 Ghost + 본문 표시로 들어감 → 사용자를 먼저 맞추면 원래 작성자로 들어감
