import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 다시 비교 속도용 캐시(댓글 본문·merge-base·커밋 정보)와 그룹·프로젝트 목록 병렬 조회.
// 실제 GitLab 클라이언트에 가짜 HTTP(fetch)를 물려, 캐시가 있어도 결과가 캐시 없는 새 프로세스(재시작)와 같은지 확인한다

vi.mock("@/lib/debug-log", () => ({ dlog: () => {}, tail: (s: string) => s }));
vi.mock("@/lib/baseline", async (importOriginal) => ({
  baselineKey: (await importOriginal<typeof import("@/lib/baseline")>()).baselineKey,
  getBaseline: () => undefined,
  setBaselines: () => {},
}));
// 저장소 ref 목록은 git 프로세스 대신 정해 둔 값을 쓴다
const refs: Record<string, { kind: "branch" | "tag"; name: string; sha: string }[]> = {};
vi.mock("@/lib/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git")>()),
  lsRemote: async (url: string) => refs[url] ?? [],
}));

type Route = (url: URL, init: RequestInit) => { status?: number; body: unknown } | undefined;
let route: Route = () => undefined;
const calls: string[] = [];

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    calls.push(`${init.method} ${url.host}${url.pathname}`);
    // 저장소 비교가 읽는 원본 병합 MR 목록은 따로 정하지 않으면 비어 있다
    const r = route(url, init) ?? (url.pathname.endsWith("/merge_requests") ? { body: [] } : { status: 404, body: { message: "404 Not Found" } });
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  });
});
afterEach(() => vi.unstubAllGlobals());

const count = (re: RegExp) => calls.filter((c) => re.test(c)).length;

/** 모듈을 새로 읽는다(캐시가 빈 새 프로세스 = 재시작) */
async function fresh() {
  vi.resetModules();
  const { GitLab } = await import("@/lib/gitlab");
  const { issues } = await import("@/lib/kinds/issues");
  const { repos } = await import("@/lib/kinds/repos");
  const shared = await import("@/lib/kinds/shared");
  const context = await import("@/lib/context");
  return { GitLab, issues, repos, shared, context };
}

type Mods = Awaited<ReturnType<typeof fresh>>;

function ctxOf(m: Mods, extra: Record<string, unknown> = {}) {
  const origin = new m.GitLab("source", "http://src.test", "tok-s");
  const dest = new m.GitLab("target", "http://tgt.test", "tok-t");
  return {
    origin,
    dest,
    direction: "forward",
    mapping: { source: "g", target: "g" },
    cfg: { options: { preserveAuthor: false, allowForcePush: false } },
    destUser: async () => null,
    ...extra,
  } as unknown as import("@/lib/context").Ctx;
}

// ── 댓글 ────────────────────────────────────────────────
const OLD = "2026-01-01T00:00:00Z";
const issue = (updated_at: string, user_notes_count: number) => ({
  iid: 1,
  title: "T",
  description: "d",
  state: "opened",
  labels: [],
  assignees: [],
  milestone: null,
  confidential: false,
  due_date: null,
  user_notes_count,
  author: { username: "a" },
  created_at: OLD,
  updated_at,
});
const note = (body: string) => ({ body, system: false, created_at: OLD, author: { username: "a" } });

describe("댓글 본문 캐시", () => {
  const pair = { rel: "app", origin: { id: 1 }, dest: { id: 2 } };
  let srcIssue = issue(OLD, 1);
  let tgtIssue = issue(OLD, 1);
  let srcNotes = [note("x")];
  let tgtNotes = [note("x")];

  beforeEach(() => {
    srcIssue = issue(OLD, 1);
    tgtIssue = issue(OLD, 1);
    srcNotes = [note("x")];
    tgtNotes = [note("x")];
    route = (url, init) => {
      const src = url.host === "src.test";
      if (url.pathname.endsWith("/issues")) return { body: [src ? srcIssue : tgtIssue] };
      if (url.pathname.endsWith("/notes") && init.method === "GET") return { body: src ? srcNotes : tgtNotes };
      if (url.pathname.endsWith("/notes") && init.method === "POST") {
        const b = JSON.parse(String(init.body));
        tgtNotes = [...tgtNotes, note(b.body)];
        return { body: {} };
      }
      return undefined;
    };
  });

  const plan = (m: Mods) =>
    m.issues.plan(ctxOf(m, { scopes: async () => ({ groups: [], projects: [pair] }) })).then((es) => es.map((e) => e.item));

  it("updated_at·댓글 수가 같고 오래된 이슈는 두 번째 비교에서 댓글을 다시 읽지 않는다", async () => {
    const m = await fresh();
    const first = await plan(m);
    expect(count(/notes$/)).toBe(2);
    calls.length = 0;
    expect(await plan(m)).toEqual(first);
    expect(count(/notes$/)).toBe(0);
  });

  it("updated_at이 바뀌면(댓글 수정) 다시 읽어 차이를 잡는다", async () => {
    const m = await fresh();
    await plan(m);
    srcNotes = [note("y")];
    srcIssue = issue("2026-01-02T00:00:00Z", 1);
    const [item] = await plan(m);
    expect(item.changes.map((c) => c.field)).toEqual(["댓글"]);
    expect(item).toEqual((await plan(await fresh()))[0]);
  });

  it("최근(10분 안)에 갱신된 이슈는 캐시하지 않는다(GitLab이 1분 안의 재갱신을 건너뛰어 수정이 updated_at에 안 남을 수 있음)", async () => {
    const m = await fresh();
    const recent = new Date(Date.now() - 60_000).toISOString();
    srcIssue = issue(recent, 1);
    tgtIssue = issue(recent, 1);
    await plan(m);
    calls.length = 0;
    await plan(m);
    expect(count(/notes$/)).toBe(2);
  });

  it("대시보드가 댓글을 쓰면 updated_at·댓글 수가 그대로여도 그 캐시를 지워 재시작 후와 같은 결과를 낸다", async () => {
    const m = await fresh();
    srcNotes = [note("x"), note("y")];
    srcIssue = issue(OLD, 2);
    await plan(m); // 대상 댓글 [x] 캐시
    await m.shared.appendNotes(ctxOf(m), "/projects/1/issues/1", "/projects/2/issues/1", 1);
    // 최악의 경우를 흉내 낸다: 목록의 updated_at·댓글 수가 바뀌지 않음
    const warm = await plan(m);
    expect(warm[0].status).toBe("same");
    expect(warm).toEqual(await plan(await fresh()));
  });
});

// ── merge-base·커밋 정보 ────────────────────────────────
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

describe("merge-base·커밋 정보 캐시", () => {
  const project = (id: number) => ({ id, path_with_namespace: "g/app", default_branch: "main" });
  const pair = { rel: "app", origin: project(1), dest: project(2) };
  let base: Record<string, { status?: number; body: unknown }> = {};

  beforeEach(() => {
    refs["http://src.test/g/app.git"] = [{ kind: "branch", name: "main", sha: A }];
    refs["http://tgt.test/g/app.git"] = [{ kind: "branch", name: "main", sha: B }];
    route = (url) => {
      const p = url.pathname;
      if (p.endsWith("/merge_base")) return base[url.host];
      if (p.includes("/repository/commits/")) {
        const sha = decodeURIComponent(p.slice(p.lastIndexOf("/") + 1));
        return { body: { id: sha, title: "t", author_name: "a", committed_date: OLD } };
      }
      if (/\/projects\/\d+$/.test(p)) return { body: { statistics: { repository_size: 1, lfs_objects_size: 0 } } };
      return undefined;
    };
  });

  const plan = (m: Mods) =>
    m.repos.plan(ctxOf(m, { scopes: async () => ({ groups: [], projects: [pair] }) })).then((es) => es.map((e) => e.item));

  it("빨리감기: 대상 쪽 merge-base를 부르지 않고, 두 번째 비교에서는 원본 쪽도 캐시로 판정한다", async () => {
    base = { "src.test": { body: { id: B } }, "tgt.test": { status: 404, body: { message: "404 Not found" } } };
    const m = await fresh();
    const first = await plan(m);
    expect(first[0].note).toBe("빨리감기 가능");
    expect(count(/src\.test.*merge_base/)).toBe(1);
    expect(count(/tgt\.test.*merge_base/)).toBe(0);
    calls.length = 0;
    expect(await plan(m)).toEqual(first);
    expect(count(/merge_base/)).toBe(0);
    expect(first).toEqual(await plan(await fresh()));
  });

  it("분기: 제3의 공통 조상·없음 결과는 캐시하지 않고, 현재 ref 커밋 정보만 캐시한다", async () => {
    base = { "src.test": { body: { id: C } }, "tgt.test": { status: 400, body: { message: "Could not find ref" } } };
    const m = await fresh();
    const first = await plan(m);
    expect(first[0].conflict).toBeTruthy();
    expect(count(/merge_base/)).toBe(2);
    expect(count(/commits\//)).toBe(2);
    calls.length = 0;
    expect(await plan(m)).toEqual(first);
    expect(count(/merge_base/)).toBe(2);
    expect(count(/commits\//)).toBe(0);
    expect(first).toEqual(await plan(await fresh()));
  });

  it("merge-base가 401·429 같은 오류면 캐시하지 않고 그대로 던진다", async () => {
    base = { "src.test": { status: 403, body: { message: "403 Forbidden" } } };
    const m = await fresh();
    await expect(plan(m)).rejects.toThrow(/403/);
  });
});

// ── 그룹·프로젝트 목록 ──────────────────────────────────
describe("그룹·프로젝트 목록", () => {
  const cfg = {
    source: { url: "http://src.test", token: "s" },
    target: { url: "http://tgt.test", token: "t" },
    options: {},
  } as unknown as import("@/lib/config").Config;

  it("루트 그룹 id를 기다리지 않고 경로로 세 목록을 함께 읽는다", async () => {
    route = (url) => {
      const p = decodeURIComponent(url.pathname);
      if (p.endsWith("/groups/top/sub")) return { body: { id: 9, full_path: "top/sub" } };
      if (p.endsWith("/groups/top/sub/descendant_groups")) return { body: [{ id: 10, full_path: "top/sub/x", marked_for_deletion_on: null }] };
      if (p.endsWith("/groups/top/sub/projects")) return { body: [{ id: 5, path_with_namespace: "top/sub/x/app" }] };
      return undefined;
    };
    const m = await fresh();
    const ctx = new m.context.Ctx(cfg, "forward", { source: "top/sub", target: "top/sub" });
    const { groups, projects } = await ctx.scopes();
    expect(groups.map((g) => g.rel)).toEqual(["", "x"]);
    expect(projects.map((p) => [p.rel, !!p.origin, !!p.dest])).toEqual([["x/app", true, true]]);
    expect(calls.filter((c) => c.includes("src.test"))).toHaveLength(3);
  });

  it("원본 그룹이 없으면(셋 다 404) 사용자 오류", async () => {
    route = () => undefined;
    const m = await fresh();
    const ctx = new m.context.Ctx(cfg, "forward", { source: "nope", target: "nope" });
    await expect(ctx.scopes()).rejects.toBeInstanceOf(m.context.UserError);
  });
});
