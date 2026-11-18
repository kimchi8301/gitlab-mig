---
name: sync-docs
description: 상위 작업 폴더(C:\00.project\KTG)의 이관 문서·migration-scripts를 gitlab-dx/docs 사본으로 반영하거나 차이를 확인할 때 사용. 문서·스크립트를 고친 뒤 커밋 전에 적용.
disable-model-invocation: true
---

# 상위 폴더 ↔ docs 사본 동기화

원본 위치는 `C:\00.project\KTG`(git 아님)이고, 커밋하는 사본은 `C:\00.project\KTG\gitlab-dx\docs`임.

## 대상
- 루트 파일: `*.md`(CLAUDE.md 제외), `*.html`, `*.pdf`
- 폴더: `migration-scripts/` → `docs/migration-scripts/`

## 1. 차이 확인 (먼저, 쓰기 없음)
```bash
cd /c/00.project/KTG
for f in *.md *.html *.pdf; do [ "$f" = CLAUDE.md ] && continue; cmp -s "$f" "gitlab-dx/docs/$f" || echo "DIFF $f"; done
diff -rq migration-scripts gitlab-dx/docs/migration-scripts \
  -x work -x cache -x logs -x '.secrets.env' -x '*.log' -x '*.out'
```
- 사본 쪽이 더 새로운 파일(`Only in gitlab-dx/docs`, 또는 사본의 수정 시각이 더 최근)이 있으면 덮어쓰지 말고 사용자에게 알림

## 2. 복사
```bash
cd /c/00.project/KTG
for f in *.md *.html *.pdf; do [ "$f" = CLAUDE.md ] && continue; cp -p "$f" gitlab-dx/docs/; done
cp -rp migration-scripts/. gitlab-dx/docs/migration-scripts/
```
- Git Bash에는 rsync가 없음. 그래서 통째로 복사하는데, 그러면 산출물(`work/`·`cache/`·`logs/`·`.secrets.env`·`*.log`·`*.out`)도 함께 복사됨. `.gitignore`가 커밋에서는 걸러주지만, 사본에 남은 산출물은 끝나고 지움
- `--delete`는 쓰지 않음. 원본에서 지운 파일은 목록으로 보여주고 사용자 확인을 받은 뒤 지움

## 3. 커밋 전 점검
```bash
cd /c/00.project/KTG/gitlab-dx && git status --short docs
git diff --cached --name-only | grep -Ei 'secret|\.env$|token|\.pem$' && echo "비밀값 의심 파일 확인 필요"
```
- `local-test/work/`, `integration/logs/` 같은 산출물이 스테이징되지 않았는지 확인함(`.gitignore`에 등록돼 있음)
- 커밋은 사용자가 요청할 때만 함
