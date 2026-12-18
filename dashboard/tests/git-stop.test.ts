import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// 동기화 스위치를 끈 상태: 대상에 쓰는 git 명령은 돌기 전에 멈춰야 한다
const stop = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/lanes", () => ({ isStopped: () => stop.on, progressReporter: () => () => undefined }));
vi.mock("@/lib/debug-log", () => ({ dlog: () => undefined, tail: (s: string) => s }));

const root = fs.mkdtempSync(path.join(os.tmpdir(), "dx-git-stop-"));
const dir = path.join(root, "c.git");
execFileSync("git", ["init", "-q", "--bare", dir]);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

// 연결이 거부되는 주소: LFS 받기가 바로 실패한다
const remote = { url: "http://127.0.0.1:1/x.git", auth: { GIT_TERMINAL_PROMPT: "0" } };

describe("스위치를 끈 뒤 git 쓰기", () => {
  it("pushRefs·pushLfs는 git을 띄우지 않고 중지 예외를 던진다", async () => {
    stop.on = true;
    const { pushRefs, pushLfs } = await import("@/lib/git");
    await expect(pushRefs(dir, remote.url, remote.auth, ["refs/heads/main:refs/heads/main"])).rejects.toThrow("동기화 스위치를 꺼 쓰는 도중 중지함");
    await expect(pushLfs(dir, remote, [])).rejects.toThrow("동기화 스위치를 꺼 쓰는 도중 중지함");
  });

  it("syncLfs는 끊긴 받기를 .lfsconfig 주소로 다시 받거나 대상에 올리지 않고 멈춘다", async () => {
    stop.on = true;
    const { syncLfs } = await import("@/lib/git");
    await expect(syncLfs(dir, remote, remote, [])).rejects.toThrow("동기화 스위치를 꺼 쓰는 도중 중지함");
    // 켜져 있으면 받기 실패는 경고로만 돌려주고 끝까지 진행한다
    stop.on = false;
    await expect(syncLfs(dir, remote, remote, [])).resolves.toMatch(/lfs/i);
  }, 60_000);
});
