import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// 캐시 저장소를 임시 폴더에 만든다(DATA_DIR은 모듈을 불러올 때 정해진다)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dx-git-kill-"));
vi.stubEnv("DX_DATA_DIR", tmp);

describe("killRunningGit", () => {
  // 연결은 받지만 응답하지 않는 서버: 시간 제한 없는 fetch가 끝나지 않는 상황
  const server = net.createServer((sock) => sock.on("error", () => undefined)).listen(0, "127.0.0.1");
  afterAll(() => {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("응답 없는 fetch를 스위치 끄기로 끊는다", async () => {
    const { fetchOrigin, killRunningGit } = await import("@/lib/git");
    const port = (server.address() as net.AddressInfo).port;
    const pending = fetchOrigin("kill-test", `http://127.0.0.1:${port}/x.git`, { GIT_TERMINAL_PROMPT: "0" });
    await new Promise((r) => setTimeout(r, 1500));
    killRunningGit();
    await expect(pending).rejects.toThrow("동기화 스위치를 꺼 중지함");
  }, 20_000);
});
