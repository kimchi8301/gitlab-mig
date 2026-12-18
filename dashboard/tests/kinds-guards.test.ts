import { describe, expect, it } from "vitest";
import { Ctx, type Entry } from "@/lib/context";
import { topPaths } from "@/lib/kinds/all";
import { variables } from "@/lib/kinds/scoped";
import { stateAction, users } from "@/lib/kinds/users";
import { RULES } from "@/lib/rate-limit";
import type { GitLab } from "@/lib/gitlab";

type Call = { method: string; path: string; query?: Record<string, unknown>; body?: unknown };

/** 경로별 응답을 정해 두는 가짜 GitLab */
function fakeGl(side: string, data: Record<string, unknown>) {
  const calls: Call[] = [];
  return {
    side,
    url: `http://${side}`,
    cacheId: side,
    calls,
    async getAll(path: string, query?: Record<string, unknown>) {
      calls.push({ method: "getAll", path, query });
      return (data[path] as unknown[]) ?? [];
    },
    async get(path: string) {
      return data[path] ?? [];
    },
    async getOrNull(path: string) {
      return data[path] ?? null;
    },
    async post(path: string, body?: unknown) {
      calls.push({ method: "post", path, body });
      return { id: 900, state: "active", ...(body as object) };
    },
    async put(path: string, body?: unknown) {
      calls.push({ method: "put", path, body });
      return {};
    },
  };
}

const cfg = {
  source: { url: "http://s", token: "x" },
  target: { url: "http://t", token: "y" },
  options: { preserveAuthor: false },
};

function ctxWith(origin: ReturnType<typeof fakeGl>, dest: ReturnType<typeof fakeGl>, mapping = { source: "src", target: "tgt" }) {
  const ctx = new Ctx(cfg as never, "forward", mapping);
  ctx.origin = origin as unknown as GitLab;
  ctx.dest = dest as unknown as GitLab;
  return ctx;
}

const g = (id: number, full_path: string, mark?: string) => ({
  id,
  full_path,
  path: full_path.split("/").pop(),
  name: full_path,
  description: null,
  visibility: "private",
  marked_for_deletion_on: mark ?? null,
});
const pr = (id: number, path_with_namespace: string) => ({ id, path_with_namespace, path: path_with_namespace.split("/").pop() });

describe("삭제 예약 그룹 거르기", () => {
  it("예약된 하위 그룹 아래의 하위 그룹·프로젝트도 뺀다", async () => {
    const origin = fakeGl("source", {
      "/groups/src": g(1, "src"),
      "/groups/src/descendant_groups": [g(2, "src/a", "2026-12-01"), g(3, "src/a/b"), g(4, "src/c")],
      "/groups/src/projects": [pr(10, "src/a/b/p"), pr(11, "src/c/q")],
    });
    const { groups, projects } = await ctxWith(origin, fakeGl("target", {})).scopes();
    expect(groups.map((x) => x.rel)).toEqual(["", "c"]);
    expect(projects.map((x) => x.rel)).toEqual(["c/q"]);
  });

  it("루트 그룹 자체가 예약됐으면 없는 그룹으로 본다", async () => {
    const origin = fakeGl("source", {
      "/groups/src": g(1, "src", "2026-12-01"),
      "/groups/src/descendant_groups": [],
      "/groups/src/projects": [],
    });
    await expect(ctxWith(origin, fakeGl("target", {})).scopes()).rejects.toThrow(/그룹 'src'이 없습니다/);
  });

  it("전체 그룹 모드: 예약된 최상위 그룹으로 매핑을 만들지 않는다", async () => {
    const gl = fakeGl("source", { "/groups": [g(1, "keep"), g(2, "gone", "2026-12-01")] });
    expect(await topPaths(gl as unknown as GitLab)).toEqual(["keep"]);
  });
});

describe("그룹·프로젝트 짝 맞춤", () => {
  it("경로 대소문자가 달라도 같은 짝으로 보고 원본 경로로 표시한다", async () => {
    const origin = fakeGl("source", {
      "/groups/src": g(1, "src"),
      "/groups/src/descendant_groups": [g(2, "src/Team")],
      "/groups/src/projects": [pr(10, "src/Team/App")],
    });
    const dest = fakeGl("target", {
      "/groups/tgt": g(5, "tgt"),
      "/groups/tgt/descendant_groups": [g(6, "tgt/team")],
      "/groups/tgt/projects": [pr(20, "tgt/team/app")],
    });
    const { groups, projects } = await ctxWith(origin, dest).scopes();
    expect(groups.map((x) => [x.rel, x.origin?.id, x.dest?.id])).toEqual([
      ["", 1, 5],
      ["Team", 2, 6],
    ]);
    expect(projects.map((x) => [x.rel, x.origin?.id, x.dest?.id])).toEqual([["Team/App", 10, 20]]);
  });
});

describe("ensureDestGroup", () => {
  it("인코딩한 경로가 아니라 상위 그룹 id의 하위 그룹 목록으로 찾는다", async () => {
    const dest = fakeGl("target", {
      "/groups": [g(5, "tgt")],
      "/groups/5/subgroups": [g(7, "tgt/sub-x"), g(6, "tgt/sub")],
      "/groups/6/subgroups": [g(8, "tgt/sub/Leaf")],
    });
    const id = await ctxWith(fakeGl("source", {}), dest).ensureDestGroup("sub/leaf");
    expect(id).toBe(8);
    expect(dest.calls.some((c) => c.path.includes("%2F"))).toBe(false);
    expect(dest.calls.filter((c) => c.method === "post")).toEqual([]);
  });

  it("없는 하위 그룹은 상위 id 아래에 만든다", async () => {
    const dest = fakeGl("target", { "/groups": [g(5, "tgt")] });
    const origin = fakeGl("source", {
      "/groups/src": g(1, "src"),
      "/groups/src/descendant_groups": [g(2, "src/new")],
      "/groups/src/projects": [],
    });
    await ctxWith(origin, dest).ensureDestGroup("new");
    const post = dest.calls.find((c) => c.method === "post");
    expect(post?.path).toBe("/groups");
    expect(post?.body).toMatchObject({ path: "new", parent_id: 5 });
  });
});

describe("사용자", () => {
  const user = (over: Record<string, unknown> = {}) => ({ id: 1, username: "u", name: "U", email: "u@x", state: "active", ...over });
  const plan = async (o: unknown, d: unknown[] = [], keys: unknown[] = []) => {
    // 키 조회는 서버·사용자 id로 10분 캐시되므로 테스트마다 다른 id를 쓴다
    const origin = fakeGl("source", { "/users": [o], [`/users/${(o as { id: number }).id}/keys`]: keys });
    const dest = fakeGl("target", { "/users": d });
    return (await users.plan(ctxWith(origin, dest)))[0];
  };

  it("원본이 banned·승인 대기면 대상에 없더라도 만들지 않는다", async () => {
    for (const state of ["banned", "blocked_pending_approval"]) {
      const e = await plan(user({ state }));
      expect(e.item.status).toBe("missing");
      expect(e.item.syncable).toBe(false);
      expect(e.item.note).toMatch(/만들 수 없음/);
    }
  });

  it("원본이 차단·비활성이면 만든 직후 상태를 적용한다", async () => {
    for (const [state, action] of [["blocked", "block"], ["deactivated", "deactivate"], ["ldap_blocked", "block"]]) {
      const e = await plan(user({ state }));
      expect(e.item.syncable).toBe(true);
      const dest = fakeGl("target", {});
      const [r] = await users.apply(ctxWith(fakeGl("source", {}), dest), [e as Entry<never>]);
      expect(r.ok).toBe(true);
      expect(dest.calls.filter((c) => c.method === "post").map((c) => c.path)).toEqual(["/users", `/users/900/${action}`]);
    }
  });

  it("만료된 SSH 키는 비교·쓰기에서 뺀다", async () => {
    const keys = [
      { title: "old", key: "ssh-ed25519 AAAAold", expires_at: "2020-01-01T00:00:00Z" },
      { title: "ok", key: "ssh-ed25519 AAAAok", expires_at: null },
    ];
    const e = await plan(user({ id: 3 }), [user({ id: 2 })], keys);
    expect((e.payload as { missingKeys: { title: string }[] }).missingKeys.map((k) => k.title)).toEqual(["ok"]);
    expect(e.item.changes.find((c) => c.field === "SSH 키")?.from).toBe("1개");
  });

  it("대상 차단 → 원본 비활성이면 차단을 푼 뒤 비활성화한다", () => {
    expect(stateAction("blocked", "deactivated")).toEqual(["unblock", "deactivate"]);
    expect(stateAction("active", "deactivated")).toEqual(["deactivate"]);
    expect(stateAction("ldap_blocked", "deactivated")).toBeNull();
  });
});

describe("CI/CD 변수", () => {
  const v = (over: Record<string, unknown> = {}) => ({
    key: "K",
    value: "secret",
    variable_type: "env_var",
    protected: false,
    masked: true,
    raw: false,
    environment_scope: "*",
    description: null,
    ...over,
  });
  const plan = async (o: unknown, d: unknown) => {
    const ctx = {
      origin: fakeGl("source", { "/projects/1/variables": [o] }),
      dest: fakeGl("target", { "/projects/2/variables": [d] }),
      originScopes: async () => [{ type: "project", rel: "p", label: "p", originId: 1, destId: 2 }],
    } as unknown as Ctx;
    return (await variables.plan(ctx))[0];
  };

  it("대상이 숨김 변수면 읽을 수 없는 값은 비교하지 않는다", async () => {
    const e = await plan(v(), v({ value: null, hidden: true }));
    expect(e.item.status).toBe("same");
  });

  it("대상이 숨김이어도 다른 필드 차이는 잡는다", async () => {
    const e = await plan(v({ protected: true }), v({ value: null, hidden: true }));
    expect(e.item.changes.map((c) => c.field)).toEqual(["protected"]);
  });
});

describe("요청 제한 규칙", () => {
  it("GET /groups 목록은 공식 기본값 200/분을 따른다", () => {
    const rule = RULES.find((r) => r.method === "GET" && r.path.test("/groups"));
    expect(rule?.perMinute).toBe(200);
    expect(RULES.find((r) => r.method === "GET" && r.path.test("/groups/5"))?.perMinute).toBe(400);
  });
});
