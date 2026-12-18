import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Entry } from "@/lib/context";
import type { SyncResult } from "@/lib/types";

// 설정·기준선·이력이 실제 data/ 에 쓰이지 않게 임시 폴더를 먼저 지정한 뒤 모듈을 불러온다
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dx-safety-"));
vi.stubEnv("DX_DATA_DIR", tmp);

// groups 종류 모듈을 가짜로 바꿔 실행기(lib/kinds/index.ts)의 항목 선택·검증 처리만 본다
const fake = vi.hoisted(() => ({
  applied: [] as string[],
  planCalls: 0,
  failVerify: false,
  forceSeen: undefined as boolean | undefined,
}));
vi.mock("@/lib/kinds/groups", () => {
  const item = (key: string, conflict?: string) => ({ key, title: key, type: "그룹", status: "different", changes: [], syncable: true, conflict });
  return {
    groups: {
      async plan() {
        fake.planCalls++;
        if (fake.planCalls % 2 === 0 && fake.failVerify) throw new Error("다시 읽기 실패");
        return [{ item: item("clean"), payload: null }, { item: item("conflict", "양쪽에서 수정됨"), payload: null }];
      },
      async apply(ctx: { cfg: { options: { allowForcePush: boolean } } }, entries: Entry<unknown>[]): Promise<SyncResult[]> {
        fake.forceSeen = ctx.cfg.options.allowForcePush;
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

describe("설정 저장", () => {
  it("토큰이 환경변수면 토큰을 입력해도 URL 변경을 거부한다", async () => {
    const { saveConfig } = await import("@/lib/config");
    const base = { target: { url: "" }, groupMappings: [] };
    saveConfig({ source: { url: "http://a.example", token: "file-token" }, ...base });
    vi.stubEnv("DX_SOURCE_TOKEN", "env-token");
    expect(() => saveConfig({ source: { url: "http://a.example" }, ...base })).not.toThrow();
    expect(() => saveConfig({ source: { url: "http://evil.example", token: "x" }, ...base })).toThrow("환경변수");
    vi.unstubAllEnvs();
    vi.stubEnv("DX_DATA_DIR", tmp);
  });

  it("임시 파일에 쓴 뒤 바꿔 끼워 임시 파일이 남지 않는다", async () => {
    const { patchOptions, loadConfig } = await import("@/lib/config");
    patchOptions({ syncEnabled: true });
    expect(loadConfig().options.syncEnabled).toBe(true);
    expect(fs.readdirSync(tmp).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("실행기", () => {
  beforeAll(async () => {
    const { patchOptions } = await import("@/lib/config");
    patchOptions({ syncEnabled: true, allowForcePush: true });
  });

  const ctxOf = async () => {
    const { Ctx } = await import("@/lib/context");
    const { loadConfig } = await import("@/lib/config");
    const cfg = loadConfig();
    cfg.source = { url: "http://127.0.0.1:1", token: "t" };
    cfg.target = { url: "http://127.0.0.1:2", token: "t" };
    return new Ctx(cfg, "forward", { source: "g", target: "g" });
  };

  it("사람이 keys로 고르면 충돌 항목도 쓴다", async () => {
    const { execute } = await import("@/lib/kinds");
    fake.failVerify = false;
    await execute(await ctxOf(), "groups", ["clean", "conflict"], "manual");
    expect(fake.applied).toEqual(["clean", "conflict"]);
    expect(fake.forceSeen).toBe(true);
  });

  it("auto(push-relay·스케줄러)는 keys가 있어도 충돌 항목과 강제 push를 건너뛴다", async () => {
    const { execute } = await import("@/lib/kinds");
    const entry = await execute(await ctxOf(), "groups", ["clean", "conflict"], "auto");
    expect(fake.applied).toEqual(["clean"]);
    expect(fake.forceSeen).toBe(false);
    expect(entry.skipped).toBe(1);
    expect(entry.conflicts).toBe(1);
  });

  it("스케줄러(keys 없음)가 충돌 항목을 건너뛰면 건너뜀 건수를 결과와 상단 최근 실행에 남긴다", async () => {
    const { execute } = await import("@/lib/kinds");
    const { syncStatus } = await import("@/lib/status");
    const entry = await execute(await ctxOf(), "groups", undefined, "auto");
    expect(fake.applied).toEqual(["clean"]);
    expect(entry).toMatchObject({ ok: 1, failed: 0, skipped: 0, conflicts: 1 });
    expect(syncStatus.recent?.gitlab?.[0]).toMatchObject({ kind: "groups", result: "ok", ok: 1, conflicts: 1 });
  });

  it("차례를 기다리는 동안 강제 push 허용을 끄면 요청 때 설정이 아니라 꺼진 값으로 쓴다", async () => {
    const { execute } = await import("@/lib/kinds");
    const { runInLane } = await import("@/lib/lanes");
    const { patchOptions } = await import("@/lib/config");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const blocker = runInLane("gitlab", "gitlab", { kind: "groups", group: "g", direction: "forward", trigger: "manual" }, () => held);
    const ctx = await ctxOf();
    expect(ctx.cfg.options.allowForcePush).toBe(true);
    const waiting = execute(ctx, "groups", ["clean"], "manual");
    patchOptions({ allowForcePush: false });
    release();
    await blocker;
    await waiting;
    expect(fake.forceSeen).toBe(false);
    patchOptions({ allowForcePush: true });
  });

  it("쓰기 뒤 검증이 실패해도 쓴 결과를 돌려주고 검증 실패를 표시한다", async () => {
    const { execute } = await import("@/lib/kinds");
    fake.failVerify = true;
    fake.planCalls = 0;
    const entry = await execute(await ctxOf(), "groups", ["clean"], "manual");
    expect(entry.ok).toBe(1);
    expect(entry.failed).toBe(1);
    expect(entry.results.find((r) => r.key === "verify")?.message).toContain("다시 읽기 실패");
  });
});

describe("GitLab API 리다이렉트", () => {
  let hits = 0;
  const other = http.createServer((_req, res) => {
    hits++;
    res.end("{}");
  });
  const origin = http.createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${(other.address() as net.AddressInfo).port}/api/v4/x` }).end();
  });
  beforeAll(async () => {
    await Promise.all([other, origin].map((s) => new Promise<void>((r) => s.listen(0, "127.0.0.1", r))));
  });
  afterAll(() => {
    other.close();
    origin.close();
  });

  it("따라가지 않고 오류로 올린다(토큰이 다른 출처로 가지 않음)", async () => {
    const { GitLab, GitLabError } = await import("@/lib/gitlab");
    const gl = new GitLab("source", `http://127.0.0.1:${(origin.address() as net.AddressInfo).port}`, "secret");
    const err = (await gl.get("/version").catch((e) => e)) as InstanceType<typeof GitLabError>;
    expect(err).toBeInstanceOf(GitLabError);
    expect(err.status).toBe(302);
    expect(hits).toBe(0);
  });
});

describe("askpass", () => {
  const ask = async (prompt: string) => {
    const { askpassPath } = await import("@/lib/askpass");
    const r = spawnSync("sh", [askpassPath(), prompt], {
      env: { ...process.env, DX_GIT_HOST: "gitlab.example.com", DX_GIT_USERNAME: "oauth2", DX_GIT_PASSWORD: "secret" },
      encoding: "utf8",
    });
    return { status: r.status, out: r.stdout.trim() };
  };

  it("설정된 호스트에는 답한다(스킴·포트가 달라도)", async () => {
    expect(await ask("Username for 'http://gitlab.example.com:8080': ")).toEqual({ status: 0, out: "oauth2" });
    expect(await ask("Password for 'https://oauth2@gitlab.example.com': ")).toEqual({ status: 0, out: "secret" });
  });

  it("다른 호스트·URL 없는 프롬프트에는 답하지 않는다", async () => {
    expect(await ask("Password for 'https://oauth2@evil.example.com': ")).toEqual({ status: 1, out: "" });
    expect(await ask("Password for 'https://gitlab.example.com.evil.com/x': ")).toEqual({ status: 1, out: "" });
    expect(await ask("Password: ")).toEqual({ status: 1, out: "" });
  });
});
