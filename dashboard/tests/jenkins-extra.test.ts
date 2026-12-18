import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
const { jenkins } = await import("@/lib/tools/jenkins");
const { compareVersions, credentialRefs, PLUGIN_WAIT, rootElement } = await import("@/lib/tools/jenkins-extra");

type Plugin = { shortName: string; version: string; active: boolean };
type Install = "success" | "restart" | "fail" | "none";
type State = {
  plugins: Plugin[];
  install: Install;
  restart: boolean;
  ucJobs: { id: number; errorMessage?: string; plugin: { name: string; version: string }; status: { type: string } }[];
  nodes: Map<string, { cls: string; xml: string }>;
  busy: number;
  pipelines: number;
  views: Map<string, { cls: string; xml: string }>;
  jobs: Map<string, string>;
  creds: string[] | null;
  xmlNodeCreate: boolean;
  deny401: string | null;
  writes: string[];
  gets: string[];
};

const SLAVE = (name: string, cred = "") =>
  `<?xml version='1.1' encoding='UTF-8'?><slave><name>${name}</name><remoteFS>/home/j</remoteFS><launcher class="hudson.plugins.sshslaves.SSHLauncher" plugin="ssh-slaves@2.1"><host>h</host><credentialsId>${cred}</credentialsId></launcher></slave>`;
const LIST_VIEW = (name: string, regex: string) => `<hudson.model.ListView><name>${name}</name><includeRegex>${regex}</includeRegex></hudson.model.ListView>`;
const JOB = "<project><description>j</description></project>";

function state(over: Partial<State> = {}): State {
  return {
    plugins: [],
    install: "success",
    restart: false,
    ucJobs: [],
    nodes: new Map(),
    busy: 0,
    pipelines: 0,
    views: new Map([["all", { cls: "hudson.model.AllView", xml: "<hudson.model.AllView/>" }]]),
    jobs: new Map(),
    creds: [],
    xmlNodeCreate: true,
    deny401: null,
    writes: [],
    gets: [],
    ...over,
  };
}

/** 메모리 상태로 답하는 가짜 Jenkins(필요한 REST 경로만) */
function handler(s: State) {
  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url!, "http://x");
    const path = decodeURIComponent(url.pathname);
    const m = req.method!;
    const send = (status: number, data?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": typeof data === "string" ? "application/xml" : "application/json", ...headers });
      res.end(data === undefined ? "" : typeof data === "string" ? data : JSON.stringify(data));
    };
    if (m === "GET") s.gets.push(req.url!);
    else s.writes.push(`${m} ${req.url}`);
    if (s.deny401 && path.startsWith(s.deny401)) return send(401, "unauthorized");
    let hit: RegExpMatchArray | null;
    if (m === "GET" && path === "/pluginManager/api/json") return send(200, { plugins: s.plugins });
    if (m === "GET" && path === "/updateCenter/api/json") return send(200, { restartRequiredForCompletion: s.restart, jobs: s.ucJobs });
    if (m === "POST" && path === "/pluginManager/installNecessaryPlugins") {
      const [, name, version] = body.match(/plugin="([^"@]+)@([^"]+)"/)!;
      const id = s.ucJobs.length + 1;
      if (s.install === "success") {
        s.ucJobs.push({ id, plugin: { name, version }, status: { type: "Success" } });
        s.plugins = [...s.plugins.filter((p) => p.shortName !== name), { shortName: name, version, active: true }];
      } else if (s.install === "restart") {
        s.ucJobs.push({ id, plugin: { name, version }, status: { type: "SuccessButRequiresRestart" } });
        s.restart = true;
      } else if (s.install === "fail") {
        s.ucJobs.push({ id, plugin: { name, version }, errorMessage: "UnknownHostException: updates.jenkins.io", status: { type: "Failure" } });
      }
      return send(302, "", { Location: "/pluginManager/updates/" });
    }
    if (m === "GET" && path === "/computer/api/json") {
      const computer = [
        { _class: "hudson.model.Hudson$MasterComputer", displayName: "Built-In Node", oneOffExecutors: Array.from({ length: s.pipelines }, () => ({ currentExecutable: { url: "u" } })) },
        ...[...s.nodes].map(([displayName, n]) => ({ _class: n.cls, displayName, oneOffExecutors: [] })),
      ];
      return send(200, { busyExecutors: s.busy, computer });
    }
    if (m === "GET" && path === "/credentials/store/system/domain/_/api/json") return s.creds ? send(200, { credentials: s.creds.map((id) => ({ id })) }) : send(404, "no");
    if ((hit = path.match(/^\/computer\/([^/]+)\/config\.xml$/))) {
      const n = s.nodes.get(hit[1]);
      if (!n) return send(404, "no");
      if (m === "GET") return send(200, n.xml);
      n.xml = body;
      return send(200);
    }
    if (m === "POST" && path === "/computer/createItem") {
      if (!s.xmlNodeCreate) return send(400, "No mode given");
      s.nodes.set(url.searchParams.get("name")!, { cls: "hudson.slaves.SlaveComputer", xml: body });
      return send(200);
    }
    if (m === "POST" && path === "/computer/doCreateItem") {
      const form = new URLSearchParams(body);
      const json = JSON.parse(form.get("json")!) as { name: string; type: string };
      expect(json.type).toBe("hudson.slaves.DumbSlave");
      s.nodes.set(form.get("name")!, { cls: "hudson.slaves.SlaveComputer", xml: `<slave><name>${json.name}</name><launcher class="hudson.slaves.JNLPLauncher"/></slave>` });
      return send(302, "", { Location: "." });
    }
    if (m === "GET" && path === "/api/json") {
      if (url.searchParams.get("tree")?.startsWith("views")) return send(200, { views: [...s.views].map(([name, v]) => ({ _class: v.cls, name })) });
      return send(200, { jobs: [...s.jobs.keys()].map((name) => ({ _class: "hudson.model.FreeStyleProject", name })) });
    }
    if ((hit = path.match(/^\/view\/([^/]+)\/config\.xml$/))) {
      const v = s.views.get(hit[1]);
      if (!v) return send(404, "no");
      if (m === "GET") return send(200, v.xml);
      v.xml = body;
      return send(200);
    }
    if (m === "POST" && path === "/createView") {
      s.views.set(url.searchParams.get("name")!, { cls: "hudson.model.ListView", xml: body });
      return send(200);
    }
    if ((hit = path.match(/^\/job\/([^/]+)\/config\.xml$/))) {
      const j = s.jobs.get(hit[1]);
      if (j === undefined) return send(404, "no");
      if (m === "GET") return send(200, j);
      s.jobs.set(hit[1], body);
      return send(200);
    }
    if (m === "POST" && path === "/createItem") {
      s.jobs.set(url.searchParams.get("name")!, body);
      return send(200);
    }
    return send(404, "no route");
  };
}

let origin: State;
let dest: State;
const servers: http.Server[] = [];
const urls: string[] = [];

beforeAll(async () => {
  for (let i = 0; i < 2; i++) {
    const server = http.createServer((req, res) => {
      void handler(i === 0 ? origin : dest)(req, res).catch((e) => {
        res.writeHead(500);
        res.end(String(e));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    urls.push(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  }
  PLUGIN_WAIT.intervalMs = 10;
  PLUGIN_WAIT.timeoutMs = 2000;
});
afterAll(() => servers.forEach((s) => s.close()));
beforeEach(() => baselines.clear());

function makeCtx(syncEnabled = true) {
  const pair: ToolPair = { name: "p", source: { url: urls[0], user: "u", token: "t" }, target: { url: urls[1], user: "u", token: "t" }, repositories: [] };
  const cfg = { options: { syncEnabled }, jenkins: [pair], nexus: [] } as unknown as Config;
  return new ToolCtx(cfg, "jenkins", "forward", pair);
}

const plugins = (...list: [string, string, boolean?][]) => list.map(([shortName, version, active]) => ({ shortName, version, active: active ?? true }));

describe("Jenkins 플러그인·노드·뷰 비교", () => {
  it("버전 낮음·없음만 설치 대상, 대상이 높거나 대상에만 있으면 건드리지 않고, 기본 노드·All 뷰는 뺀다", async () => {
    origin = state({
      plugins: plugins(["git", "5.2.0"], ["ldap", "700.v1"], ["matrix-auth", "3.1"], ["old", "1.0", false]),
      nodes: new Map([
        ["agent1", { cls: "hudson.slaves.SlaveComputer", xml: SLAVE("agent1", "ssh-key") }],
        ["ec2-x", { cls: "hudson.plugins.ec2.EC2Computer", xml: "<hudson.plugins.ec2.EC2OndemandSlave/>" }],
      ]),
      views: new Map([
        ["all", { cls: "hudson.model.AllView", xml: "<hudson.model.AllView/>" }],
        ["team", { cls: "hudson.model.ListView", xml: LIST_VIEW("team", "a.*") }],
      ]),
      busy: 2,
      pipelines: 1,
    });
    dest = state({ plugins: plugins(["git", "5.1.0"], ["ldap", "710.v2"], ["extra", "1.0"]), creds: ["other"] });
    const { items } = await runToolDiff(makeCtx());
    const by = (k: string) => items.find((i) => i.key === k)!;
    expect(by("plugin:git")).toMatchObject({ status: "different", syncable: true, changes: [{ field: "버전", from: "5.2.0", to: "5.1.0" }] });
    expect(by("plugin:git").conflict).toBeUndefined();
    expect(by("plugin:matrix-auth")).toMatchObject({ status: "missing", syncable: true });
    expect(by("plugin:ldap")).toMatchObject({ status: "same", syncable: false });
    expect(by("plugin:ldap").note).toContain("대상이 더 높음");
    expect(by("plugin:extra")).toMatchObject({ status: "extra", syncable: false });
    expect(by("plugin:old")).toMatchObject({ syncable: false });
    expect(by("node:agent1")).toMatchObject({ status: "missing", syncable: true, type: "노드" });
    expect(by("node:agent1").note).toContain("대상에 없는 자격증명 ID: ssh-key");
    expect(by("node:ec2-x")).toMatchObject({ syncable: false });
    expect(items.some((i) => i.key === "node:Built-In Node" || i.key === "view:all")).toBe(false);
    expect(by("view:team")).toMatchObject({ status: "missing", syncable: true, type: "뷰" });
    expect(by("info:cutover")).toMatchObject({ status: "different", syncable: false, changes: [{ field: "실행 중 빌드", from: "2 (Pipeline 1)", to: "0" }] });
  });

  it("대상에서 재시작을 기다리는 설치가 있으면 다시 요청하지 않고 재시작 필요로 보여준다", async () => {
    origin = state({ plugins: plugins(["git", "5.2.0"]) });
    dest = state({ plugins: plugins(["git", "5.1.0"]), restart: true, ucJobs: [{ id: 1, plugin: { name: "git", version: "5.2.0" }, status: { type: "SuccessButRequiresRestart" } }] });
    const { items } = await runToolDiff(makeCtx());
    expect(items.find((i) => i.key === "plugin:git")).toMatchObject({ syncable: false });
    expect(items.find((i) => i.key === "plugin:git")!.note).toContain("재시작 필요");
    expect(items.find((i) => i.key === "info:cutover")!.note).toContain("대상 재시작 필요");
  });
});

describe("Jenkins 플러그인·노드·뷰 동기화", () => {
  it("플러그인 → 노드 → job → 뷰 순서로 쓰고, 재시작이 필요하면 알리기만 한다", async () => {
    origin = state({
      plugins: plugins(["git", "5.2.0"]),
      nodes: new Map([["agent1", { cls: "hudson.slaves.SlaveComputer", xml: SLAVE("agent1") }]]),
      views: new Map([["team", { cls: "hudson.model.ListView", xml: LIST_VIEW("team", "a.*") }]]),
      jobs: new Map([["a1", JOB]]),
    });
    dest = state({ plugins: plugins(["git", "5.1.0"]), install: "restart" });
    const res = await executeTool(makeCtx());
    expect(res.failed).toBe(0);
    expect(res.ok).toBe(4);
    expect(dest.writes.map((w) => w.split("?")[0])).toEqual(["POST /pluginManager/installNecessaryPlugins", "POST /computer/createItem", "POST /createItem", "POST /createView"]);
    expect(res.results.find((r) => r.key === "plugin:git")!.action).toContain("대상 재시작 필요");
    expect(dest.nodes.get("agent1")!.xml).toContain("SSHLauncher");
    expect(dest.views.get("team")!.xml).toContain("a.*");
    // 재시작은 요청하지 않는다
    expect(dest.writes.some((w) => /restart/i.test(w))).toBe(false);
  });

  it("설치 작업이 실패하면 업데이트 센터 사유를, 작업이 생기지 않으면 찾지 못함을 남긴다", async () => {
    origin = state({ plugins: plugins(["git", "5.2.0"], ["inhouse", "1.0"]) });
    dest = state({ plugins: plugins(["git", "5.1.0"]), install: "fail" });
    const failed = await executeTool(makeCtx(), ["plugin:git"]);
    expect(failed.results[0]).toMatchObject({ ok: false });
    expect(failed.results[0].message).toContain("UnknownHostException");
    dest.install = "none";
    const none = await executeTool(makeCtx(), ["plugin:inhouse"]);
    expect(none.results[0].message).toContain("업데이트 센터에서 플러그인을 찾지 못해");
  });

  it("XML 노드 생성을 지원하지 않는 옛 Jenkins는 기본 노드를 만든 뒤 config.xml 로 덮어쓴다", async () => {
    origin = state({ nodes: new Map([["agent1", { cls: "hudson.slaves.SlaveComputer", xml: SLAVE("agent1") }]]) });
    dest = state({ xmlNodeCreate: false });
    const res = await executeTool(makeCtx(), ["node:agent1"]);
    expect(res.results[0]).toMatchObject({ ok: true, action: "생성" });
    expect(dest.writes.map((w) => w.split("?")[0])).toEqual(["POST /computer/createItem", "POST /computer/doCreateItem", "POST /computer/agent1/config.xml"]);
    expect(dest.nodes.get("agent1")!.xml).toContain("SSHLauncher");
  });

  it("비교 이후 대상 뷰가 바뀌었으면 쓰지 않는다", async () => {
    origin = state({ views: new Map([["team", { cls: "hudson.model.ListView", xml: LIST_VIEW("team", "a.*") }]]) });
    dest = state({ views: new Map([["team", { cls: "hudson.model.ListView", xml: LIST_VIEW("team", "b.*") }]]) });
    const ctx = makeCtx();
    const planned = await jenkins.plan(ctx, new Set(["view:team"]));
    expect(planned[0].item.status).toBe("different");
    dest.views.get("team")!.xml = LIST_VIEW("team", "c.*");
    const results = await jenkins.apply(ctx, planned);
    expect(results[0].message).toContain("비교 이후 대상이 바뀌었거나");
    expect(dest.writes).toEqual([]);
  });

  it("선택 동기화는 고른 종류만 읽는다(job 목록을 읽지 않음)", async () => {
    origin = state({ plugins: plugins(["git", "5.2.0"]), jobs: new Map([["a1", JOB]]) });
    dest = state();
    await executeTool(makeCtx(), ["plugin:git"]);
    expect(origin.gets.some((g) => g.includes("tree=jobs"))).toBe(false);
    expect(origin.gets.some((g) => g.startsWith("/computer"))).toBe(false);
  });

  it("401이면 남은 노드·job·뷰는 요청하지 않는다", async () => {
    origin = state({
      plugins: plugins(["git", "5.2.0"]),
      nodes: new Map([["agent1", { cls: "hudson.slaves.SlaveComputer", xml: SLAVE("agent1") }]]),
      views: new Map([["team", { cls: "hudson.model.ListView", xml: LIST_VIEW("team", "a.*") }]]),
    });
    dest = state({ deny401: "/pluginManager/installNecessaryPlugins" });
    const res = await executeTool(makeCtx(), ["plugin:git", "node:agent1", "view:team"]);
    expect(res.failed).toBe(3);
    expect(res.results[1].message).toContain("인증 오류로 시도하지 않음");
    expect(dest.writes).toEqual(["POST /pluginManager/installNecessaryPlugins"]);
  });

  it("동기화 스위치가 꺼져 있으면 거부한다", () => {
    expect(() => executeTool(makeCtx(false), ["plugin:git"])).toThrow("동기화가 꺼져");
  });
});

describe("Jenkins 보조 함수", () => {
  it("버전 비교", () => {
    expect(compareVersions("5.2.0", "5.10.0")).toBe(-1);
    expect(compareVersions("1336.vf33a_a_9863911", "1337.v60b_d7b_c7b_c9f")).toBe(-1);
    expect(compareVersions("1.0", "1.0-rc1")).toBe(1);
    expect(compareVersions("1.0", "1.0.1")).toBe(-1);
    expect(compareVersions("2.6", "2.6")).toBe(0);
  });
  it("루트 요소와 자격증명 참조", () => {
    expect(rootElement("<?xml version='1.1'?>\n<slave><name>a</name></slave>")).toBe("slave");
    expect(credentialRefs("<a><credentialsId>k1</credentialsId><credentialsId>k1</credentialsId><credentialsId></credentialsId></a>")).toEqual(["k1"]);
  });
});
