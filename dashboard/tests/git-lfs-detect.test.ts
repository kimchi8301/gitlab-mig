import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { usesLfs } from "@/lib/git";

// 작업 저장소에서 커밋을 만들고 bare 캐시 저장소로 가져와 판정한다(실제 동기화와 같은 형태)
const root = fs.mkdtempSync(path.join(os.tmpdir(), "dx-lfs-"));
const work = path.join(root, "work");
const bare = path.join(root, "cache.git");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

fs.mkdirSync(work);
git(work, "init", "-q", "-b", "main");
git(work, "config", "user.email", "t@example.com");
git(work, "config", "user.name", "t");
fs.writeFileSync(path.join(work, "README.md"), "x");
git(work, "add", ".");
git(work, "commit", "-q", "-m", "plain");
git(work, "checkout", "-q", "-b", "lfs");
fs.mkdirSync(path.join(work, "assets"));
fs.writeFileSync(path.join(work, "assets", ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
git(work, "add", ".");
git(work, "commit", "-q", "-m", "lfs in subdir");
git(root, "clone", "-q", "--bare", work, bare);

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("usesLfs", () => {
  it("LFS를 안 쓰는 브랜치만 push하면 false", async () => {
    expect(await usesLfs(bare, ["refs/heads/main"])).toBe(false);
  });

  it("하위 폴더 .gitattributes의 LFS 필터도 찾는다", async () => {
    expect(await usesLfs(bare, ["refs/heads/lfs"])).toBe(true);
  });

  it("ref를 안 주면 모든 브랜치·태그를 본다", async () => {
    expect(await usesLfs(bare, [])).toBe(true);
  });

  it("판단할 수 없으면 true(LFS 전송 쪽)", async () => {
    expect(await usesLfs(bare, ["refs/heads/없음"])).toBe(true);
  });
});
