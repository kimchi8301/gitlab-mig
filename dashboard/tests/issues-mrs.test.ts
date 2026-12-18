import { describe, expect, it, vi } from "vitest";

// 실제 data/baseline.json 을 읽지 않게 기준선을 가짜로 둔다
const baselines = new Map<string, unknown>();
const written: [string, unknown][] = [];
vi.mock("@/lib/baseline", async (importOriginal) => ({
  baselineKey: (await importOriginal<typeof import("@/lib/baseline")>()).baselineKey,
  getBaseline: (k: string) => baselines.get(k),
  setBaselines: (entries: [string, unknown][]) => written.push(...entries),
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

function fakeCtx(
  origin: ReturnType<typeof fakeGl>,
  dest: ReturnType<typeof fakeGl>,
  destUsers: string[] = [],
  direction: "forward" | "reverse" = "forward",
) {
  return {
    origin,
    dest,
    direction,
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
  const run = async (mod: typeof issues | typeof mrs, o: unknown, direction: "forward" | "reverse" = "forward", key = "k") => {
    written.length = 0;
    const dest = fakeGl({}, { failPut: true });
    const ctx = fakeCtx(fakeGl({}), dest, [], direction);
    const entry = { item: { key, scope: "", title: "", status: "missing", changes: [], syncable: true }, payload: { pair, origin: o } };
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

  // 쓰기 후 검증이 예외로 끝나도 기준선 없음 거짓 충돌이 나지 않게 생성 직후 기준선을 남긴다
  it("이슈: 생성 직후 항목 키로 원본·대상 기준선을 남긴다", async () => {
    await run(issues, issue({ state: "closed" }), "forward", "app::#1");
    expect(written).toHaveLength(1);
    const [key, base] = written[0] as [string, Record<string, Record<string, string>>];
    expect(key).toBe("issues|src|tgt|app::#1");
    expect(base.source.title).toBe(hashSnap({ title: "T" }).title);
    expect(Object.keys(base.target)).toEqual(Object.keys(base.source));
  });

  it("MR 정방향: 원본(source) iid 키로 기준선을 남긴다", async () => {
    await run(mrs, mr({ iid: 3, state: "closed" }), "forward", "app::!3");
    expect(written.map(([k]) => k)).toEqual(["mrs|src|tgt|app::!3"]);
    expect(Object.keys((written[0][1] as Record<string, unknown>))).toEqual(["source", "target"]);
  });

  it("MR 역방향: 방금 만든 source MR의 iid 키로 기준선을 남긴다", async () => {
    await run(mrs, mr({ iid: 3, state: "closed" }), "reverse", "app::target!3");
    // 가짜 GitLab은 새 MR을 iid 7로 만든다
    expect(written.map(([k]) => k)).toEqual(["mrs|src|tgt|app::!7"]);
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

  it("역방향은 source 쪽 iid 키의 기준선으로 맞춘다", async () => {
    // 원본(target) !5 제목이 바뀌었고, 대상(source) !1 은 마지막으로 맞춘 뒤 그대로다
    baselines.set("mrs|src|tgt|app::!1", { source: hashSnap({ title: "old" }) });
    const ctx = fakeCtx(
      fakeGl({ "/projects/1/merge_requests": [mr({ iid: 5, title: "new" })] }),
      fakeGl({ "/projects/2/merge_requests": [mr({ iid: 1, title: "old" })] }),
      [],
      "reverse",
    );
    const entries = await mrs.plan(ctx);
    baselines.clear();
    expect(entries.map((e) => e.item.key)).toEqual(["app::!1"]);
  });

  it("역방향에서 같은 브랜치에 짝 없는 원본 MR이 둘이면 기준선으로 맞추지 않는다", async () => {
    baselines.set("mrs|src|tgt|app::!1", { source: hashSnap({ title: "old" }) });
    const ctx = fakeCtx(
      fakeGl({ "/projects/1/merge_requests": [mr({ iid: 5, title: "new" }), mr({ iid: 6, title: "other" })] }),
      fakeGl({ "/projects/2/merge_requests": [mr({ iid: 1, title: "old" })] }),
      [],
      "reverse",
    );
    const entries = await mrs.plan(ctx);
    baselines.clear();
    expect(entries.map((e) => e.item.status).sort()).toEqual(["extra", "missing", "missing"]);
  });
});

describe("iid가 어긋난 MR의 기준선 키", () => {
  // source !1 ↔ target !2 (target에 따로 만든 !1 이 있어 API로 만들 때 번호가 밀림)
  const source = [mr({ iid: 1, title: "A" })];
  const target = [mr({ iid: 1, title: "X", source_branch: "x" }), mr({ iid: 2, title: "A" })];

  it("정방향·역방향이 같은 짝에 같은 키(source iid)를 쓴다", async () => {
    const fwd = await mrs.plan(
      fakeCtx(fakeGl({ "/projects/1/merge_requests": source }), fakeGl({ "/projects/2/merge_requests": target })),
    );
    const rev = await mrs.plan(
      fakeCtx(fakeGl({ "/projects/1/merge_requests": target }), fakeGl({ "/projects/2/merge_requests": source }), [], "reverse"),
    );
    const keyOfA = (es: typeof fwd) => es.find((e) => e.item.status === "same")?.item.key;
    expect(keyOfA(fwd)).toBe("app::!1");
    expect(keyOfA(rev)).toBe("app::!1");
    // 역방향에서 source에 짝이 없는 target !1 은 짝 키와 겹치지 않게 따로 짓는다
    expect(rev.map((e) => e.item.key).sort()).toEqual(["app::!1", "app::target!1"]);
  });
});

describe("작성자 명의(sudo) 생성에서 GitLab이 iid를 버릴 때", () => {
  /** sudo로 보내면 iid를 버리고 다음 번호(next)를 주는 가짜 GitLab. adminKeepsIid가 거짓이면 관리자 명의도 버린다 */
  function droppingGl(opts: { adminKeepsIid?: boolean; failDelete?: boolean } = {}) {
    const gl = fakeGl({});
    let next = 50;
    const calls = gl.calls;
    return Object.assign(gl, {
      cacheId: `drop-${Math.random()}`,
      async post(path: string, body: Record<string, unknown>, sudo?: string) {
        calls.push({ method: "post", path, body: { ...body, sudo } });
        const keep = !sudo && opts.adminKeepsIid !== false;
        return { ...body, iid: keep ? body.iid : next++ };
      },
      async del(path: string) {
        calls.push({ method: "del", path });
        if (opts.failDelete) throw new Error("403");
      },
    });
  }
  const run = async (dest: ReturnType<typeof droppingGl>) => {
    written.length = 0;
    const ctx = fakeCtx(fakeGl({}), dest, ["alice"]);
    (ctx.cfg.options as { preserveAuthor: boolean }).preserveAuthor = true;
    const entry = { item: { key: "app::#1", scope: "", title: "", status: "missing", changes: [], syncable: true }, payload: { pair, origin: issue() } };
    const [r] = await issues.apply(ctx, [entry as unknown as Entry<never>]);
    return r;
  };

  it("다른 번호로 생긴 이슈를 지우고 관리자 명의로 원본 번호에 다시 만든다", async () => {
    const dest = droppingGl();
    const r = await run(dest);
    expect(r.ok).toBe(true);
    expect(dest.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "post /projects/2/issues",
      "del /projects/2/issues/50",
      "post /projects/2/issues",
    ]);
    expect(dest.calls[2].body?.sudo).toBeUndefined();
    expect(written.map(([k]) => k)).toEqual(["issues|src|tgt|app::#1"]);
  });

  it("지우기에 실패해도 원본 번호로 다시 만들고 수동 삭제를 안내한다(다음 회차에 또 만들지 않음)", async () => {
    const r = await run(droppingGl({ failDelete: true }));
    expect(r.ok).toBe(true);
    expect(r.action).toMatch(/#50.*수동 삭제 필요/);
  });

  it("관리자 명의로도 번호를 지정할 수 없으면 지우고 실패로 돌리며, 그 프로젝트에는 더 만들지 않는다", async () => {
    const dest = droppingGl({ adminKeepsIid: false });
    const r = await run(dest);
    expect(r.ok).toBe(false);
    expect(written).toHaveLength(0);
    expect(dest.calls.filter((c) => c.method === "del").map((c) => c.path)).toEqual([
      "/projects/2/issues/50",
      "/projects/2/issues/51",
    ]);
    const before = dest.calls.length;
    const again = await run(dest);
    expect(again.ok).toBe(false);
    expect(dest.calls.length).toBe(before);
  });
});

describe("MR 생성 전 브랜치 확인", () => {
  const br = (...names: string[]) => names.map((name) => ({ name }));
  const plan = (originBranches: string[], destBranches: string[]) =>
    mrs.plan(
      fakeCtx(
        fakeGl({ "/projects/1/merge_requests": [mr({ source_branch: "feature/a" })], "/projects/1/repository/branches": br(...originBranches) }),
        fakeGl({ "/projects/2/merge_requests": [], "/projects/2/repository/branches": br(...destBranches) }),
      ),
    );

  it("/ 가 든 브랜치도 검색 결과의 이름으로 찾는다(경로에 %2F를 넣지 않음)", async () => {
    const [e] = await plan(["feature/a", "main"], ["feature/a", "main"]);
    expect(e.item).toMatchObject({ status: "missing", syncable: true });
  });

  it("대상에만 없으면 소스 싱크 먼저, 원본에서도 지워졌으면 그 사유를 적는다", async () => {
    let [e] = await plan(["feature/a", "main"], ["main", "feature/ab"]);
    expect(e.item).toMatchObject({ syncable: false, note: expect.stringContaining("대상에 브랜치 없음(feature/a)") });
    [e] = await plan(["main"], ["main"]);
    expect(e.item).toMatchObject({ syncable: false, note: expect.stringMatching(/^불필요\(원본에 브랜치 없음\): feature\/a /) });
  });
});

describe("병합 MR의 커밋이 원본에 없을 때", () => {
  const plan = (originData: Record<string, unknown>) =>
    mrs.plan(
      fakeCtx(
        fakeGl({ "/projects/1/merge_requests": [mr({ state: "merged", sha: "aaa", merge_commit_sha: "bbb" })], ...originData }),
        fakeGl({ "/projects/2/merge_requests": [] }),
      ),
    );

  it("병합 커밋이 원본에 없거나 어느 브랜치·태그에도 없으면 불필요로 표시한다", async () => {
    for (const data of [{}, { "/projects/1/repository/commits/bbb/refs": [] }]) {
      const [e] = await plan(data);
      expect(e.item).toMatchObject({ syncable: false, note: expect.stringMatching(/^불필요\(원본 브랜치에 커밋 없음\)/) });
    }
  });

  it("병합 커밋이 브랜치에 남아 있으면 스크립트 안내를 그대로 둔다", async () => {
    const [e] = await plan({ "/projects/1/repository/commits/bbb/refs": [{ type: "branch", name: "main" }] });
    expect(e.item.note).toMatch(/^병합된 MR은 API로 만들 수 없음/);
  });
});
