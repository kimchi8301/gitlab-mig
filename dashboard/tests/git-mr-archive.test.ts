import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";

// 실제 git으로 MR 커밋 받기·보관 태그 올리기를 본다. 원본·대상은 로컬 bare 저장소(file://)
const root = fs.mkdtempSync(path.join(os.tmpdir(), "dx-mr-git-"));
vi.stubEnv("DX_DATA_DIR", path.join(root, "data"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const run = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } })
    .toString()
    .trim();
const work = path.join(root, "work");
const originDir = path.join(root, "origin.git");
const destDir = path.join(root, "dest.git");
fs.mkdirSync(work);
run(work, "init", "-q", "-b", "main");
run(work, "commit", "-q", "--allow-empty", "-m", "a");
const base = run(work, "rev-parse", "HEAD");
run(work, "checkout", "-q", "-b", "feature");
run(work, "commit", "-q", "--allow-empty", "-m", "mr head");
const head = run(work, "rev-parse", "HEAD");
run(work, "checkout", "-q", "main");
run(work, "merge", "-q", "--no-ff", "-m", "merge", "feature");
const merge = run(work, "rev-parse", "HEAD");
run(root, "init", "-q", "--bare", originDir);
run(root, "init", "-q", "--bare", destDir);
run(work, "push", "-q", originDir, `${base}:refs/heads/main`, `${merge}:refs/heads/tmp`);
run(originDir, "update-ref", "-d", "refs/heads/tmp");
// MR head는 MR ref로만, 병합 커밋은 keep-around ref로만 닿는다(대상 브랜치를 되돌려 브랜치·태그에서는 안 닿음)
run(originDir, "update-ref", "refs/merge-requests/3/head", head);
run(originDir, "update-ref", `refs/keep-around/${merge}`, merge);
// GitLab처럼 대상은 MR ref push를 거부하고(hidden ref) push 옵션을 받는다
run(destDir, "config", "receive.hideRefs", "refs/merge-requests");
run(destDir, "config", "receive.advertisePushOptions", "true");
const originUrl = pathToFileURL(originDir).href;
const auth = { GIT_TERMINAL_PROMPT: "0" };

describe("MR 커밋 받기·보관 태그", () => {
  it("ls-remote 한 번으로 브랜치·태그와 MR head를 읽고 MR merge ref·keep-around는 빼낸다", async () => {
    run(originDir, "update-ref", "refs/merge-requests/3/merge", merge);
    const { lsRemote } = await import("@/lib/git");
    expect(await lsRemote(originUrl, auth, true)).toEqual([
      { kind: "branch", name: "main", sha: base },
      { kind: "mr", name: "3", sha: head },
    ]);
    expect(await lsRemote(originUrl, auth)).toEqual([{ kind: "branch", name: "main", sha: base }]);
  });

  it("광고되지 않은 커밋을 SHA·MR ref·keep-around ref 순서로 받고, 못 받은 것은 사유를 돌려준다", async () => {
    const { fetchOrigin, fetchCommits, localRefs } = await import("@/lib/git");
    const { dir } = await fetchOrigin("mr-test", originUrl, auth);
    const missing = "f".repeat(40);
    const failed = await fetchCommits(dir, originUrl, auth, [
      { local: "refs/dx-mr/3/head", sources: [head, "refs/merge-requests/3/head", `refs/keep-around/${head}`] },
      { local: "refs/dx-mr/3/merge", sources: [merge, `refs/keep-around/${merge}`] },
      { local: "refs/dx-mr/4/head", sources: [missing, `refs/keep-around/${missing}`] },
    ]);
    const have = await localRefs(dir);
    expect(have.has("refs/dx-mr/3/head")).toBe(true);
    expect(have.has("refs/dx-mr/3/merge")).toBe(true);
    expect(run(dir, "rev-parse", "refs/dx-mr/3/merge")).toBe(merge);
    expect([...failed.keys()]).toEqual(["refs/dx-mr/4/head"]);
    expect(failed.get("refs/dx-mr/4/head")).toBeTruthy();
  }, 60_000);

  it("refs/merge-requests로는 올릴 수 없고, 보관 태그는 ci.skip push 옵션과 함께 올라간다", async () => {
    const { pushRefs } = await import("@/lib/git");
    const dir = path.join(root, "data", "repos", "mr-test.git");
    const destUrl = pathToFileURL(destDir).href;
    const [hidden] = await pushRefs(dir, destUrl, auth, ["refs/dx-mr/3/head:refs/merge-requests/3/head"]);
    expect(hidden.ok).toBe(false);
    expect(hidden.summary).toContain("hidden ref");
    const pushed = await pushRefs(dir, destUrl, auth, ["refs/dx-mr/3/head:refs/tags/mr-archive/3/head", "refs/dx-mr/3/merge:refs/tags/mr-archive/3/merge"], [], ["ci.skip"]);
    expect(pushed.map((r) => [r.ref, r.ok])).toEqual([
      ["refs/tags/mr-archive/3/head", true],
      ["refs/tags/mr-archive/3/merge", true],
    ]);
    expect(run(destDir, "rev-parse", "refs/tags/mr-archive/3/merge")).toBe(merge);
  }, 60_000);
});
