import { describe, expect, it, vi } from "vitest";

// 실제 data/baseline.json 을 읽지 않게 기준선을 가짜로 둔다
const baselines = new Map<string, unknown>();
vi.mock("@/lib/baseline", async (importOriginal) => ({
  baselineKey: (await importOriginal<typeof import("@/lib/baseline")>()).baselineKey,
  getBaseline: (k: string) => baselines.get(k),
  setBaselines: () => {},
}));

import { hashSnap } from "@/lib/conflict";
import type { Ctx, Entry } from "@/lib/context";
import { issues } from "@/lib/kinds/issues";
import { mrs } from "@/lib/kinds/mrs";
import { appendNotes } from "@/lib/kinds/shared";

type Call = { method: string; path: string; body?: Record<string, unknown> };

/** 경로별 응답을 정해 두는 가짜 GitLab. put 실패를 흉내 낼 수 있다 */
function fakeGl(data: Record<string, unknown>, opts: { failPut?: boolean } = {}) {
  const calls: Call[] = [];
  const gl = {
    calls,
    async getAll(path: string) {
      return (data[path] as unknown[]) ?? [];
    },
    async get(path: string) {
      return data[path] ?? [];
    },
    async getOrNull(path: string) {
      return data[path] ?? null;
    },
    async post(path: string, body: Record<string, unknown>) {
      calls.push({ method: "post", path, body });
      return { iid: 7, ...body };
    },
    async put(path: string, body: Record<string, unknown>) {
      calls.push({ method: "put", path, body });
      if (opts.failPut) throw new Error("500 닫기 실패");
      return {};
    },
  };
  return gl;
}

const pair = { rel: "app", origin: { id: 1 }, dest: { id: 2 } };

function fakeCtx(origin: ReturnType<typeof fakeGl>, dest: ReturnType<typeof fakeGl>, destUsers: string[] = []) {
  return {
    origin,
    dest,
    direction: "forward",
    mapping: { source: "src", target: "tgt" },
    cfg: { options: { preserveAuthor: false } },
    scopes: async () => ({ groups: [], projects: [pair] }),
    destUser: async (u: string) => (destUsers.includes(u) ? { id: 100 } : null),
  } as unknown as Ctx;
}

const issue = (over: Record<string, unknown> = {}) => ({
  iid: 1,
  title: "T",
  description: "d",
  state: "opened",
  labels: [],
  assignees: [],
  milestone: null,
  confidential: false,
  due_date: null,
  user_notes_count: 0,
  author: { username: "alice" },
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  ...over,
});

const mr = (over: Record<string, unknown> = {}) => ({
  ...issue(),
  reviewers: [],
  source_branch: "feat",
  target_branch: "main",
  source_project_id: 1,
  target_project_id: 1,
  ...over,
});

describe("내부 노트", () => {
  it("원본 댓글의 internal 값을 그대로 보낸다", async () => {
    const origin = fakeGl({
      "/o/notes": [
        { body: "공개", system: false, internal: false, created_at: "t1", author: { username: "a" } },
        { body: "내부", system: false, internal: true, created_at: "t2", author: { username: "a" } },
      ],
    });
    const dest = fakeGl({});
    await appendNotes(fakeCtx(origin, dest), "/o", "/d", 0);
    expect(dest.calls.map((c) => c.body?.internal)).toEqual([false, true]);
  });
});

describe("대상에 없어 보낼 수 없는 값만 다를 때", () => {
  it("이슈: 담당자·마일스톤 차이는 표시하되 동기화 가능으로 세지 않는다", async () => {
    const o = issue({ assignees: [{ username: "ghost" }], milestone: { title: "v1" } });
    const ctx = fakeCtx(
      fakeGl({ "/projects/1/issues": [o] }),
      fakeGl({ "/projects/2/issues": [issue()], "/projects/2/milestones": [] }),
    );
    const [e] = await issues.plan(ctx);
    expect(e.item.status).toBe("different");
    expect(e.item.changes.map((c) => c.field).sort()).toEqual(["assignees", "milestone"]);
    expect(e.item.syncable).toBe(false);
    expect(e.item.note).toMatch(/보낼 수 없음/);
  });

  it("이슈: 보낼 수 있는 차이가 함께 있으면 동기화 가능", async () => {
    const o = issue({ title: "new", assignees: [{ username: "ghost" }] });
    const ctx = fakeCtx(fakeGl({ "/projects/1/issues": [o] }), fakeGl({ "/projects/2/issues": [issue()] }));
    const [e] = await issues.plan(ctx);
    expect(e.item.syncable).toBe(true);
  });

  it("이슈: 대상에 있는 사용자면 동기화 가능", async () => {
    const o = issue({ assignees: [{ username: "bob" }] });
    const ctx = fakeCtx(fakeGl({ "/projects/1/issues": [o] }), fakeGl({ "/projects/2/issues": [issue()] }), ["bob"]);
    const [e] = await issues.plan(ctx);
    expect(e.item.syncable).toBe(true);
  });

  it("MR: 리뷰어만 대상에 없어 다르면 동기화 가능으로 세지 않는다", async () => {
    const o = mr({ reviewers: [{ username: "ghost" }] });
    const ctx = fakeCtx(fakeGl({ "/projects/1/merge_requests": [o] }), fakeGl({ "/projects/2/merge_requests": [mr()] }));
    const [e] = await mrs.plan(ctx);
    expect(e.item.status).toBe("different");
    expect(e.item.syncable).toBe(false);
  });
});

describe("생성 뒤 닫기 실패", () => {
  const run = async (mod: typeof issues | typeof mrs, o: unknown) => {
    const dest = fakeGl({}, { failPut: true });
    const ctx = fakeCtx(fakeGl({}), dest);
    const entry = { item: { key: "k", scope: "", title: "", status: "missing", changes: [], syncable: true }, payload: { pair, origin: o } };
    const [r] = await (mod as typeof issues).apply(ctx, [entry as unknown as Entry<never>]);
    return { r, dest };
  };

  it("이슈: 생성 성공으로 돌려 기준선이 남게 하고 실패 사유를 적는다", async () => {
    const { r, dest } = await run(issues, issue({ state: "closed" }));
    expect(dest.calls.map((c) => c.method)).toEqual(["post", "put"]);
    expect(r.ok).toBe(true);
    expect(r.action).toMatch(/^생성 \(이후 단계 실패.*닫기 실패/);
  });

  it("MR: 생성 성공으로 돌려 기준선이 남게 하고 실패 사유를 적는다", async () => {
    const { r } = await run(mrs, mr({ state: "closed" }));
    expect(r.ok).toBe(true);
    expect(r.action).toMatch(/^생성 \(대상 번호 !7\) \(이후 단계 실패/);
  });
});

describe("MR 제목 변경 후 짝 맞춤", () => {
  it("기준선의 대상 제목이 지금 대상 제목과 같으면 원본 제목이 바뀌어도 같은 MR로 본다", async () => {
    baselines.set("mrs|src|tgt|app::!1", { target: hashSnap({ title: "old" }) });
    const ctx = fakeCtx(
      fakeGl({ "/projects/1/merge_requests": [mr({ iid: 1, title: "new" })] }),
      fakeGl({ "/projects/2/merge_requests": [mr({ iid: 5, title: "old" })] }),
    );
    const entries = await mrs.plan(ctx);
    baselines.clear();
    expect(entries).toHaveLength(1);
    expect(entries[0].item.status).toBe("different");
    expect(entries[0].item.syncable).toBe(true);
  });
});
