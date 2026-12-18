import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { Baseline } from "@/lib/baseline";
import type { Config } from "@/lib/config";
import type { Entry } from "@/lib/context";
import type { DiffItem, ToolPair } from "@/lib/types";

const baselines = new Map<string, Baseline>();
vi.mock("@/lib/baseline", () => ({ getBaseline: (k: string) => baselines.get(k), setBaselines: () => {} }));
vi.mock("@/lib/history", () => ({ appendHistory: (e: unknown) => e, markWrite: () => {} }));
vi.mock("@/lib/debug-log", () => ({ dlog: () => undefined }));
vi.mock("@/lib/lanes", () => ({
  isStopped: () => false,
  overBudget: () => false,
  stopGeneration: () => 0,
  runStopSignal: () => undefined,
  reportRun: () => undefined,
  progressReporter: () => () => undefined,
  setBudget: () => undefined,
  setPhase: () => undefined,
  runInLane: (_l: string, _k: string, _s: unknown, fn: (run: unknown) => unknown) => fn({ startedAt: new Date().toISOString(), progress: 0 }),
}));

const { executeTool, runToolDiff } = await import("@/lib/tools/index");
const { ToolCtx } = await import("@/lib/tools/context");
const { nexus } = await import("@/lib/tools/nexus");
const { FOLDER_CLASS } = await import("@/lib/tools/jenkins-xml");
const { syncStatus } = await import("@/lib/status");

type Fake = { json: (u: string) => Promise<unknown>; text: (u: string, a?: boolean) => Promise<string | null>; request: (m: string, u: string, o?: unknown) => Promise<Response | null> };

function makeCtx(tool: "jenkins" | "nexus", origin: Fake, dest: Fake, over: Partial<ToolPair> = {}) {
  const pair: ToolPair = { name: "p", source: { url: "http://s", user: "u", token: "t" }, target: { url: "http://t", user: "u", token: "t" }, repositories: [], ...over };
  const cfg = { options: { syncEnabled: true }, jenkins: [pair], nexus: [pair] } as unknown as Config;
  const ctx = new ToolCtx(cfg, tool, "forward", pair);
  Object.assign(ctx, { origin, dest });
  return ctx;
}

/** /job/A/job/B/... 형태의 주소를 A/B 경로로 바꿔 메모리의 job 목록으로 답하는 가짜 Jenkins */
function fakeJenkins(items: Record<string, string>) {
  const writes: string[] = [];
  const pathOf = (u: string) =>
    u.split(/\/(api\/json|config\.xml|createItem)/)[0].replace(/^\/job\//, "").split("/job/").map(decodeURIComponent).join("/");
  const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const cls = (p: string) => (items[p].startsWith("<com.cloudbees") ? FOLDER_CLASS : "hudson.model.FreeStyleProject");
  const http: Fake = {
    json: async (u) => ({
      jobs: Object.keys(items)
        .filter((p) => parentOf(p) === pathOf(u))
        .map((p) => ({ name: p.slice(p.lastIndexOf("/") + 1), _class: cls(p) })),
    }),
    text: async (u, allow404) => {
      const x = items[pathOf(u)];
      if (x === undefined && !allow404) throw new Error("404");
      return x ?? null;
    },
    request: async (m, u) => {
      const p = pathOf(u);
      if (m === "GET") return items[p] === undefined ? null : new Response(JSON.stringify({ _class: cls(p) }));
      writes.push(`${m} ${u}`);
      const name = new URL(u, "http://x").searchParams.get("name");
      if (u.includes("/createItem") && name) items[p ? `${p}/${name}` : name] = name === "F" ? FOLDER_XML : JOB_XML;
      return new Response("");
    },
  };
  return { http, writes };
}

const FOLDER_XML = "<com.cloudbees.hudson.plugins.folder.Folder><description>f</description></com.cloudbees.hudson.plugins.folder.Folder>";
const JOB_XML = "<project><description>j</description></project>";

describe("Jenkins: 대상에서 지운 상위 폴더 아래 새 job", () => {
  beforeEach(() => {
    baselines.clear();
    // F 는 맞춘 적이 있고(기준선 있음) 대상에서 지워졌다. J 는 그 뒤 원본에 새로 생긴 job
    baselines.set("jenkins|p|job:F", { source: { config: "x" }, target: { config: "x" } });
  });
  const setup = () => {
    const origin = fakeJenkins({ F: FOLDER_XML, "F/J": JOB_XML });
    const dest = fakeJenkins({});
    return { ctx: makeCtx("jenkins", origin.http, dest.http), writes: dest.writes };
  };

  it("비교에서 하위 새 job도 충돌로 두고, 전체 동기화는 폴더를 다시 만들지 않는다", async () => {
    const { ctx, writes } = setup();
    const { items } = await runToolDiff(ctx);
    expect(items.find((i) => i.key === "job:F")?.conflict).toContain("대상에서 삭제됨");
    expect(items.find((i) => i.key === "job:F/J")?.conflict).toContain("상위 'F'");
    const res = await executeTool(ctx);
    expect(res.total).toBe(0);
    expect(writes).toEqual([]);
  });

  it("하위 job만 골라도 쓰지 않는다(상위 폴더를 함께 골라야 씀)", async () => {
    const { ctx, writes } = setup();
    const res = await executeTool(ctx, ["job:F/J"]);
    expect(res.total).toBe(0);
    expect(res.skipped).toBe(1);
    expect(writes).toEqual([]);
  });

  it("폴더를 함께 고르면 기존 충돌 규칙대로 폴더와 job을 쓴다", async () => {
    const { ctx, writes } = setup();
    const res = await executeTool(ctx, ["job:F", "job:F/J"]);
    expect(res.ok).toBe(2);
    expect(writes).toEqual(["POST /createItem?name=F", "POST /job/F/createItem?name=J"]);
  });

  it("기준선 없는 상위 폴더(처음 만드는 폴더)는 전체 동기화에서 함께 만든다", async () => {
    baselines.clear();
    const origin = fakeJenkins({ F: FOLDER_XML, "F/J": JOB_XML });
    const dest = fakeJenkins({});
    const res = await executeTool(makeCtx("jenkins", origin.http, dest.http));
    expect(res.ok).toBe(2);
    expect(dest.writes).toHaveLength(2);
  });
});

type P = { repo: string; format?: string; path: string; plannedDest?: { path: string; sha1?: string } | null; has?: { sha1: boolean; md5: boolean } };
const asset = (path: string, status: DiffItem["status"], repo = "r"): Entry<P> => ({
  item: { key: `asset:${repo}/${path}`, scope: repo, title: path, status, changes: [], syncable: true },
  payload: { repo, format: "maven2", path, plannedDest: status === "different" ? { path, sha1: "old" } : null, has: { sha1: true, md5: false } },
});

describe("Nexus: 메타데이터 미루기(hold)", () => {
  const hold = nexus.hold! as unknown as (c: Entry<P>[], p: Entry<P>[]) => Entry<P>[];
  const jar1 = asset("com/ex/app/1.0/app-1.0.jar", "missing");
  const jar2 = asset("com/ex/app/2.0/app-2.0.jar", "missing");
  const meta = asset("com/ex/app/maven-metadata.xml", "missing");
  const verMeta = asset("com/ex/app/1.0/maven-metadata.xml", "different");
  const other = asset("com/ex/lib/maven-metadata.xml", "different");

  it("상한·충돌로 빠진 새 내용 파일이 하위에 있으면 메타데이터를 뺀다", () => {
    const planned = [jar1, jar2, meta, verMeta, other];
    expect(hold([jar1, meta, verMeta, other], planned)).toEqual([jar1, verMeta, other]);
  });

  it("남은 파일이 이미 대상에 있는 파일(다름)뿐이거나 다른 저장소면 미루지 않는다", () => {
    const changed = asset("com/ex/app/2.0/app-2.0.jar", "different");
    const otherRepo = asset("com/ex/app/2.0/app-2.0.jar", "missing", "r2");
    expect(hold([jar1, meta], [jar1, changed, otherRepo, meta])).toEqual([jar1, meta]);
  });
});

describe("Nexus: 내용 파일 쓰기 직전 대상 재확인", () => {
  const run = async (e: Entry<P>, dest: Partial<Fake>) => {
    const origin: Fake = { json: async () => ({}), text: async () => null, request: async () => new Response("abc") };
    const puts: string[] = [];
    const d: Fake = {
      json: async () => ({ items: [], continuationToken: null }),
      text: async () => null,
      request: async (m, u) => {
        if (m === "PUT") puts.push(u);
        return m === "PUT" ? new Response("") : null;
      },
      ...dest,
    };
    const ctx = makeCtx("nexus", origin, d);
    const [r] = await nexus.apply(ctx, [e as never]);
    return { r, puts };
  };

  it("비교 때 없던 파일이 대상에 생겼으면 쓰지 않는다", async () => {
    const { r, puts } = await run(asset("a/b/c/1.0/c-1.0.jar", "missing"), {
      request: async (m) => (m === "HEAD" ? new Response(null) : new Response("")),
    });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("대상에 생겨");
    expect(puts).toEqual([]);
  });

  it("다름인 파일의 대상 체크섬이 비교 이후 바뀌었으면 쓰지 않는다", async () => {
    const path = "a/b/c/1.0/c-1.0.jar";
    const { r, puts } = await run(asset(path, "different"), {
      request: async (m) => (m === "HEAD" ? new Response(null) : new Response("")),
      json: async () => ({ items: [{ path: `/${path}`, checksum: { sha1: "new" } }], continuationToken: null }),
    });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("대상 파일이 바뀌어");
    expect(puts).toEqual([]);
  });

  it("대상 체크섬이 비교 때와 같으면 덮어쓴다", async () => {
    const path = "a/b/c/1.0/c-1.0.jar";
    const puts: string[] = [];
    const { r } = await run(asset(path, "different"), {
      request: async (m, u) => {
        if (m === "PUT") puts.push(u);
        return new Response(m === "HEAD" ? null : "");
      },
      json: async () => ({ items: [{ path, checksum: { sha1: "old" } }], continuationToken: null }),
    });
    expect(r).toMatchObject({ ok: true, action: "덮어씀" });
    expect(puts).toHaveLength(1);
  });

  it("대상에 여전히 없으면 올린다", async () => {
    const { r, puts } = await run(asset("a/b/c/1.0/c-1.0.jar", "missing"), {});
    expect(r).toMatchObject({ ok: true, action: "업로드" });
    expect(puts).toHaveLength(1);
  });
});

describe("Jenkins: 같은 깊이 동시 쓰기", () => {
  it("같은 상위 폴더 아래 job을 동시에 써도 폴더는 한 번만 만든다", async () => {
    baselines.clear();
    const origin = fakeJenkins({ F: FOLDER_XML, "F/A": JOB_XML, "F/B": JOB_XML, "F/C": JOB_XML });
    const dest = fakeJenkins({});
    const res = await executeTool(makeCtx("jenkins", origin.http, dest.http), ["job:F/A", "job:F/B", "job:F/C"]);
    expect(res.ok).toBe(3);
    expect(dest.writes.filter((w) => w === "POST /createItem?name=F")).toHaveLength(1);
    expect(dest.writes).toHaveLength(4);
    // 결과는 입력(비교) 순서대로
    expect(res.results.map((r) => r.key)).toEqual(["job:F/A", "job:F/B", "job:F/C"]);
  });
});

describe("Nexus: 선택 비교의 검색 묶기", () => {
  const fakeNexus = (format: string, assets: string[]) => {
    const searches: string[] = [];
    const http: Fake = {
      json: async (u) => {
        if (u.endsWith("/repositories")) return [{ name: "r", format, type: "hosted" }];
        searches.push(u);
        const q = new URL(u, "http://x").searchParams;
        const name = q.get("name");
        const items = assets
          .filter((p) => (name ? p === name || `/${p}` === name : p.startsWith(`${q.get("maven.groupId")!.replaceAll(".", "/")}/${q.get("maven.artifactId")}/${q.get("maven.baseVersion")}/`)))
          .map((p) => ({ path: p, checksum: { sha1: "s" } }));
        return { items, continuationToken: null };
      },
      text: async () => null,
      request: async () => null,
    };
    return { http, searches };
  };

  it("maven2: 같은 groupId·artifactId·버전의 파일은 질의 하나로 찾는다", async () => {
    const files = ["com/ex/app/1.0/app-1.0.jar", "com/ex/app/1.0/app-1.0.pom", "com/ex/app/1.0/app-1.0-sources.jar", "com/ex/lib/2.0/lib-2.0.jar"];
    const origin = fakeNexus("maven2", files);
    const dest = fakeNexus("maven2", []);
    const only = new Set(files.map((p) => `asset:r/${p}`));
    const entries = await nexus.plan(makeCtx("nexus", origin.http, dest.http), only);
    expect(entries.map((e) => e.item.status)).toEqual(["missing", "missing", "missing", "missing"]);
    expect(origin.searches).toHaveLength(2);
    expect(dest.searches).toHaveLength(2);
  });

  it("raw: 첫 질의로 찾은 경로는 다음 질의(앞에 / 붙인 이름)를 보내지 않는다", async () => {
    const origin = fakeNexus("raw", ["a/x.txt", "a/y.txt"]);
    const dest = fakeNexus("raw", ["a/x.txt"]);
    const entries = await nexus.plan(makeCtx("nexus", origin.http, dest.http), new Set(["asset:r/a/x.txt", "asset:r/a/y.txt"]));
    expect(entries.map((e) => [e.item.title, e.item.status])).toEqual([["a/x.txt", "same"], ["a/y.txt", "missing"]]);
    expect(origin.searches).toHaveLength(2);
    // 대상의 y 는 두 질의로 못 찾고 HEAD 로 없음을 확인한다
    expect(dest.searches).toHaveLength(3);
  });

  it("찾을 방법이 없는 경로(메타데이터)가 섞이면 검색 없이 목록 전체로 넘어간다", async () => {
    const origin = fakeNexus("maven2", []);
    const dest = fakeNexus("maven2", []);
    const listed: string[] = [];
    const list = (f: ReturnType<typeof fakeNexus>) => {
      const json = f.http.json;
      f.http.json = async (u) => (u.includes("/v1/assets?") ? (listed.push(u), { items: [], continuationToken: null }) : json(u));
    };
    list(origin);
    list(dest);
    await nexus.plan(makeCtx("nexus", origin.http, dest.http), new Set(["asset:r/com/ex/app/1.0/app-1.0.jar", "asset:r/com/ex/app/maven-metadata.xml"]));
    expect(origin.searches).toEqual([]);
    expect(listed).toHaveLength(2);
  });
});

describe("Nexus: 전체 동기화 직후 비교는 목록을 다시 읽지 않는다", () => {
  const fakeList = (files: string[]) => {
    const lists: string[] = [];
    const http: Fake = {
      json: async (u) => {
        if (u.endsWith("/repositories")) return [{ name: "r", format: "raw", type: "hosted" }];
        if (u.includes("/v1/assets?")) lists.push(u);
        return { items: files.map((p) => ({ path: p, checksum: { sha1: "s" } })), continuationToken: null };
      },
      text: async () => null,
      // 원본 GET 은 내용, 대상 HEAD 는 없음, PUT 은 성공
      request: async (m) => (m === "GET" ? new Response("abc") : m === "PUT" ? new Response("") : null),
    };
    return { http, lists };
  };
  // runInLane 이 끝날 때 완료 횟수를 올리는 것을 흉내 낸다
  const finishRun = () => (syncStatus.done.nexus = (syncStatus.done.nexus ?? 0) + 1);

  it("쓴 항목을 동일로 바꾼 실행 시작 때 목록을 한 번만 돌려주고, 그다음 비교는 새로 읽는다", async () => {
    baselines.clear();
    const origin = fakeList(["a/x.txt", "a/y.txt"]);
    const dest = fakeList(["a/y.txt"]);
    const ctx = makeCtx("nexus", origin.http, dest.http);
    const res = await executeTool(ctx);
    finishRun();
    expect(res.ok).toBe(1);
    expect(origin.lists).toHaveLength(1);
    const { items: after } = await runToolDiff(ctx);
    // 가짜 서버는 설정 API를 흉내 내지 않으므로 설정 항목(읽기 실패 안내)은 빼고 본다
    expect(after.filter((i) => !i.key.startsWith("config")).map((i) => [i.title, i.status])).toEqual([["a/x.txt", "same"], ["a/y.txt", "same"]]);
    expect(origin.lists).toHaveLength(1);
    // 한 번 쓰면 버린다: 다시 비교하면 실제 목록을 읽는다(대상에 x 가 없으므로 없음)
    expect((await runToolDiff(ctx)).items.find((i) => i.title === "a/x.txt")?.status).toBe("missing");
    expect(origin.lists).toHaveLength(2);
  });

  it("그 뒤 같은 도구의 다른 실행이 끝났거나 선택 동기화였으면 목록을 새로 읽는다", async () => {
    baselines.clear();
    const origin = fakeList(["a/x.txt"]);
    const ctx = makeCtx("nexus", origin.http, fakeList([]).http);
    await executeTool(ctx);
    finishRun();
    finishRun();
    await runToolDiff(ctx);
    expect(origin.lists).toHaveLength(2);
    // 선택 동기화(raw 는 검색으로 찾는다)는 넘기지 않는다
    await executeTool(ctx, ["asset:r/a/x.txt"]);
    finishRun();
    await runToolDiff(ctx);
    expect(origin.lists).toHaveLength(3);
  });
});

describe("Nexus: 앞으로도 자동으로 쓰지 않을 파일은 메타데이터를 미루지 않는다", () => {
  const hold = nexus.hold! as unknown as (c: Entry<P>[], p: Entry<P>[]) => Entry<P>[];
  const meta = asset("com/ex/app/maven-metadata.xml", "different");

  it("대상에서 삭제됨(충돌)·쓸 수 없는 새 내용 파일은 세지 않는다", () => {
    const deleted = asset("com/ex/app/1.0/app-1.0.jar", "missing");
    deleted.item.conflict = "대상에서 삭제됨(마지막 동기화 이후): 동기화하면 다시 생김";
    const blocked = asset("com/ex/app/3.0/app-3.0.jar", "missing");
    blocked.item.syncable = false;
    expect(hold([meta], [deleted, blocked, meta])).toEqual([meta]);
  });

  it("상한으로 이번에 못 쓴 새 내용 파일은 여전히 미룬다", () => {
    const later = asset("com/ex/app/2.0/app-2.0.jar", "missing");
    expect(hold([meta], [later, meta])).toEqual([]);
  });
});

describe("Nexus: 내용 파일 실패의 메타데이터 차단 범위", () => {
  it("같은 저장소의 해당 디렉터리·상위·루트 메타데이터만 막고 다른 저장소는 막지 않는다", async () => {
    const jar = asset("com/ex/app/1.0/app-1.0.jar", "missing");
    const metas = [
      asset("com/ex/app/1.0/maven-metadata.xml", "missing"),
      asset("maven-metadata.xml", "missing"),
      asset("com/ex/app/1.0/maven-metadata.xml", "missing", "r2"),
      asset("maven-metadata.xml", "missing", "r2"),
    ];
    const origin: Fake = { json: async () => ({}), text: async () => null, request: async () => new Response("abc") };
    const puts: string[] = [];
    const dest: Fake = {
      json: async () => ({}),
      text: async () => null,
      request: async (m, u) => {
        if (m !== "PUT") return null;
        if (u.endsWith(".jar")) throw new Error("PUT 실패");
        puts.push(u);
        return new Response("");
      },
    };
    const results = await nexus.apply(makeCtx("nexus", origin, dest), [jar, ...metas] as never);
    const byKey = (e: Entry<P>) => results.find((r) => r.key === e.item.key && r.title.includes(e.payload.repo))!;
    expect(results.find((r) => r.key === jar.item.key)?.ok).toBe(false);
    expect(byKey(metas[0])).toMatchObject({ ok: false, message: expect.stringContaining("메타데이터를 올리지 않음") });
    expect(byKey(metas[1])).toMatchObject({ ok: false, message: expect.stringContaining("메타데이터를 올리지 않음") });
    expect(byKey(metas[2]).ok).toBe(true);
    expect(byKey(metas[3]).ok).toBe(true);
    expect(puts).toEqual(["/repository/r2/com/ex/app/1.0/maven-metadata.xml", "/repository/r2/maven-metadata.xml"]);
  });
});

describe("선택 동기화에서 미룬 항목 집계", () => {
  it("hold 로 빠진 항목은 건너뜀에만 세고 다음 실행으로 넘김(remaining)에는 세지 않는다", async () => {
    baselines.clear();
    const lists = (files: string[]): Fake => ({
      json: async (u) =>
        u.endsWith("/repositories") ? [{ name: "r", format: "raw", type: "hosted" }] : { items: files.map((p) => ({ path: p, checksum: { sha1: "s" } })), continuationToken: null },
      text: async () => null,
      request: async (m) => (m === "GET" ? new Response("abc") : m === "PUT" ? new Response("") : null),
    });
    const spy = vi.spyOn(nexus, "hold").mockImplementation((chosen) => chosen.slice(0, 1));
    try {
      const res = await executeTool(makeCtx("nexus", lists(["a/x.txt", "a/y.txt"]), lists([])), ["asset:r/a/x.txt", "asset:r/a/y.txt"]);
      expect(res.ok).toBe(1);
      expect(res.skipped).toBe(1);
      expect(res.remaining).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("Nexus: 동기화 직후 비교 결과는 연결 설정이 같을 때만 쓴다", () => {
  it("토큰·저장소 목록이 바뀐 연결은 목록을 새로 읽고, 키에 토큰 원문을 넣지 않는다", async () => {
    baselines.clear();
    const lists: string[] = [];
    const http = (files: string[]): Fake => ({
      json: async (u) => {
        if (u.endsWith("/repositories")) return [{ name: "r", format: "raw", type: "hosted" }];
        if (u.includes("/v1/assets?")) lists.push(u);
        return { items: files.map((p) => ({ path: p, checksum: { sha1: "s" } })), continuationToken: null };
      },
      text: async () => null,
      request: async (m) => (m === "GET" ? new Response("abc") : m === "PUT" ? new Response("") : null),
    });
    const origin = http(["a/x.txt"]);
    const dest = http([]);
    const secret = { url: "http://t", user: "u", token: "secret-token-value" };
    await executeTool(makeCtx("nexus", origin, dest, { target: secret }));
    syncStatus.done.nexus = (syncStatus.done.nexus ?? 0) + 1;
    const keys = [...(globalThis as unknown as { __dxToolAfterSync: Map<string, unknown> }).__dxToolAfterSync.keys()];
    expect(keys.some((k) => k.includes("secret-token-value"))).toBe(false);
    const before = lists.length;
    // 토큰만 바꾼 연결
    await runToolDiff(makeCtx("nexus", origin, dest, { target: { ...secret, token: "other" } }));
    expect(lists.length).toBe(before + 2);
    // 저장소 목록만 바꾼 연결
    await runToolDiff(makeCtx("nexus", origin, dest, { target: secret, repositories: ["r"] }));
    expect(lists.length).toBe(before + 4);
    // 같은 설정이면 동기화 직후 결과를 쓴다
    await runToolDiff(makeCtx("nexus", origin, dest, { target: secret }));
    expect(lists.length).toBe(before + 4);
  });
});

describe("Jenkins: 같은 실행에서 실패한 폴더 아래 항목", () => {
  it("폴더가 쓰기 직전 확인에 실패하면 하위 job은 폴더를 만들지 않고 그 사유로 실패한다", async () => {
    baselines.clear();
    const origin = fakeJenkins({ F: FOLDER_XML, "F/J": JOB_XML });
    const dest = fakeJenkins({});
    // 비교 뒤 원본 폴더 설정이 바뀐다(두 번째 읽기부터 다른 내용)
    const text = origin.http.text;
    let reads = 0;
    origin.http.text = async (u, a) => (u === "/job/F/config.xml" && reads++ > 0 ? FOLDER_XML.replace(">f<", ">g<") : text(u, a));
    const res = await executeTool(makeCtx("jenkins", origin.http, dest.http), ["job:F", "job:F/J"]);
    expect(res.results.find((r) => r.key === "job:F")).toMatchObject({ ok: false, message: expect.stringContaining("원본이 바뀌어") });
    expect(res.results.find((r) => r.key === "job:F/J")).toMatchObject({ ok: false, message: expect.stringContaining("상위 폴더 'F'") });
    expect(dest.writes).toEqual([]);
  });
});

const { ToolError } = await import("@/lib/tools/http");

/** 목록 API(assets)·검색 없이 메모리 파일로 답하는 가짜 Nexus(maven2). 저장소 이름 → 경로 목록 */
function fakeRepoNexus(repos: Record<string, string[]>, format = "maven2") {
  const puts: string[] = [];
  const http: Fake = {
    json: async (u) => {
      if (u.endsWith("/repositories")) return Object.keys(repos).map((name) => ({ name, format, type: "hosted" }));
      const repo = new URL(u, "http://x").searchParams.get("repository")!;
      return { items: (repos[repo] ?? []).map((p) => ({ path: p, checksum: { sha1: "s" } })), continuationToken: null };
    },
    text: async () => null,
    request: async (m, u) => {
      if (m === "PUT") {
        puts.push(u);
        return new Response("");
      }
      // 있는 파일만 GET·HEAD 에 답한다
      const [, , repo, ...rest] = u.split("/");
      if (!repos[repo]?.includes(rest.join("/"))) return null;
      return new Response(m === "GET" ? "abc" : null);
    },
  };
  return { http, puts };
}

describe("Nexus: 선택 동기화의 메타데이터 미루기", () => {
  const meta = "com/ex/app/maven-metadata.xml";
  const jar1 = "com/ex/app/1.0/app-1.0.jar";
  const jar2 = "com/ex/app/2.0/app-2.0.jar";

  it("메타데이터만 고르면 하위 버전의 대상에 없는 내용 파일을 보고 보류하고 사유를 남긴다", async () => {
    baselines.clear();
    const origin = fakeRepoNexus({ r: [jar1, jar2, meta] });
    const dest = fakeRepoNexus({ r: [jar1] });
    const res = await executeTool(makeCtx("nexus", origin.http, dest.http), [`asset:r/${meta}`]);
    expect(dest.puts).toEqual([]);
    expect(res.skipped).toBe(1);
    expect(res.results).toEqual([expect.objectContaining({ key: `asset:r/${meta}`, ok: false, action: "건너뜀", message: expect.stringContaining("메타데이터를 미룸") })]);
  });

  it("하위 내용 파일이 모두 대상에 있으면 메타데이터를 올린다", async () => {
    baselines.clear();
    const origin = fakeRepoNexus({ r: [jar1, meta] });
    const dest = fakeRepoNexus({ r: [jar1] });
    const res = await executeTool(makeCtx("nexus", origin.http, dest.http), [`asset:r/${meta}`]);
    expect(res.ok).toBe(1);
    expect(dest.puts).toEqual([`/repository/r/${meta}`]);
  });
});

describe("Nexus: 내용 파일 쓰기 직전 확인 실패", () => {
  it("대상에 없던 내용 파일의 HEAD 확인이 실패해도 같은 디렉터리 메타데이터를 올리지 않는다", async () => {
    const jar = asset("com/ex/app/1.0/app-1.0.jar", "missing");
    const meta = asset("com/ex/app/1.0/maven-metadata.xml", "missing");
    const origin: Fake = { json: async () => ({}), text: async () => null, request: async () => new Response("abc") };
    const puts: string[] = [];
    const dest: Fake = {
      json: async () => ({}),
      text: async () => null,
      request: async (m, u) => {
        if (m === "HEAD" && u.endsWith(".jar")) throw new ToolError("target", 0, "연결 실패");
        if (m === "PUT") puts.push(u);
        return m === "PUT" ? new Response("") : null;
      },
    };
    const results = await nexus.apply(makeCtx("nexus", origin, dest), [jar, meta] as never);
    expect(results.map((r) => r.ok)).toEqual([false, false]);
    expect(results[1].message).toContain("메타데이터를 올리지 않음");
    expect(puts).toEqual([]);
  });
});

describe("Nexus: 검색으로 확인할 수 없는 다름 파일", () => {
  // maven2 4단 미만 경로는 검색 질의를 만들 수 없다
  const path = "tools/x.jar";
  const sha = (s: string) => createHash("sha1").update(s).digest("hex");
  const run = async (destGet: () => Response) => {
    const e = asset(path, "different");
    e.payload.plannedDest = { path, sha1: sha("old") };
    const origin: Fake = { json: async () => ({}), text: async () => null, request: async () => new Response("new") };
    const puts: string[] = [];
    const dest: Fake = {
      json: async () => ({ items: [], continuationToken: null }),
      text: async () => null,
      request: async (m, u) => {
        if (m === "PUT") return (puts.push(u), new Response(""));
        return m === "HEAD" ? new Response(null) : destGet();
      },
    };
    const [r] = await nexus.apply(makeCtx("nexus", origin, dest), [e as never]);
    return { r, puts };
  };

  it("내려받은 대상 체크섬이 비교 때와 같으면 덮어쓴다", async () => {
    const { r, puts } = await run(() => new Response("old"));
    expect(r).toMatchObject({ ok: true, action: "덮어씀" });
    expect(puts).toHaveLength(1);
  });

  it("내려받은 대상 체크섬이 바뀌었으면 쓰지 않는다", async () => {
    const { r, puts } = await run(() => new Response("changed"));
    expect(r.message).toContain("대상 파일이 바뀌어");
    expect(puts).toEqual([]);
  });

  it("크기 상한을 넘으면 내려받지 않고 실패한다", async () => {
    const { r, puts } = await run(() => new Response("old", { headers: { "content-length": String(1024 ** 3) } }));
    expect(r.ok).toBe(false);
    expect(r.message).toContain("쓰기 전 확인을 할 수 없어");
    expect(puts).toEqual([]);
  });
});

describe("Nexus: 403은 그 저장소만 막는다", () => {
  it("한 저장소의 403 뒤에도 다른 저장소 파일은 쓴다", async () => {
    const a1 = asset("a/1.txt", "missing", "r");
    const a2 = asset("a/2.txt", "missing", "r");
    const b1 = asset("a/1.txt", "missing", "r2");
    const origin: Fake = { json: async () => ({}), text: async () => null, request: async () => new Response("abc") };
    const puts: string[] = [];
    const dest: Fake = {
      json: async () => ({}),
      text: async () => null,
      request: async (m, u) => {
        if (m !== "PUT") return null;
        if (u.startsWith("/repository/r/")) throw new ToolError("target", 403, "target PUT → 403");
        puts.push(u);
        return new Response("");
      },
    };
    const results = await nexus.apply(makeCtx("nexus", origin, dest), [a1, a2, b1] as never);
    expect(results.map((r) => r.ok)).toEqual([false, false, true]);
    expect(results[1].message).toContain("같은 범위(r)");
    expect(puts).toEqual(["/repository/r2/a/1.txt"]);
  });
});

describe("Nexus: 저장소 하나의 목록 조회 실패", () => {
  it("그 저장소만 안내 항목으로 남기고 나머지 저장소는 비교한다", async () => {
    const origin = fakeRepoNexus({ bad: [], good: ["a/x.txt"] }, "raw");
    const json = origin.http.json;
    origin.http.json = async (u) => {
      if (u.includes("repository=bad")) throw new ToolError("source", 500, "source GET /service/rest/v1/assets → 500");
      return json(u);
    };
    const dest = fakeRepoNexus({ bad: [], good: [] }, "raw");
    const { items } = await runToolDiff(makeCtx("nexus", origin.http, dest.http));
    expect(items.find((i) => i.key === "repo:bad")).toMatchObject({ syncable: false, note: expect.stringContaining("파일 목록을 읽지 못해") });
    expect(items.find((i) => i.key === "asset:good/a/x.txt")?.status).toBe("missing");
  });
});

describe("Nexus: 성공 없는 실행은 직후 비교에 넘기지 않는다", () => {
  it("모두 실패하면 다시 비교가 목록을 새로 읽고, 넘길 때는 목록을 읽은 시각을 비교 시각으로 준다", async () => {
    baselines.clear();
    const lists: string[] = [];
    const http = (files: string[], putFails = false): Fake => ({
      json: async (u) => {
        if (u.endsWith("/repositories")) return [{ name: "r", format: "raw", type: "hosted" }];
        if (u.includes("/v1/assets?")) lists.push(u);
        return { items: files.map((p) => ({ path: p, checksum: { sha1: "s" } })), continuationToken: null };
      },
      text: async () => null,
      request: async (m) => {
        if (m === "PUT" && putFails) throw new ToolError("target", 500, "PUT 실패");
        return m === "GET" ? new Response("abc") : m === "PUT" ? new Response("") : null;
      },
    });
    const ctx = makeCtx("nexus", http(["a/x.txt"]), http([], true), { name: "nofresh" });
    const res = await executeTool(ctx);
    syncStatus.done.nexus = (syncStatus.done.nexus ?? 0) + 1;
    expect(res.ok).toBe(0);
    const before = lists.length;
    await runToolDiff(ctx);
    expect(lists.length).toBe(before + 2);

    // 성공이 있으면 넘기고, 비교 시각은 실행이 목록을 읽은 시각(실행 끝난 뒤가 아님)
    const ok = makeCtx("nexus", http(["a/x.txt"]), http([]), { name: "fresh" });
    const t0 = new Date().toISOString();
    await executeTool(ok);
    syncStatus.done.nexus = (syncStatus.done.nexus ?? 0) + 1;
    await new Promise((r) => setTimeout(r, 5));
    const t1 = new Date().toISOString();
    const after = await runToolDiff(ok);
    expect(after.at >= t0 && after.at < t1).toBe(true);
  });
});

describe("Jenkins: 비교 때 있던 상위 폴더가 쓰기 전에 사라짐", () => {
  it("다시 만들지 않고 실패한다", async () => {
    baselines.clear();
    const origin = fakeJenkins({ F: FOLDER_XML, "F/J": JOB_XML });
    const destItems: Record<string, string> = { F: FOLDER_XML };
    const dest = fakeJenkins(destItems);
    const text = dest.http.text;
    // 쓰기 직전 확인(대상 J 읽기) 때 F 를 지운다
    dest.http.text = async (u, a) => {
      if (u === "/job/F/job/J/config.xml") delete destItems.F;
      return text(u, a);
    };
    const res = await executeTool(makeCtx("jenkins", origin.http, dest.http), ["job:F/J"]);
    expect(res.results[0]).toMatchObject({ ok: false, message: expect.stringContaining("상위 폴더 'F'가 사라져") });
    expect(dest.writes).toEqual([]);
  });
});
