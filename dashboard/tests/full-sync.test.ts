import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Entry } from "@/lib/context";
import type { SyncResult } from "@/lib/types";

// 설정·기준선·이력이 실제 data/ 에 쓰이지 않게 임시 폴더를 먼저 지정한 뒤 모듈을 불러온다
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dx-full-"));
vi.stubEnv("DX_DATA_DIR", tmp);

// groups 종류 모듈을 가짜로 바꿔 실행기의 항목 선택만 본다. "conflict"는 화면 비교 뒤 새로 생긴 충돌이라 가정한다
const fake = vi.hoisted(() => ({ applied: [] as string[] }));
vi.mock("@/lib/kinds/groups", () => {
  const item = (key: string, conflict?: string) => ({ key, title: key, type: "그룹", status: "different", changes: [], syncable: true, conflict });
  return {
    groups: {
      async plan() {
        return [{ item: item("clean"), payload: null }, { item: item("conflict", "양쪽에서 수정됨"), payload: null }];
      },
      async apply(_ctx: unknown, entries: Entry<unknown>[]): Promise<SyncResult[]> {
        fake.applied = entries.map((e) => e.item.key);
        return entries.map((e) => ({ key: e.item.key, title: e.item.title, ok: true, action: "수정" }));
      },
    },
  };
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const ctxOf = async () => {
  const { Ctx } = await import("@/lib/context");
  const { loadConfig } = await import("@/lib/config");
  const cfg = loadConfig();
  cfg.source = { url: "http://127.0.0.1:1", token: "t" };
  cfg.target = { url: "http://127.0.0.1:2", token: "t" };
  return new Ctx(cfg, "forward", { source: "g", target: "g" });
};

describe("전체 동기화(full)", () => {
  beforeAll(async () => {
    const { patchOptions } = await import("@/lib/config");
    patchOptions({ syncEnabled: true });
  });

  it("화면의 키를 보내도 full이면 충돌 항목을 쓰지 않고 이력은 수동으로 남긴다", async () => {
    const { runSync } = await import("@/lib/kinds");
    const entry = await runSync(await ctxOf(), "groups", ["clean", "conflict"], "manual", true);
    expect(fake.applied).toEqual(["clean"]);
    expect(entry.skipped).toBe(1);
    expect(entry.trigger).toBeUndefined();
  });

  it("선택 동기화(full 아님)는 고른 충돌 항목도 쓴다", async () => {
    const { runSync } = await import("@/lib/kinds");
    await runSync(await ctxOf(), "groups", ["clean", "conflict"]);
    expect(fake.applied).toEqual(["clean", "conflict"]);
  });
});

describe("lastWrites", () => {
  type G = typeof globalThis & { __dxLastWrite?: Record<string, string> };
  const base = { direction: "forward" as const, kind: "labels" as const, total: 1, failed: 0, results: [] };

  it("범위(종류|매핑)별로 올리고, 성공 0건 실행은 올리지 않는다", async () => {
    const { appendHistory, lastWrites } = await import("@/lib/history");
    const a = appendHistory({ ...base, mapping: { source: "a", target: "a" }, ok: 1 });
    appendHistory({ ...base, mapping: { source: "b", target: "b" }, ok: 0, failed: 1 });
    expect(lastWrites()["labels|a|a"]).toBe(a.at);
    expect(lastWrites()["labels|b|b"]).toBeUndefined();
    expect(lastWrites().labels).toBeUndefined();
  });

  it("다시 시작하면 이력에서 같은 키로 복원한다(성공 0건 제외)", async () => {
    const { lastWrites } = await import("@/lib/history");
    const before = { ...lastWrites() };
    (globalThis as G).__dxLastWrite = undefined;
    expect(lastWrites()["labels|a|a"]).toBe(before["labels|a|a"]);
    expect(lastWrites()["labels|b|b"]).toBeUndefined();
  });
});
