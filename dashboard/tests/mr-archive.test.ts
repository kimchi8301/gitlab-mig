import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Ctx, Entry, ProjectInfo } from "@/lib/context";

// git은 모의로 바꿔 MR 커밋 항목의 비교·쓰기 판정만 본다
const git = vi.hoisted(() => ({
  lsRemote: vi.fn(),
  fetchOrigin: vi.fn(async () => ({ dir: "/c", skipped: [] as string[] })),
  fetchCommits: vi.fn(async () => new Map<string, string>()),
  localRefs: vi.fn(),
  pushRefs: vi.fn(),
}));
vi.mock("@/lib/git", () => ({
  ...git,
  MR_CACHE_PREFIX: "refs/dx-mr/",
  initOriginCache: async () => "/c",
  usesLfs: async () => false,
  syncLfs: async () => undefined,
  pushLfs: async () => undefined,
  diagnoseLfs: async () => "",
  diskShortage: () => undefined,
  lfsHrefRewrite: () => [],
  cacheFreeBytes: () => Number.MAX_SAFE_INTEGER,
  clearOriginCaches: () => undefined,
  removeOriginCache: () => undefined,
}));
vi.mock("@/lib/lanes", () => ({ isStopped: () => false, reportRun: () => undefined }));
vi.mock("@/lib/debug-log", () => ({ dlog: () => undefined }));

const { repos } = await import("@/lib/kinds/repos");
const { isActionable, isSelectable } = await import("@/lib/diff-core");
const { GitLabError } = await import("@/lib/gitlab");

const sha = (c: string) => c.repeat(40);
const proj = (id: number, p: string): ProjectInfo => ({ id, path_with_namespace: p, name: "p", path: "p", description: null, visibility: "private", default_branch: "main" });
const origin = proj(1, "src/p");
const dest = proj(2, "dest/p");

type Merged = { iid: number; merge_commit_sha?: string; squash_commit_sha?: string; diff_refs?: { base_sha: string; start_sha: string; head_sha: string } };

/** 원본 병합 MR 목록·상세와 대상 커밋 API(present에 든 SHA만 있음). merge-base는 항상 공통 조상 없음 */
function planCtx(opts: { archive?: boolean; force?: boolean; present?: string[]; merged?: Merged[] } = {}) {
  const merged = opts.merged ?? [];
  const get = vi.fn(async (p: string) => {
    if (p.includes("/merge_base")) throw new GitLabError("target", 400, "Could not find ref");
    if (p.includes("/repository/commits/")) {
      if ((opts.present ?? []).some((s) => p.endsWith(s))) return { id: p.slice(-40) };
      throw new GitLabError("target", 404, "404 Commit Not Found");
    }
    const mr = /merge_requests\/(\d+)$/.exec(p);
    if (mr) return merged.find((m) => m.iid === Number(mr[1]));
    return { statistics: {} };
  });
  const getAll = vi.fn(async () => merged.map((m) => ({ iid: m.iid, merge_commit_sha: m.merge_commit_sha, squash_commit_sha: m.squash_commit_sha })));
  const gl = { cacheId: `mr-${Math.random()}`, gitUrl: (p: string) => `http://x/${p}.git`, gitAuthEnv: () => ({}), get, getAll };
  const ctx = {
    origin: gl,
    dest: gl,
    cfg: { options: { allowForcePush: !!opts.force, archiveMrRefs: !!opts.archive } },
    scopes: async () => ({ groups: [], projects: [{ rel: "p", origin, dest }] }),
  } as unknown as Ctx;
  return { ctx, get };
}

function mockRefs(originRefs: unknown[], destRefs: unknown[]) {
  git.lsRemote.mockImplementation(async (url: string) => (url.includes("dest") ? destRefs : originRefs));
}

const main = { kind: "branch", name: "main", sha: sha("a") };
const mrItems = async (ctx: Ctx) => (await repos.plan(ctx)).filter((x) => x.item.type === "MR 커밋");

beforeEach(() => vi.clearAllMocks());

describe("MR 커밋 비교", () => {
  it("원본은 ls-remote 한 번으로 MR head까지 읽고, 대상은 브랜치·태그만 읽는다", async () => {
    mockRefs([main], [main]);
    await repos.plan(planCtx().ctx);
    expect(git.lsRemote).toHaveBeenCalledTimes(2);
    expect(git.lsRemote.mock.calls.find(([u]) => String(u).includes("src"))![2]).toBe(true);
    expect(git.lsRemote.mock.calls.find(([u]) => String(u).includes("dest"))![2]).toBe(false);
  });

  it("대상에 없는 MR head는 옵션이 꺼져 있으면 동기화할 수 없고 스크립트 전에 켜라고 안내한다", async () => {
    mockRefs([main, { kind: "mr", name: "7", sha: sha("b") }], [main]);
    const [e] = await mrItems(planCtx().ctx);
    expect(e.item).toMatchObject({ key: "p::mr::7", status: "missing", syncable: false });
    expect(e.item.note).toContain("MR !7: 대상에 없는 커밋 1개");
    expect(e.item.note).toContain("merged-mr 스크립트 전에 켜고 동기화 필요");
  });

  it("병합 MR의 병합·squash 커밋과 diff base·start·head 중 대상에 없는 것을 MR별로 모은다(원본 브랜치에서 닿지 않는 병합 커밋)", async () => {
    mockRefs([main], [main]);
    const merged: Merged[] = [
      { iid: 823, merge_commit_sha: sha("1"), diff_refs: { base_sha: sha("2"), start_sha: sha("2"), head_sha: sha("3") } },
      { iid: 824, squash_commit_sha: sha("4"), diff_refs: { base_sha: sha("a"), start_sha: sha("a"), head_sha: sha("5") } },
    ];
    const { ctx } = planCtx({ archive: true, merged, present: [sha("2")] });
    const items = await mrItems(ctx);
    const by = Object.fromEntries(items.map((e) => [e.item.key, e]));
    // 823: base·start(같은 SHA)는 대상에 있음, head·merge만 없음
    expect(by["p::mr::823"].payload.ref!.commits).toEqual([
      { role: "head", sha: sha("3") },
      { role: "merge", sha: sha("1") },
    ]);
    expect(by["p::mr::823"].item.note).toContain("대상에 없는 커밋 2개(head·merge)");
    // 824: base·start는 원본 브랜치 끝(main)이라 브랜치 항목이 옮긴다
    expect(by["p::mr::824"].payload.ref!.commits!.map((c) => c.role)).toEqual(["head", "squash"]);
    expect(items.every((e) => isActionable(e.item))).toBe(true);
  });

  it("원본 브랜치 끝·대상 브랜치 끝과 같거나 대상에 이미 있는 커밋은 항목을 만들지 않는다", async () => {
    mockRefs(
      [main, { kind: "branch", name: "dev", sha: sha("c") }, { kind: "mr", name: "1", sha: sha("c") }, { kind: "mr", name: "2", sha: sha("d") }, { kind: "mr", name: "3", sha: sha("e") }],
      [main, { kind: "branch", name: "old", sha: sha("d") }],
    );
    const { ctx, get } = planCtx({ archive: true, present: [sha("e")] });
    expect(await mrItems(ctx)).toEqual([]);
    // 대상 커밋 확인 API는 끝과 같지 않은 MR(3)만 부른다
    const commitCalls = get.mock.calls.map(([p]) => p).filter((p) => p.includes("/repository/commits/"));
    expect(commitCalls).toEqual([`/projects/2/repository/commits/${sha("e")}`]);
  });

  it("커밋 확인이 404가 아닌 오류면 없음으로 읽지 않고 실패시킨다", async () => {
    mockRefs([main, { kind: "mr", name: "7", sha: sha("b") }], [main]);
    const { ctx, get } = planCtx({ archive: true });
    get.mockImplementation(async (p: string) => {
      if (p.includes("/merge_base")) throw new GitLabError("target", 400, "Could not find ref");
      throw new GitLabError("target", 403, "403 Forbidden");
    });
    await expect(repos.plan(ctx)).rejects.toThrow("403");
  });

  it("대상 보관 태그가 같은 커밋이면 같음, 대상에만 있는 보관 태그는 건드리지 않는다(태그 비교·삭제 후보에도 없음)", async () => {
    mockRefs(
      [main, { kind: "mr", name: "7", sha: sha("b") }],
      [main, { kind: "tag", name: "mr-archive/7/head", sha: sha("b") }, { kind: "tag", name: "mr-archive/9/merge", sha: sha("f") }],
    );
    const entries = await repos.plan(planCtx({ archive: true, force: true }).ctx);
    expect(entries.filter((e) => e.item.type === "태그")).toEqual([]);
    const byKey = Object.fromEntries(entries.map((e) => [e.item.key, e.item]));
    expect(byKey["p::mr::7"].status).toBe("same");
    expect(byKey["p::mr::9"]).toMatchObject({ status: "extra", syncable: false });
    expect(isSelectable(byKey["p::mr::9"])).toBe(false);
  });

  it("같은 이름의 보관 태그가 다른 커밋이면 충돌: 강제 push 허용일 때만 직접 골라 lease로 덮어쓴다", async () => {
    mockRefs([main, { kind: "mr", name: "7", sha: sha("b") }], [main, { kind: "tag", name: "mr-archive/7/head", sha: sha("c") }]);
    const [off] = await mrItems(planCtx({ archive: true }).ctx);
    expect(off.item).toMatchObject({ status: "different", syncable: false });
    const [on] = await mrItems(planCtx({ archive: true, force: true }).ctx);
    expect(isSelectable(on.item)).toBe(true);
    expect(isActionable(on.item)).toBe(false);
    expect(on.payload.ref).toMatchObject({ force: true, commits: [{ role: "head", sha: sha("b"), destSha: sha("c") }] });
  });
});

describe("MR 커밋 쓰기", () => {
  const mrEntry = (iid: string, commits: object[]): Entry<never> =>
    ({
      item: { key: `p::mr::${iid}`, title: `MR !${iid} 커밋` },
      payload: { pair: { rel: "p", origin, dest }, ref: { kind: "mr", name: iid, force: false, commits } },
    }) as unknown as Entry<never>;
  const branchEntry = (): Entry<never> =>
    ({ item: { key: "p::branch::dev", title: "브랜치 dev" }, payload: { pair: { rel: "p", origin, dest }, ref: { kind: "branch", name: "dev", force: false } } }) as unknown as Entry<never>;
  const applyCtx = () => {
    const gl = { gitUrl: (p: string) => `http://x/${p}.git`, gitAuthEnv: () => ({}), get: vi.fn(async () => ({})), getAll: vi.fn(async () => []), put: vi.fn() };
    return { direction: "forward", destRoot: "t", origin: gl, dest: gl } as unknown as Ctx;
  };

  it("MR 커밋을 SHA로 받아(안 되면 MR ref·keep-around) ci.skip을 붙인 별도 push로 보관 태그에 올린다", async () => {
    git.localRefs.mockResolvedValue(new Set(["refs/heads/dev", "refs/dx-mr/7/head", "refs/dx-mr/7/merge"]));
    git.pushRefs
      .mockResolvedValueOnce([{ ref: "refs/heads/dev", ok: true, summary: "[new branch]" }])
      .mockResolvedValueOnce([
        { ref: "refs/tags/mr-archive/7/head", ok: true, summary: "[new tag]" },
        { ref: "refs/tags/mr-archive/7/merge", ok: true, summary: "[new tag]" },
      ]);
    const res = await repos.apply(applyCtx(), [branchEntry(), mrEntry("7", [{ role: "head", sha: sha("b") }, { role: "merge", sha: sha("c") }])]);
    expect((git.fetchCommits.mock.calls[0] as unknown[])[3]).toEqual([
      { local: "refs/dx-mr/7/head", sources: [sha("b"), "refs/merge-requests/7/head", `refs/keep-around/${sha("b")}`] },
      { local: "refs/dx-mr/7/merge", sources: [sha("c"), `refs/keep-around/${sha("c")}`] },
    ]);
    expect(git.pushRefs.mock.calls[0][3]).toEqual(["refs/heads/dev:refs/heads/dev"]);
    expect(git.pushRefs.mock.calls[1].slice(3)).toEqual([
      ["refs/dx-mr/7/head:refs/tags/mr-archive/7/head", "refs/dx-mr/7/merge:refs/tags/mr-archive/7/merge"],
      [],
      ["ci.skip"],
    ]);
    expect(res.map((r) => [r.key, r.ok, r.action])).toEqual([
      ["p::branch::dev", true, "push"],
      ["p::mr::7", true, "보관 태그 2개 push"],
    ]);
  });

  it("원본에서 받지 못한 커밋은 사유와 함께 실패로 남기고 받은 커밋은 올린다", async () => {
    git.fetchCommits.mockResolvedValueOnce(new Map([["refs/dx-mr/7/merge", "fatal: remote error: upload-pack: not our ref"]]));
    git.localRefs.mockResolvedValue(new Set(["refs/dx-mr/7/head"]));
    git.pushRefs.mockResolvedValueOnce([{ ref: "refs/tags/mr-archive/7/head", ok: true, summary: "[new tag]" }]);
    const [r] = await repos.apply(applyCtx(), [mrEntry("7", [{ role: "head", sha: sha("b") }, { role: "merge", sha: sha("c") }])]);
    expect(git.pushRefs).toHaveBeenCalledTimes(1);
    expect(git.pushRefs.mock.calls[0][3]).toEqual(["refs/dx-mr/7/head:refs/tags/mr-archive/7/head"]);
    expect(r.ok).toBe(false);
    expect(r.message).toContain(`merge(${sha("c").slice(0, 10)}) 원본에서 받을 수 없음: fatal: remote error: upload-pack: not our ref`);
  });

  it("보관 태그 덮어쓰기는 비교 때 본 대상 태그 SHA로 lease를 건다", async () => {
    git.localRefs.mockResolvedValue(new Set(["refs/dx-mr/7/head"]));
    git.pushRefs.mockResolvedValueOnce([{ ref: "refs/tags/mr-archive/7/head", ok: true, summary: "forced update" }]);
    await repos.apply(applyCtx(), [mrEntry("7", [{ role: "head", sha: sha("b"), destSha: sha("c") }])]);
    expect(git.pushRefs).toHaveBeenCalledTimes(1);
    expect(git.pushRefs.mock.calls[0][4]).toEqual([`refs/tags/mr-archive/7/head:${sha("c")}`]);
  });
});
