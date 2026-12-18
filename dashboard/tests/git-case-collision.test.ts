import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// 캐시 저장소를 임시 폴더에 만든다(DATA_DIR은 모듈을 불러올 때 정해진다)
const root = fs.mkdtempSync(path.join(os.tmpdir(), "dx-case-"));
vi.stubEnv("DX_DATA_DIR", path.join(root, "data"));

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
const work = path.join(root, "work");
const origin = path.join(root, "origin.git");
fs.mkdirSync(work);
git(work, "init", "-q", "-b", "main");
git(work, "config", "user.email", "t@example.com");
git(work, "config", "user.name", "t");
fs.writeFileSync(path.join(work, "a.txt"), "1");
git(work, "add", ".");
git(work, "commit", "-q", "-m", "1");
const shaA = git(work, "rev-parse", "HEAD");
fs.writeFileSync(path.join(work, "a.txt"), "2");
git(work, "commit", "-q", "-am", "2");
const shaB = git(work, "rev-parse", "HEAD");
git(root, "init", "-q", "--bare", origin);
git(work, "push", "-q", origin, "main", "--tags");
// 대소문자만 다른 브랜치: Windows에서도 만들 수 있게 packed-refs에 직접 적는다(원본 서버는 대소문자를 가린다)
fs.appendFileSync(path.join(origin, "packed-refs"), `${shaA} refs/heads/Feature\n${shaB} refs/heads/feature\n`);

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("caseCollisions", () => {
  it("같은 이름·폴더가 대소문자만 다르면 겹친다", async () => {
    const { caseCollisions } = await import("@/lib/git");
    expect(caseCollisions(["refs/heads/Feature", "refs/heads/feature", "refs/heads/main", "refs/tags/feature"])).toEqual([
      "refs/heads/Feature",
      "refs/heads/feature",
    ]);
    expect(caseCollisions(["refs/heads/Foo/x", "refs/heads/foo/y", "refs/heads/foo2"])).toEqual(["refs/heads/Foo/x", "refs/heads/foo/y"]);
    expect(caseCollisions(["refs/heads/Foo", "refs/heads/foo/x"])).toEqual(["refs/heads/Foo", "refs/heads/foo/x"]);
    expect(caseCollisions(["refs/heads/a/b", "refs/heads/a/c"])).toEqual([]);
  });
});

describe("fetchOrigin 대소문자 겹침", () => {
  it("대소문자를 무시하는 캐시에서는 reftable로 모두 받고, git이 낮으면 겹치는 ref만 뺀다", async () => {
    const { fetchOrigin, localRefs, supportsReftable } = await import("@/lib/git");
    const { dir, skipped } = await fetchOrigin("case-test", origin, {});
    // 설정이 없으면(Linux) git config가 1로 끝난다
    const ignoreCase = (() => {
      try {
        return git(dir, "config", "--bool", "core.ignorecase") === "true";
      } catch {
        return false;
      }
    })();
    const refs = await localRefs(dir);
    if (ignoreCase && !(await supportsReftable())) {
      expect(skipped.sort()).toEqual(["refs/heads/Feature", "refs/heads/feature"]);
      expect([...refs]).toEqual(["refs/heads/main"]);
    } else {
      // 대소문자를 가리는 파일시스템(Linux)이나 reftable 캐시는 모두 받는다
      expect(skipped).toEqual([]);
      expect(git(dir, "rev-parse", "refs/heads/Feature")).toBe(shaA);
      expect(git(dir, "rev-parse", "refs/heads/feature")).toBe(shaB);
    }
    expect(git(dir, "rev-parse", "refs/heads/main")).toBe(shaB);
  }, 60_000);
});
