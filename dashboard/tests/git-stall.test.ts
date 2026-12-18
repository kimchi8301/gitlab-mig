import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// 반쯤 끊긴 연결: 연결은 받지만 응답하지 않는 서버. 시간 제한 없는 fetch가 끝없이 기다리지 않아야 한다
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dx-git-stall-"));
vi.stubEnv("DX_DATA_DIR", tmp);
vi.mock("@/lib/lanes", () => ({ isStopped: () => false, progressReporter: () => () => undefined }));

const server = net.createServer((sock) => sock.on("error", () => undefined)).listen(0, "127.0.0.1");
const url = () => `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/x.git`;
afterAll(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("DX_DATA_DIR", tmp);
});

describe("git 무응답 끊기", () => {
  it("저속 제한 인자는 환경변수로 조정하고 0이면 넣지 않는다", async () => {
    const { lowSpeedArgs } = await import("@/lib/git");
    expect(lowSpeedArgs()).toEqual(["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=600"]);
    vi.stubEnv("DX_GIT_LOW_SPEED_SECS", "120");
    expect(lowSpeedArgs()).toEqual(["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=120"]);
    vi.stubEnv("DX_GIT_LOW_SPEED_SECS", "0");
    expect(lowSpeedArgs()).toEqual([]);
  });

  it("출력·진행이 정한 시간 동안 없으면 프로세스를 끊고 무응답으로 실패 처리한다", async () => {
    vi.stubEnv("DX_GIT_LOW_SPEED_SECS", "0");
    vi.stubEnv("DX_GIT_STALL_MINUTES", "0.02"); // 1.2초. 감시 주기(5초)마다 확인한다
    const { fetchOrigin } = await import("@/lib/git");
    await expect(fetchOrigin("stall", url(), { GIT_TERMINAL_PROMPT: "0" })).rejects.toThrow("무응답으로 끊음");
  }, 30_000);

  it("git 저속 제한만으로도 응답 없는 fetch가 스스로 끝난다", async () => {
    vi.stubEnv("DX_GIT_LOW_SPEED_SECS", "2");
    vi.stubEnv("DX_GIT_STALL_MINUTES", "0");
    const { fetchOrigin } = await import("@/lib/git");
    await expect(fetchOrigin("slow", url(), { GIT_TERMINAL_PROMPT: "0" })).rejects.toThrow("git fetch 실패");
  }, 30_000);
});
