import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Baseline } from "@/lib/baseline";
import type { Config } from "@/lib/config";
import type { ToolPair } from "@/lib/types";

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
const { rebuildTiming } = await import("@/lib/tools/nexus-rebuild");
rebuildTiming.pollMs = 5;

type Obj = Record<string, unknown>;
const sha1 = (b: Buffer) => createHash("sha1").update(b).digest("hex");

/** 3.18.1 원본: 설정 REST가 없고(404) ExtDirect read로만 읽힌다. 3.98 대상: 설정 REST. 받은 요청을 기록한다 */
function state() {
  return {
    repos: [] as Obj[], // REST 모양(3.98) 또는 RepositoryXO(3.18, attributes)
    blobstores: ["default"],
    privileges: [] as Obj[],
    roles: [] as Obj[],
    users: [] as Obj[],
    realms: ["NexusAuthenticatingRealm", "NexusAuthorizingRealm"],
    available: ["NexusAuthenticatingRealm", "NexusAuthorizingRealm", "DockerToken", "NpmToken"],
    anonymous: { enabled: false, userId: "anonymous", realmName: "NexusAuthorizingRealm" } as Obj,
    files: new Map<string, Buffer>(), // "repo/path"
    tasks: new Map<string, Obj>(),
    taskApi: true,
    /** npm 업로드 때 tgz 내용으로 정할 경로(가짜: 원본과 같은 경로) */
    npmPath: (repo: string, bytes: Buffer) => `${repo}/${bytes.toString().split("|")[0]}`,
    log: [] as string[],
    bodies: [] as string[],
    uploads: [] as { field: string; filename: string; length: number }[],
  };
}
type State = ReturnType<typeof state>;

async function fakeNexus(legacy: boolean, s: State) {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const u = new URL(req.url!, "http://x");
    const p = decodeURIComponent(u.pathname);
    const m = req.method!;
    s.log.push(`${m} ${u.pathname}${u.search}`);
    if (body.length && !String(req.headers["content-type"]).startsWith("multipart")) s.bodies.push(body.toString());
    const json = (v: unknown, code = 200) => res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(v));
    const none = (code = 404) => res.writeHead(code).end();
    const R = "/service/rest/v1";
    if (m === "GET" && p === `${R}/repositories`) return json(s.repos.map((r) => ({ name: r.name, format: r.format, type: r.type })));
    if (p.startsWith("/repository/")) {
      const k = p.slice("/repository/".length);
      if (m === "PUT") return s.files.set(k, body), none(201);
      const f = s.files.get(k);
      return f ? res.writeHead(200).end(m === "HEAD" ? undefined : f) : none();
    }
    if (m === "GET" && p === `${R}/assets`) {
      const repo = u.searchParams.get("repository")!;
      const items = [...s.files].filter(([k]) => k.startsWith(`${repo}/`)).map(([k, b]) => ({ path: (legacy ? "" : "/") + k.slice(repo.length + 1), checksum: { sha1: sha1(b) }, fileSize: b.length }));
      return json({ items, continuationToken: null });
    }
    // 검색 색인은 비어 있다(색인 지연처럼 HEAD 확인 뒤 목록 전체로 비교)
    if (m === "GET" && p === `${R}/search/assets`) return json({ items: [], continuationToken: null });
    if (m === "POST" && p === `${R}/components`) {
      const fd = await new Response(body, { headers: { "content-type": String(req.headers["content-type"]) } }).formData();
      const repo = u.searchParams.get("repository")!;
      const npm = fd.get("npm.asset") as File | null;
      const pypi = fd.get("pypi.asset") as File | null;
      if (!npm && !pypi) return none(400);
      const bytes = Buffer.from(await (npm ?? pypi)!.arrayBuffer());
      s.uploads.push({ field: npm ? "npm.asset" : "pypi.asset", filename: (npm ?? pypi)!.name, length: Number(req.headers["content-length"]) });
      // pypi: 가짜로 파일 내용 앞부분(| 앞)을 메타데이터의 이름·버전으로 보고 packages/<이름>/<버전>/<파일 이름> 에 둔다
      s.files.set(npm ? s.npmPath(repo, bytes) : `${repo}/packages/${bytes.toString().split("|")[0]}/${pypi!.name}`, bytes);
      return none(204);
    }
    if (legacy) {
      if (m === "POST" && p === "/service/extdirect") {
        const rpc = JSON.parse(body.toString()) as { action: string; method: string };
        if (rpc.method !== "read") return json({ result: { success: false } });
        const data: Record<string, unknown> = {
          coreui_Repository: s.repos,
          coreui_Privilege: s.privileges,
          coreui_Role: s.roles,
          coreui_RealmSettings: { realms: s.realms },
          coreui_AnonymousSettings: s.anonymous,
        };
        return json({ tid: 1, type: "rpc", result: { success: true, data: data[rpc.action] } });
      }
      if (m === "GET" && p === "/service/rest/beta/security/users") return json(s.users);
      return none();
    }
    // ---- 3.98 대상 REST ----
    if (m === "GET" && p === `${R}/repositorySettings`) return json(s.repos);
    if (m === "GET" && p === `${R}/blobstores`) return json(s.blobstores.map((name) => ({ name })));
    let g = p.match(/^\/service\/rest\/v1\/repositories\/([^/]+)\/([^/]+)(?:\/(.+))?$/);
    if (g) {
      const [, fmt, type, name] = g;
      const format = fmt === "maven" ? "maven2" : fmt;
      const i = s.repos.findIndex((r) => r.name === name && r.format === format && r.type === type);
      if (m === "GET") return i < 0 ? none() : json(s.repos[i]);
      const b = JSON.parse(body.toString()) as Obj;
      if (m === "POST") return s.repos.push({ ...b, format, type }), none(201);
      if (m === "PUT") return (s.repos[i] = { ...b, name, format, type }), none(204);
    }
    if (p === `${R}/security/privileges`) return json(s.privileges);
    g = p.match(/^\/service\/rest\/v1\/security\/privileges\/([^/]+)(?:\/(.+))?$/);
    if (g) {
      if (m === "GET") {
        const x = s.privileges.find((y) => y.name === g![1]);
        return x ? json(x) : none();
      }
      const b = { ...(JSON.parse(body.toString()) as Obj), type: g[1], readOnly: false };
      if (m === "POST") return s.privileges.push(b), none(201);
      s.privileges = s.privileges.map((y) => (y.name === g![2] ? b : y));
      return none(204);
    }
    if (p === `${R}/security/roles` && m === "GET") return json(s.roles);
    if (p === `${R}/security/roles` && m === "POST") return s.roles.push({ ...(JSON.parse(body.toString()) as Obj), source: "default", readOnly: false }), json({});
    g = p.match(/^\/service\/rest\/v1\/security\/roles\/(.+)$/);
    if (g) {
      const x = s.roles.find((y) => y.id === g![1]);
      if (m === "GET") return x ? json(x) : none();
      Object.assign(x!, JSON.parse(body.toString()));
      return none(204);
    }
    if (p === `${R}/security/users` && m === "GET") {
      const id = u.searchParams.get("userId");
      return json(s.users.filter((x) => !id || x.userId === id));
    }
    if (p === `${R}/security/users` && m === "POST") {
      const b = JSON.parse(body.toString()) as Obj;
      delete b.password;
      return s.users.push({ ...b, source: "default" }), json(b);
    }
    g = p.match(/^\/service\/rest\/v1\/security\/users\/(.+)$/);
    if (g && m === "PUT") return Object.assign(s.users.find((y) => y.userId === g![1])!, JSON.parse(body.toString())), none(204);
    if (p === `${R}/security/realms/active`) return m === "GET" ? json(s.realms) : ((s.realms = JSON.parse(body.toString())), none(204));
    if (p === `${R}/security/realms/available`) return json(s.available.map((id) => ({ id, name: id })));
    if (p === `${R}/security/anonymous`) return m === "GET" ? json(s.anonymous) : ((s.anonymous = JSON.parse(body.toString())), json(s.anonymous));
    // 태스크
    if (p === `${R}/tasks` && m === "GET") return json({ items: [...s.tasks.values()].filter((t) => t.type === u.searchParams.get("type")) });
    if (p === `${R}/tasks` && m === "POST") {
      if (!s.taskApi) return none(405);
      const id = `t${s.tasks.size + 1}`;
      s.tasks.set(id, { ...(JSON.parse(body.toString()) as Obj), id, currentState: "WAITING", lastRun: null });
      return json({ id });
    }
    g = p.match(/^\/service\/rest\/v1\/tasks\/([^/]+)(\/run)?$/);
    if (g) {
      const t = s.tasks.get(g[1]);
      if (!t) return none();
      if (m === "DELETE") return s.tasks.delete(g[1]), none(204);
      if (g[2]) return Object.assign(t, { currentState: "WAITING", lastRun: "now", lastRunResult: "OK" }), none(204);
      return json(t);
    }
    return none();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const servers: http.Server[] = [];
afterAll(() => servers.forEach((s) => (s.closeAllConnections(), s.close())));

async function setup(over: Partial<ToolPair> = {}, direction: "forward" | "reverse" = "forward") {
  const src = state();
  const tgt = state();
  const pair: ToolPair = {
    name: "p",
    source: { url: await fakeNexus(true, src), user: "u", token: "SRC-SECRET" },
    target: { url: await fakeNexus(false, tgt), user: "u", token: "TGT-SECRET" },
    repositories: [],
    ...over,
  };
  const cfg = { options: { syncEnabled: true }, jenkins: [], nexus: [pair] } as unknown as Config;
  return { src, tgt, ctx: () => new ToolCtx(cfg, "nexus", direction, pair) };
}

/** 3.18.1 ExtDirect RepositoryXO */
const xo = (name: string, format: string, type: string, attributes: Obj) => ({ name, format, type, online: true, attributes });

function seedSource(src: State) {
  src.repos = [
    xo("maven-group", "maven2", "group", { storage: { blobStoreName: "default", strictContentTypeValidation: true }, group: { memberNames: ["releases", "central"] } }),
    xo("central", "maven2", "proxy", {
      storage: { blobStoreName: "default", strictContentTypeValidation: false },
      maven: { versionPolicy: "RELEASE", layoutPolicy: "PERMISSIVE" },
      proxy: { remoteUrl: "https://repo1.maven.org/maven2/", contentMaxAge: -1, metadataMaxAge: 1440 },
      negativeCache: { enabled: true, timeToLive: 1440 },
      httpclient: { connection: { blocked: false, autoBlock: true } },
    }),
    xo("releases", "maven2", "hosted", { storage: { blobStoreName: "default", strictContentTypeValidation: true, writePolicy: "ALLOW_ONCE" }, maven: { versionPolicy: "RELEASE", layoutPolicy: "STRICT" } }),
  ];
  src.privileges = [
    { id: "nx-all", name: "nx-all", type: "wildcard", readOnly: true, properties: { pattern: "nexus:*" } },
    { id: "p1", name: "rel-deploy", description: "배포", type: "repository-view", readOnly: false, properties: { format: "maven2", repository: "releases", actions: "add,edit,read" } },
  ];
  src.roles = [
    { id: "nx-admin", source: "default", name: "nx-admin", readOnly: true, privileges: ["nx-all"], roles: [] },
    { id: "deployer", source: "default", name: "Deployer", description: "", readOnly: false, privileges: ["rel-deploy"], roles: [] },
  ];
  src.users = [
    { userId: "admin", source: "default", firstName: "a", lastName: "a", emailAddress: "a@x", status: "active", roles: ["nx-admin"] },
    { userId: "ci", source: "default", firstName: "C", lastName: "I", emailAddress: "ci@x", status: "active", roles: ["deployer"] },
    { userId: "ldapguy", source: "LDAP", firstName: "L", lastName: "D", emailAddress: "l@x", status: "active", roles: [] },
  ];
  src.realms = ["NexusAuthenticatingRealm", "NexusAuthorizingRealm", "NpmToken"];
  src.anonymous = { enabled: true, userId: "anonymous", realmName: "NexusAuthorizingRealm" };
}

beforeEach(() => baselines.clear());

describe("Nexus 설정: 비교", () => {
  it("3.18.1 원본은 ExtDirect read 로 읽고, 항목 종류별로 비교한다(원본에는 GET·ExtDirect read만)", async () => {
    const { src, tgt, ctx } = await setup();
    seedSource(src);
    tgt.repos = [{ name: "extra-only", format: "raw", type: "hosted", online: true, storage: { blobStoreName: "default", strictContentTypeValidation: true, writePolicy: "allow" } }];
    const { items } = await runToolDiff(ctx());
    const by = Object.fromEntries(items.filter((i) => i.key.startsWith("config")).map((i) => [i.key, i]));
    expect(by["config:repo/releases"]).toMatchObject({ status: "missing", syncable: true, type: "설정·저장소" });
    expect(by["config:repo/extra-only"]).toMatchObject({ status: "extra", syncable: false });
    expect(by["config:privilege/rel-deploy"]).toMatchObject({ status: "missing", syncable: true });
    expect(by["config:privilege/nx-all"]).toBeUndefined();
    expect(by["config:role/deployer"]).toMatchObject({ status: "missing", syncable: true });
    expect(by["config:role/nx-admin"]).toBeUndefined();
    // 초기 비밀번호가 없으면 새 사용자는 쓸 수 없다. admin·LDAP 사용자는 옮기지 않는다
    expect(by["config:user/ci"]).toMatchObject({ status: "missing", syncable: false, note: expect.stringContaining("초기 비밀번호 미설정") });
    expect(by["config:user/admin"]).toBeUndefined();
    expect(by["config:user/ldapguy"]).toBeUndefined();
    expect(by["config:realms"]).toMatchObject({ status: "different", changes: [expect.objectContaining({ from: "NpmToken" })] });
    expect(by["config:anonymous"]).toMatchObject({ status: "different", changes: [{ field: "enabled", from: "true", to: "false" }] });
    // 원본에 보낸 요청: GET 과 ExtDirect read 뿐
    expect(src.log.filter((l) => !l.startsWith("GET ") && !l.startsWith("POST /service/extdirect"))).toEqual([]);
    expect(src.bodies.every((b) => JSON.parse(b).method === "read")).toBe(true);
  });

  it("대상에 blob store 가 없거나, 같은 이름이 다른 유형이면 쓸 수 없음으로 둔다", async () => {
    const { src, tgt, ctx } = await setup();
    src.repos = [
      xo("a", "raw", "hosted", { storage: { blobStoreName: "big", writePolicy: "ALLOW" } }),
      xo("b", "raw", "hosted", { storage: { blobStoreName: "default", writePolicy: "ALLOW" } }),
    ];
    tgt.repos = [{ name: "b", format: "raw", type: "proxy", online: true, storage: { blobStoreName: "default" } }];
    const { items } = await runToolDiff(ctx());
    expect(items.find((i) => i.key === "config:repo/a")).toMatchObject({ syncable: false, note: expect.stringContaining("blob store 'big' 없음") });
    expect(items.find((i) => i.key === "config:repo/b")).toMatchObject({ syncable: false, note: expect.stringContaining("다른 형식·유형") });
  });

  it("역방향은 설정을 쓰지 않는다", async () => {
    const { src, tgt, ctx } = await setup({}, "reverse");
    // 역방향: 원본 = target(3.98), 대상 = source(3.18)
    tgt.roles = [{ id: "r", source: "default", name: "r", readOnly: false, privileges: [], roles: [] }];
    src.roles = [];
    const { items } = await runToolDiff(ctx());
    expect(items.find((i) => i.key === "config:role/r")).toMatchObject({ status: "missing", syncable: false, note: expect.stringContaining("역방향") });
  });
});

describe("Nexus 설정: 동기화", () => {
  it("전체 동기화는 없는 항목을 저장소(hosted→proxy→group) → privilege → 역할 → 사용자 순서로 만들고, 비밀번호는 결과에 남지 않는다", async () => {
    const { src, tgt, ctx } = await setup({ newUserPassword: "Init-PW-123" });
    seedSource(src);
    const res = await executeTool(ctx());
    const writes = tgt.log.filter((l) => l.startsWith("POST") || l.startsWith("PUT"));
    expect(writes).toEqual([
      "POST /service/rest/v1/repositories/maven/hosted",
      "POST /service/rest/v1/repositories/maven/proxy",
      "POST /service/rest/v1/repositories/maven/group",
      "POST /service/rest/v1/security/privileges/repository-view",
      "POST /service/rest/v1/security/roles",
      "POST /service/rest/v1/security/users",
    ]);
    // 기준선 없는 "다름"(realm·익명 접근)은 충돌이라 전체 동기화에서 빠진다
    expect(res).toMatchObject({ ok: 6, failed: 0 });
    expect(tgt.repos.find((r) => r.name === "releases")).toMatchObject({ storage: { writePolicy: "ALLOW_ONCE" }, maven: { versionPolicy: "RELEASE", layoutPolicy: "STRICT", contentDisposition: "INLINE" } });
    expect(tgt.repos.find((r) => r.name === "maven-group")).toMatchObject({ group: { memberNames: ["releases", "central"] } });
    expect(tgt.privileges[0]).toMatchObject({ name: "rel-deploy", format: "maven2", repository: "releases", actions: ["ADD", "EDIT", "READ"] });
    expect(tgt.bodies.find((b) => b.includes('"userId":"ci"'))).toContain("Init-PW-123");
    expect(JSON.stringify(res)).not.toMatch(/Init-PW-123|SRC-SECRET|TGT-SECRET/);
    // 다시 비교하면 맞춘 항목은 동일
    const { items } = await runToolDiff(ctx());
    for (const k of ["config:repo/releases", "config:repo/central", "config:repo/maven-group", "config:privilege/rel-deploy", "config:role/deployer", "config:user/ci"]) {
      expect(items.find((i) => i.key === k)?.status, k).toBe("same");
    }
  });

  it("대상 버전에 없는 realm 은 차이로 세지 않고 비고에만 남긴다", async () => {
    const { src, tgt, ctx } = await setup();
    src.realms = ["NexusAuthenticatingRealm", "NexusAuthorizingRealm"];
    tgt.realms = ["NexusAuthenticatingRealm"];
    tgt.available = ["NexusAuthenticatingRealm", "DockerToken"];
    const { items } = await runToolDiff(ctx());
    expect(items.find((i) => i.key === "config:realms")).toMatchObject({ status: "same", syncable: true, note: expect.stringContaining("NexusAuthorizingRealm") });
  });

  it("realm 은 원본에만 활성인 것을 대상 목록 뒤에 붙이고(대상 것은 그대로), 익명 접근은 원본 값으로 바꾼다(직접 고른 경우)", async () => {
    const { src, tgt, ctx } = await setup();
    seedSource(src);
    tgt.realms = ["NexusAuthenticatingRealm", "DockerToken", "NexusAuthorizingRealm"];
    const res = await executeTool(ctx(), ["config:realms", "config:anonymous"]);
    expect(res).toMatchObject({ ok: 2, failed: 0 });
    expect(tgt.realms).toEqual(["NexusAuthenticatingRealm", "DockerToken", "NexusAuthorizingRealm", "NpmToken"]);
    expect(tgt.anonymous).toMatchObject({ enabled: true });
  });

  it("기존 사용자는 비밀번호 없이 갱신하고, 비교 이후 대상이 바뀐 역할은 쓰지 않는다", async () => {
    const { src, tgt, ctx } = await setup();
    seedSource(src);
    tgt.users = [{ userId: "ci", source: "default", firstName: "old", lastName: "I", emailAddress: "ci@x", status: "active", roles: [], readOnly: false }];
    tgt.roles = [{ id: "deployer", source: "default", name: "Deployer", description: "", readOnly: false, privileges: [], roles: [] }];
    const c = ctx();
    const planned = await nexus.plan(c, new Set(["config:user/ci", "config:role/deployer"]));
    // 비교 뒤 대상에서 역할이 바뀜
    tgt.roles[0].description = "대상에서 고침";
    const results = await nexus.apply(c, planned.filter((e) => e.item.syncable));
    expect(results.find((r) => r.key === "config:role/deployer")).toMatchObject({ ok: false, message: expect.stringContaining("비교 이후 대상 설정이 바뀌어") });
    expect(results.find((r) => r.key === "config:user/ci")).toMatchObject({ ok: true, action: "갱신" });
    const put = tgt.bodies.find((b) => b.includes('"firstName":"C"'))!;
    expect(put).not.toContain("password");
    expect(tgt.users[0]).toMatchObject({ firstName: "C", roles: ["deployer"] });
  });
});

describe("Nexus npm", () => {
  it("tgz 만 비교하고 components API(npm.asset)로 올린 뒤 대상 체크섬을 확인한다", async () => {
    const { src, tgt, ctx } = await setup({ repositories: ["npm-hosted"] });
    src.repos = [xo("npm-hosted", "npm", "hosted", { storage: { blobStoreName: "default", writePolicy: "ALLOW" } })];
    tgt.repos = [{ name: "npm-hosted", format: "npm", type: "hosted", online: true, storage: { blobStoreName: "default", strictContentTypeValidation: true, writePolicy: "allow" } }];
    const tgz = Buffer.from("lodash/-/lodash-1.0.0.tgz|내용");
    src.files.set("npm-hosted/lodash/-/lodash-1.0.0.tgz", tgz);
    src.files.set("npm-hosted/lodash", Buffer.from("{패키지 메타데이터}"));
    const { items } = await runToolDiff(ctx());
    const files = items.filter((i) => i.key.startsWith("asset:"));
    expect(files.map((i) => [i.title, i.status, i.syncable])).toEqual([["lodash/-/lodash-1.0.0.tgz", "missing", true]]);
    const res = await executeTool(ctx(), ["asset:npm-hosted/lodash/-/lodash-1.0.0.tgz"]);
    expect(res).toMatchObject({ ok: 1, failed: 0 });
    expect(tgt.log).toContain("POST /service/rest/v1/components?repository=npm-hosted");
    expect(tgt.files.get("npm-hosted/lodash/-/lodash-1.0.0.tgz")).toEqual(tgz);
  });

  it("올린 뒤 대상 같은 경로에 없으면(패키지 안 이름·버전이 다름) 실패로 둔다", async () => {
    const { src, tgt, ctx } = await setup({ repositories: ["npm-hosted"] });
    src.repos = [xo("npm-hosted", "npm", "hosted", {})];
    tgt.repos = [{ name: "npm-hosted", format: "npm", type: "hosted" }];
    src.files.set("npm-hosted/a/-/a-1.0.0.tgz", Buffer.from("b/-/b-9.9.9.tgz|x"));
    const res = await executeTool(ctx(), ["asset:npm-hosted/a/-/a-1.0.0.tgz"]);
    expect(res.results[0]).toMatchObject({ ok: false, message: expect.stringContaining("같은 경로에 파일이 없음") });
  });
});

describe("Nexus pypi", () => {
  const pypiSetup = async () => {
    const s = await setup({ repositories: ["pypi-hosted"] });
    s.src.repos = [xo("pypi-hosted", "pypi", "hosted", {})];
    s.tgt.repos = [{ name: "pypi-hosted", format: "pypi", type: "hosted" }];
    return s;
  };

  it("packages/ 아래 배포 파일만 비교하고 simple/ 인덱스는 뺀다", async () => {
    const { src, ctx } = await pypiSetup();
    src.files.set("pypi-hosted/packages/demo/1.0.0/demo-1.0.0-py3-none-any.whl", Buffer.from("demo/1.0.0|whl"));
    src.files.set("pypi-hosted/packages/demo/1.0.0/demo-1.0.0.tar.gz", Buffer.from("demo/1.0.0|sdist"));
    src.files.set("pypi-hosted/simple/demo/", Buffer.from("<html>인덱스</html>"));
    src.files.set("pypi-hosted/simple/", Buffer.from("<html>루트 인덱스</html>"));
    const { items } = await runToolDiff(ctx());
    const files = items.filter((i) => i.key.startsWith("asset:"));
    expect(files.map((i) => [i.title, i.status, i.syncable])).toEqual([
      ["packages/demo/1.0.0/demo-1.0.0-py3-none-any.whl", "missing", true],
      ["packages/demo/1.0.0/demo-1.0.0.tar.gz", "missing", true],
    ]);
  });

  it("원본에서 비교할 파일이 없으면 저장소 안내 한 줄로 사유를 남긴다", async () => {
    const { src, ctx } = await pypiSetup();
    let { items } = await runToolDiff(ctx());
    expect(items.find((i) => i.key === "repo:pypi-hosted")?.note).toContain("원본 저장소에 파일 없음");
    src.files.set("pypi-hosted/other/demo.whl", Buffer.from("x"));
    ({ items } = await runToolDiff(ctx()));
    expect(items.find((i) => i.key === "repo:pypi-hosted")?.note).toContain("예: other/demo.whl");
  });

  it("components API(pypi.asset, 원본 파일 이름, Content-Length)로 올리고 대상 체크섬을 확인한다", async () => {
    const { src, tgt, ctx } = await pypiSetup();
    const whl = Buffer.from("demo/1.0.0|휠 내용");
    src.files.set("pypi-hosted/packages/demo/1.0.0/demo-1.0.0-py3-none-any.whl", whl);
    const res = await executeTool(ctx(), ["asset:pypi-hosted/packages/demo/1.0.0/demo-1.0.0-py3-none-any.whl"]);
    expect(res).toMatchObject({ ok: 1, failed: 0 });
    expect(tgt.log).toContain("POST /service/rest/v1/components?repository=pypi-hosted");
    expect(tgt.uploads).toEqual([{ field: "pypi.asset", filename: "demo-1.0.0-py3-none-any.whl", length: expect.any(Number) }]);
    expect(tgt.uploads[0].length).toBeGreaterThan(whl.length);
    expect(tgt.files.get("pypi-hosted/packages/demo/1.0.0/demo-1.0.0-py3-none-any.whl")).toEqual(whl);
    // 다시 비교하면 동일
    const { items } = await runToolDiff(ctx());
    expect(items.find((i) => i.key.endsWith(".whl"))?.status).toBe("same");
  });

  it("올린 뒤 대상 같은 경로에 없으면(메타데이터 이름·버전이 경로와 다름) 실패로 둔다", async () => {
    const { src, ctx } = await pypiSetup();
    src.files.set("pypi-hosted/packages/Demo_Pkg/1.0/Demo_Pkg-1.0.tar.gz", Buffer.from("demo-pkg/1.0|x"));
    const res = await executeTool(ctx(), ["asset:pypi-hosted/packages/Demo_Pkg/1.0/Demo_Pkg-1.0.tar.gz"]);
    expect(res.results[0]).toMatchObject({ ok: false, message: expect.stringContaining("같은 경로에 파일이 없음") });
  });

  it("비교 이후 대상에 생긴 파일은 올리지 않는다(쓰기 직전 재확인)", async () => {
    const { src, tgt, ctx } = await pypiSetup();
    src.files.set("pypi-hosted/packages/demo/2.0/demo-2.0.zip", Buffer.from("demo/2.0|zip"));
    const c = ctx();
    const planned = await nexus.plan(c);
    tgt.files.set("pypi-hosted/packages/demo/2.0/demo-2.0.zip", Buffer.from("대상에서 먼저 올림"));
    const results = await nexus.apply(c, planned.filter((e) => e.item.key.startsWith("asset:")));
    expect(results).toEqual([expect.objectContaining({ ok: false, message: expect.stringContaining("비교 이후 대상에 생겨") })]);
    expect(tgt.uploads).toEqual([]);
  });

  describe("proxy 캐시 복사", () => {
    const copySetup = async (direction: "forward" | "reverse" = "forward") => {
      const s = await setup({ repositories: ["pypi-hosted"], proxyCopies: [{ from: "pypi-proxy", to: "pypi-hosted" }] }, direction);
      s.src.repos = [xo("pypi-proxy", "pypi", "proxy", {}), xo("pypi-hosted", "pypi", "hosted", {})];
      s.tgt.repos = [{ name: "pypi-hosted", format: "pypi", type: "hosted" }];
      return s;
    };

    it("원본 proxy 캐시 파일을 파일 이름으로 대상 hosted와 짝지어 비교하고 대상 hosted에 올린다", async () => {
      const { src, tgt, ctx } = await copySetup();
      // proxy 경로 규칙이 hosted와 달라도 파일 이름으로 짝짓는다
      src.files.set("pypi-proxy/packages/ab/cd/fastapi-0.1-py3-none-any.whl", Buffer.from("fastapi/0.1|휠"));
      src.files.set("pypi-proxy/packages/anyio/4.0/anyio-4.0.tar.gz", Buffer.from("anyio/4.0|sdist"));
      tgt.files.set("pypi-hosted/packages/anyio/4.0/anyio-4.0.tar.gz", Buffer.from("anyio/4.0|sdist"));
      tgt.files.set("pypi-hosted/packages/other/1.0/other-1.0.tar.gz", Buffer.from("대상 hosted 의 다른 파일"));
      const { items } = await runToolDiff(ctx());
      const files = items.filter((i) => i.key.startsWith("asset:pypi-proxy/"));
      expect(files.map((i) => [i.title, i.scope, i.status, i.syncable])).toEqual([
        ["packages/ab/cd/fastapi-0.1-py3-none-any.whl", "pypi-proxy → pypi-hosted", "missing", true],
        ["packages/anyio/4.0/anyio-4.0.tar.gz", "pypi-proxy → pypi-hosted", "same", true],
      ]);
      const res = await executeTool(ctx(), files.filter((i) => i.status === "missing").map((i) => i.key));
      expect(res).toMatchObject({ ok: 1, failed: 0 });
      expect(src.log).toContain("GET /repository/pypi-proxy/packages/ab/cd/fastapi-0.1-py3-none-any.whl");
      expect(tgt.log).toContain("POST /service/rest/v1/components?repository=pypi-hosted");
      expect(tgt.files.get("pypi-hosted/packages/fastapi/0.1/fastapi-0.1-py3-none-any.whl")).toEqual(Buffer.from("fastapi/0.1|휠"));
      const again = await runToolDiff(ctx());
      expect(again.items.find((i) => i.key.startsWith("asset:pypi-proxy/") && i.key.endsWith("fastapi-0.1-py3-none-any.whl"))?.status).toBe("same");
    });

    it("역방향에서는 복사하지 않고 안내만 한다", async () => {
      const { src, ctx } = await copySetup("reverse");
      src.files.set("pypi-proxy/packages/a/1/a-1.tar.gz", Buffer.from("a/1|x"));
      const { items } = await runToolDiff(ctx());
      expect(items.some((i) => i.key.startsWith("asset:pypi-proxy/"))).toBe(false);
    });

    it("원본이 proxy가 아니거나 대상 hosted가 없으면 쓸 수 없음으로 둔다", async () => {
      const { src, tgt, ctx } = await copySetup();
      src.files.set("pypi-proxy/packages/a/1/a-1.tar.gz", Buffer.from("a/1|x"));
      tgt.repos = [];
      const { items } = await runToolDiff(ctx());
      expect(items.find((i) => i.key.startsWith("asset:pypi-proxy/"))).toMatchObject({ syncable: false, note: expect.stringContaining("pypi-hosted 없음") });
      src.repos = [xo("pypi-proxy", "pypi", "group", {})];
      const r2 = await runToolDiff(ctx());
      expect(r2.items.find((i) => i.key === "repo:pypi-proxy")?.note).toContain("proxy 저장소가 아님");
    });
  });

  it("proxy·group 저장소는 파일을 비교하지 않고 안내 항목만 낸다", async () => {
    const { src, ctx } = await setup({ repositories: ["pypi-proxy", "pypi-group"] });
    src.repos = [xo("pypi-proxy", "pypi", "proxy", {}), xo("pypi-group", "pypi", "group", {})];
    src.files.set("pypi-proxy/packages/requests/2.0/requests-2.0.tar.gz", Buffer.from("x"));
    const { items } = await runToolDiff(ctx());
    expect(items.filter((i) => i.key.startsWith("asset:"))).toEqual([]);
    const notes = items.filter((i) => i.key.startsWith("repo:"));
    expect(notes.map((i) => i.key).sort()).toEqual(["repo:pypi-group", "repo:pypi-proxy"]);
    for (const n of notes) expect(n.note).toContain("hosted 저장소가 아님");
  });
});

describe("Nexus maven SNAPSHOT 메타데이터 재빌드", () => {
  const snapshotSetup = async () => {
    const s = await setup({ repositories: ["snaps"] });
    s.src.repos = [xo("snaps", "maven2", "hosted", { maven: { versionPolicy: "SNAPSHOT" } })];
    s.tgt.repos = [{ name: "snaps", format: "maven2", type: "hosted" }];
    s.src.files.set("snaps/com/ex/app/1.0-SNAPSHOT/app-1.0-20250101.010101-1.jar", Buffer.from("jar"));
    s.src.files.set("snaps/com/ex/app/1.0-SNAPSHOT/maven-metadata.xml", Buffer.from("<metadata/>"));
    return s;
  };
  const JAR = "asset:snaps/com/ex/app/1.0-SNAPSHOT/app-1.0-20250101.010101-1.jar";
  const META = "asset:snaps/com/ex/app/1.0-SNAPSHOT/maven-metadata.xml";

  it("메타데이터를 함께 옮기면 재빌드하지 않는다", async () => {
    const { tgt, ctx } = await snapshotSetup();
    const res = await executeTool(ctx(), [JAR, META]);
    expect(res).toMatchObject({ ok: 2, failed: 0, total: 2 });
    expect(tgt.log.some((l) => l.includes("/tasks"))).toBe(false);
  });

  it("SNAPSHOT 파일만 올리고 메타데이터가 원본과 다르면 그 GAV 범위로 태스크를 만들어 실행·대기 후 지운다", async () => {
    const { tgt, ctx } = await snapshotSetup();
    const res = await executeTool(ctx(), [JAR]);
    expect(res).toMatchObject({ ok: 2, total: 2, remaining: 0 });
    expect(res.results[1]).toMatchObject({ key: "task:rebuild-metadata:snaps/com/ex/app/1.0-SNAPSHOT", action: "메타데이터 재빌드", ok: true });
    const created = JSON.parse(tgt.bodies.find((b) => b.includes("rebuild-metadata"))!);
    expect(created).toMatchObject({ type: "repository.maven.rebuild-metadata", properties: { repositoryName: "snaps", groupId: "com.ex", artifactId: "app", baseVersion: "1.0-SNAPSHOT" } });
    expect(tgt.log.filter((l) => /tasks\/t1\/run|DELETE .*tasks\/t1/.test(l))).toHaveLength(2);
    expect(tgt.tasks.size).toBe(0);
  });

  it("대상에 태스크 생성 REST가 없으면 수동 실행 안내로 실패 처리한다", async () => {
    const { tgt, ctx } = await snapshotSetup();
    tgt.taskApi = false;
    const res = await executeTool(ctx(), [JAR]);
    expect(res.results[1]).toMatchObject({ ok: false, message: expect.stringContaining("수동 실행") });
    expect(res.failed).toBe(1);
  });
});
