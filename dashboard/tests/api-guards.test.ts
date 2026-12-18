import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { destructiveCounts } from "@/lib/client";
import { lostByRestart, type RunInfo, type SyncStatus } from "@/lib/status";
import type { DiffItem } from "@/lib/types";

// 설정이 실제 data/ 에 쓰이지 않게 임시 폴더를 먼저 지정한 뒤 모듈을 불러온다
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dx-guards-"));
vi.stubEnv("DX_DATA_DIR", tmp);

beforeAll(async () => {
  const { saveConfig } = await import("@/lib/config");
  saveConfig({
    source: { url: "http://127.0.0.1:1", token: "t" },
    target: { url: "http://127.0.0.1:2", token: "t" },
    groupMappings: [
      { source: "a", target: "a" },
      { source: "b", target: "x/b" },
    ],
  });
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest("http://127.0.0.1:3100/api/sync", {
    method: "POST",
    headers: { host: "127.0.0.1:3100", "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("parseTarget: 매핑 경로 확인", () => {
  it("번호가 가리키는 매핑과 source·target이 같으면 받고, 다르면 거부한다", async () => {
    const { parseTarget } = await import("@/lib/api");
    expect(parseTarget({ kind: "labels", mapping: 1, direction: "forward", source: "b", target: "x/b" }).ctx?.mapping.source).toBe("b");
    expect(() => parseTarget({ kind: "labels", mapping: 1, direction: "forward", source: "a", target: "a" })).toThrow("매핑 목록이 바뀌었습니다");
    expect(() => parseTarget({ kind: "labels", mapping: 0, direction: "forward", source: "a", target: "x/a" })).toThrow("매핑 목록이 바뀌었습니다");
  });

  it("경로를 보내지 않은 기존 클라이언트는 그대로 받는다", async () => {
    const { parseTarget } = await import("@/lib/api");
    expect(parseTarget({ kind: "labels", mapping: 1, direction: "forward" }).ctx?.mapping.target).toBe("x/b");
  });
});

describe("POST /api/sync 거부", () => {
  it("auto는 forward 방향만 받는다", async () => {
    const { POST } = await import("@/app/api/sync/route");
    const res = await POST(post({ kind: "repos", mapping: 0, direction: "reverse", keys: [], auto: true }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("forward");
  });

  it("매핑 경로가 다르면 쓰기 전에 거부한다", async () => {
    const { POST } = await import("@/app/api/sync/route");
    const res = await POST(post({ kind: "repos", mapping: 0, direction: "forward", keys: [], auto: true, source: "b", target: "x/b" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("매핑 목록이 바뀌었습니다");
  });

  it('Origin이 "null"이거나 URL이 아니면 500이 아니라 403', async () => {
    const { POST } = await import("@/app/api/sync/route");
    expect((await POST(post({}, { origin: "null" }))).status).toBe(403);
    expect((await POST(post({}, { origin: "not a url" }))).status).toBe(403);
  });
});

describe("확인창: 삭제·되감기 건수", () => {
  const item = (key: string, status: DiffItem["status"], from: string): DiffItem =>
    ({ key, title: key, scope: "p", type: "브랜치", status, changes: [{ field: "commit", from, to: "abc1234" }], syncable: true, conflict: "x" }) as DiffItem;
  const items = [item("del", "extra", "없음"), item("rew", "extra", "def5678"), item("new", "missing", "def5678"), item("other", "extra", "없음")];

  it("고른 키 중 대상 전용 ref는 삭제, 대상이 앞선 브랜치는 되감기로 센다", () => {
    expect(destructiveCounts(items, ["del", "rew", "new"])).toEqual({ remove: 1, rewind: 1 });
    expect(destructiveCounts(items, ["new"])).toEqual({ remove: 0, rewind: 0 });
  });
});

describe("실행 결과 유실 방지", () => {
  const run = { id: "r1", lane: "gitlab", kind: "repos", group: "a", direction: "forward", trigger: "manual" } as RunInfo;
  const st = (serverStartedAt: string, runs: RunInfo[] = []) => ({ runs, serverStartedAt }) as SyncStatus;

  it("서버 시작 시각이 바뀌면 그 전에 보던 실행을 사라진 것으로 본다", () => {
    expect(lostByRestart(st("t1", [run]), st("t2"))).toEqual([run]);
    expect(lostByRestart(st("t1", [run]), st("t1"))).toEqual([]);
    expect(lostByRestart(null, st("t2"))).toEqual([]);
  });

  it("끝난 실행을 구역별 최근 실행으로 남긴다(성공·실패·중단)", async () => {
    const { runInLane } = await import("@/lib/lanes");
    const { syncStatus } = await import("@/lib/status");
    const start = { kind: "repos" as const, group: "a", direction: "forward" as const, trigger: "manual" as const };
    await runInLane("gitlab", "gitlab", start, async () => ({ ok: 2, failed: 0 }));
    expect(syncStatus.recent?.gitlab).toMatchObject({ kind: "repos", group: "a", result: "ok", ok: 2 });
    await runInLane("gitlab", "gitlab", start, async () => ({ ok: 1, failed: 0, stopped: 3 }));
    expect(syncStatus.recent?.gitlab?.result).toBe("stopped");
    await runInLane("gitlab", "gitlab", start, async () => {
      throw new Error("x");
    }).catch(() => undefined);
    expect(syncStatus.recent?.gitlab?.result).toBe("failed");
  });
});
