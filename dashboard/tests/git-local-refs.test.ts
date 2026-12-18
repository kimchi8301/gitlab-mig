import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { localRefs } from "@/lib/git";

// 비교 후 원본에서 지워진 브랜치는 fetch --prune한 캐시에 없어야 push 대상에서 빠진다
const root = fs.mkdtempSync(path.join(os.tmpdir(), "dx-refs-"));
const work = path.join(root, "work");
const bare = path.join(root, "cache.git");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

fs.mkdirSync(work);
git(work, "init", "-q", "-b", "main");
git(work, "config", "user.email", "t@example.com");
git(work, "config", "user.name", "t");
fs.writeFileSync(path.join(work, "README.md"), "x");
git(work, "add", ".");
git(work, "commit", "-q", "-m", "init");
git(work, "branch", "hotfix/a");
git(work, "tag", "v1");
git(root, "init", "-q", "--bare", bare);
const fetch = () => git(bare, "fetch", "-q", "--prune", "--force", work, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*");
fetch();

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("localRefs", () => {
  it("브랜치·태그 전체 이름을 돌려준다", async () => {
    expect([...(await localRefs(bare))].sort()).toEqual(["refs/heads/hotfix/a", "refs/heads/main", "refs/tags/v1"]);
  });

  it("원본에서 지운 브랜치는 다시 받으면 빠진다", async () => {
    git(work, "branch", "-D", "hotfix/a");
    fetch();
    expect((await localRefs(bare)).has("refs/heads/hotfix/a")).toBe(false);
  });
});
