import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ctx, Entry, ScopeShare } from "@/lib/context";
import type { SyncResult } from "@/lib/types";

// 설정·기준선·이력이 실제 data/ 에 쓰이지 않게 임시 폴더를 먼저 지정한 뒤 모듈을 불러온다
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dx-verify-"));
vi.stubEnv("DX_DATA_DIR", tmp);

// 이슈·소스 종류를 가짜로 바꿔 실행기(lib/kinds/index.ts)의 검증 범위·목록 공유만 본다
const fake = vi.hoisted(() => ({
  calls: [] as { focus?: string[]; share: unknown; scopes: unknown }[],
  ok: new Set<string>(),
}));
vi.mock("@/lib/kinds/issues", () => {
  const KEYS = ["a::#1", "a::#2", "b::#1", "c::#1"];
  return {
    issues: {
      async plan(ctx: Ctx) {
        fake.calls.push({ focus: ctx.focus && [...ctx.focus].sort(), share: ctx.share, scopes: ctx.share.scopes });
        const after = fake.calls.length % 2 === 0;
        return KEYS.filter((k) => !ctx.focus || ctx.focus.has(k.slice(0, k.indexOf("::")))).map((key) => ({
          item: { key, title: key, status: after ? "same" : "different", changes: [], syncable: true },
          payload: null,
          // 쓰기 뒤에는 대상이 원본 값으로 맞춰진다
          snap: { origin: { title: `o-${key}` }, dest: { title: after ? `o-${key}` : `d-${key}` } },
        }));
      },
      async apply(_ctx: Ctx, entries: Entry<unknown>[]): Promise<SyncResult[]> {
        return entries.map((e) => ({ key: e.item.key, title: e.item.title, ok: fake.ok.has(e.item.key), action: "갱신" }));
      },
    },
  };
});
vi.mock("@/lib/kinds/repos", () => ({
  repos: {
    async plan(ctx: Ctx) {
      fake.calls.push({ focus: ctx.focus && [...ctx.focus].sort(), share: ctx.share, scopes: ctx.share.scopes });
      return [{ item: { key: "p::branch::main", title: "main", status: "missing", changes: [], syncable: true }, payload: null }];
    },
    async apply(_ctx: Ctx, entries: Entry<unknown>[]): Promise<SyncResult[]> {
      return entries.map((e) => ({ key: e.item.key, title: e.item.title, ok: false, action: "실패" }));
    },
  },
}));

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const mapping = { source: "g", target: "g" };
const ctxOf = async () => {
  const { Ctx } = await import("@/lib/context");
  const { loadConfig } = await import("@/lib/config");
  const cfg = loadConfig();
  cfg.source = { url: "http://127.0.0.1:1", token: "t" };
  cfg.target = { url: "http://127.0.0.1:2", token: "t" };
  return new Ctx(cfg, "forward", mapping);
};

beforeAll(async () => {
  const { patchOptions } = await import("@/lib/config");
  patchOptions({ syncEnabled: true });
});
beforeEach(() => {
  fake.calls = [];
});

describe("쓰기 뒤 검증", () => {
  it("성공한 항목의 프로젝트만 다시 비교하고, 성공한 항목마다 기준선을 남긴다", async () => {
    const { execute } = await import("@/lib/kinds");
    const { baselineKey, getBaseline } = await import("@/lib/baseline");
    const { hashSnap } = await import("@/lib/conflict");
    fake.ok = new Set(["a::#1", "c::#1"]);
    const entry = await execute(await ctxOf(), "issues");
    expect(entry.ok).toBe(2);
    expect(fake.calls.map((c) => c.focus)).toEqual([undefined, ["a", "c"]]);
    for (const k of ["a::#1", "c::#1"]) {
      const hash = hashSnap({ title: `o-${k}` });
      expect(getBaseline(baselineKey(mapping, "issues", k))).toMatchObject({ source: hash, target: hash });
    }
    // 실패한 항목(같은 프로젝트의 a::#2 포함)은 기준선을 남기지 않는다
    expect(getBaseline(baselineKey(mapping, "issues", "a::#2"))).toBeUndefined();
    expect(getBaseline(baselineKey(mapping, "issues", "b::#1"))).toBeUndefined();
  });

  it("선택 동기화는 고른 항목의 프로젝트만 비교한다", async () => {
    const { execute } = await import("@/lib/kinds");
    fake.ok = new Set(["b::#1"]);
    await execute(await ctxOf(), "issues", ["b::#1"]);
    expect(fake.calls.map((c) => c.focus)).toEqual([["b"], ["b"]]);
  });

  it("비교 때 읽은 그룹·프로젝트 목록을 검증에서 함께 쓴다", async () => {
    const { execute } = await import("@/lib/kinds");
    // 앞 테스트에서 기준선을 남긴 항목은 이번 비교에서 "대상에서 수정됨" 충돌이 되므로 아직 안 쓴 항목을 쓴다
    fake.ok = new Set(["a::#2"]);
    const ctx = await ctxOf();
    const scopes: ScopeShare["scopes"] = Promise.resolve({ groups: [], projects: [] });
    ctx.share.scopes = scopes;
    await execute(ctx, "issues");
    expect(fake.calls[1].share).toBe(ctx.share);
    expect(fake.calls[1].scopes).toBe(scopes);
  });

  it("소스를 쓰면(실패해도) 함께 쓰는 목록을 비워 다음 종류가 다시 읽게 한다", async () => {
    const { execute } = await import("@/lib/kinds");
    const ctx = await ctxOf();
    ctx.share.scopes = Promise.resolve({ groups: [], projects: [] });
    await execute(ctx, "repos");
    expect(ctx.share.scopes).toBeUndefined();
  });
});

describe("focusOf", () => {
  it("종류마다 키의 범위 부분을 뽑는다", async () => {
    const { focusOf } = await import("@/lib/kinds");
    expect(focusOf("repos", ["g/p::branch::feat/x", "g/p::project"])).toEqual(new Set(["g/p"]));
    expect(focusOf("mrs", ["p::!3", "p::dest!4"])).toEqual(new Set(["p"]));
    // 범위 있는 라벨 이름에 "::"가 들어가도 첫 "::" 앞까지가 범위다
    expect(focusOf("labels", ["project:a/b::prio::high", "group:::bug"])).toEqual(new Set(["project:a/b", "group:"]));
    expect(focusOf("variables", ["group:sub::KEY [*]"])).toEqual(new Set(["group:sub"]));
  });

  it("키에 범위가 없는 종류나 형식이 다른 키는 좁히지 않는다", async () => {
    const { focusOf } = await import("@/lib/kinds");
    expect(focusOf("groups", ["group:a"])).toBeUndefined();
    expect(focusOf("users", ["user:a@x"])).toBeUndefined();
    expect(focusOf("issues", ["a::#1", "이상한키"])).toBeUndefined();
  });
});

describe("라벨 등 범위 종류의 focus", () => {
  it("focus에 있는 그룹·프로젝트만 읽는다", async () => {
    const { labels } = await import("@/lib/kinds/scoped");
    const listed: string[] = [];
    const gl = {
      async getAll(p: string) {
        listed.push(p);
        return [];
      },
    };
    const ctx = {
      origin: gl,
      dest: gl,
      focus: new Set(["project:p"]),
      originScopes: async () => [
        { type: "group", rel: "", label: "(루트 그룹)", originId: 1, destId: 11 },
        { type: "project", rel: "p", label: "p", originId: 2, destId: 12 },
        { type: "project", rel: "q", label: "q", originId: 3, destId: 13 },
      ],
    } as unknown as Ctx;
    await labels.plan(ctx);
    expect(listed.sort()).toEqual(["/projects/12/labels", "/projects/2/labels"]);
  });
});
