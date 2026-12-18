import { describe, expect, it } from "vitest";
import { Ctx } from "@/lib/context";
import { GitLabError, type GitLab } from "@/lib/gitlab";
import { deployKeys, isExpired, keyFingerprint, type DeployKey } from "@/lib/kinds/deploy-keys";
import { focusOf } from "@/lib/kinds/index";

type Call = { method: string; path: string; query?: Record<string, unknown>; body?: unknown };

// GitLab 공식 문서(api/deploy_keys) 예시 키와 그 fingerprint_sha256
const DOC_KEY =
  "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQDNJAkI3Wdf0r13c8a5pEExB2YowPWCSVzfZV22pNBc1CuEbyYLHpUyaD0GwpGvFdx2aP7lMEk35k6Rz3ccBF6jRaVJyhsn5VNnW92PMpBJ/P1UebhXwsFHdQf5rTt082cSxWuk61kGWRQtk4ozt/J2DF/dIUVaLvc+z4HomT41fQ==";
const DOC_FP = "SHA256:Jrs3LD1Ji30xNLtTVf9NDCj7kkBgPBb2pjvTZ3HfIgU";
const OTHER_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";

/** 경로별 응답을 정해 두는 가짜 GitLab. post는 fail에 경로가 있으면 그 오류를 던진다 */
function fakeGl(side: "source" | "target", data: Record<string, unknown>, fail: Record<string, GitLabError> = {}) {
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
    async getOrNull(path: string, query?: Record<string, unknown>) {
      calls.push({ method: "getOrNull", path, query });
      return data[path] ?? null;
    },
    async post(path: string, body?: unknown) {
      calls.push({ method: "post", path, body });
      if (fail[path]) throw fail[path];
      return data[`POST ${path}`] ?? { id: 900, ...(body as object) };
    },
    async put(path: string, body?: unknown) {
      calls.push({ method: "put", path, body });
      return {};
    },
  };
}

const cfg = { source: { url: "http://s", token: "x" }, target: { url: "http://t", token: "y" }, options: {} };
const grp = (id: number, full_path: string) => ({ id, full_path, path: full_path.split("/").pop(), name: full_path });
const prj = (id: number, path_with_namespace: string) => ({ id, path_with_namespace, path: path_with_namespace.split("/").pop() });

function ctxWith(origin: ReturnType<typeof fakeGl>, dest: ReturnType<typeof fakeGl>) {
  const ctx = new Ctx(cfg as never, "forward", { source: "src", target: "tgt" });
  ctx.origin = origin as unknown as GitLab;
  ctx.dest = dest as unknown as GitLab;
  return ctx;
}

const dk = (id: number, title: string, key: string, can_push = false, expires_at: string | null = null): DeployKey => ({
  id,
  title,
  key,
  can_push,
  expires_at,
});

const scopes = (side: "src" | "tgt", projectId: number) => ({
  [`/groups/${side}`]: grp(side === "src" ? 1 : 2, side),
  [`/groups/${side}/descendant_groups`]: [],
  [`/groups/${side}/projects`]: [prj(projectId, `${side}/app`)],
});

describe("배포 키 지문", () => {
  it("공식 문서의 fingerprint_sha256과 같고, 주석·공백 차이는 무시한다", () => {
    expect(keyFingerprint({ key: DOC_KEY })).toBe(DOC_FP);
    expect(keyFingerprint({ key: `  ${DOC_KEY}   ci@host\n` })).toBe(DOC_FP);
  });

  it("본문을 해석할 수 없으면 GitLab 지문을 쓴다", () => {
    expect(keyFingerprint({ key: "garbage", fingerprint_sha256: "abc" })).toBe("SHA256:abc");
  });

  it("만료 판정", () => {
    expect(isExpired({ expires_at: null })).toBe(false);
    expect(isExpired({ expires_at: "2000-01-01T00:00:00Z" })).toBe(true);
    expect(isExpired({ expires_at: "2999-01-01T00:00:00Z" })).toBe(false);
  });

  it("선택 동기화 범위는 프로젝트 경로", () => {
    expect(focusOf("deploy_keys", [`project:app::${DOC_FP}`])).toEqual(new Set(["project:app"]));
  });
});

describe("배포 키 비교", () => {
  it("지문으로 짝짓고 제목·push 허용 차이를 '다름'으로, 만료 키는 빼고, 대상 전용은 '대상에만'으로 둔다", async () => {
    const origin = fakeGl("source", {
      ...scopes("src", 10),
      "/projects/10/deploy_keys": [
        dk(1, "ci", `${DOC_KEY} src-comment`, true),
        dk(2, "old", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExpiredExpiredExpiredExpiredExpiredExpired", false, "2000-01-01T00:00:00Z"),
      ],
    });
    const dest = fakeGl("target", {
      ...scopes("tgt", 20),
      "/projects/20/deploy_keys": [dk(7, "ci-renamed", DOC_KEY, false), dk(8, "only-target", OTHER_KEY)],
    });
    const entries = await deployKeys.plan(ctxWith(origin, dest));
    expect(entries.map((e) => [e.item.key, e.item.status])).toEqual([
      [`project:app::${DOC_FP}`, "different"],
      [`project:app::${keyFingerprint({ key: OTHER_KEY })}`, "extra"],
    ]);
    const [diff, extra] = entries.map((e) => e.item);
    expect(diff.title).toMatch(/^ci \(SHA256:/);
    expect(diff.changes.map((c) => c.field).sort()).toEqual(["can_push", "title"]);
    expect(diff.syncable).toBe(true);
    expect(extra.syncable).toBe(false);
    // 그룹 범위는 읽지 않는다(배포 키는 프로젝트에만 있음)
    expect(origin.calls.some((c) => c.path.startsWith("/groups/1/"))).toBe(false);
  });

  it("대상 프로젝트가 없으면 동기화 불가, 대상 키가 만료됐으면 사유를 남긴다", async () => {
    const origin = fakeGl("source", { ...scopes("src", 10), "/projects/10/deploy_keys": [dk(1, "ci", DOC_KEY, true)] });
    const noProject = await deployKeys.plan(ctxWith(origin, fakeGl("target", {})));
    expect(noProject[0].item).toMatchObject({ status: "missing", syncable: false });
    expect(noProject[0].item.note).toMatch(/프로젝트 없음/);

    const dest = fakeGl("target", {
      ...scopes("tgt", 20),
      "/projects/20/deploy_keys": [dk(7, "ci", DOC_KEY, false, "2000-01-01T00:00:00Z")],
    });
    const expired = await deployKeys.plan(ctxWith(origin, dest));
    expect(expired[0].item).toMatchObject({ status: "different", syncable: false });
    expect(expired[0].item.note).toMatch(/만료/);
  });
});

describe("배포 키 쓰기", () => {
  const origin = () => fakeGl("source", { ...scopes("src", 10), "/projects/10/deploy_keys": [dk(1, "ci", DOC_KEY, true, "2999-01-01T00:00:00Z")] });

  it("대상에 없으면 POST(title·key·can_push·expires_at), 응답이 원본과 같으면 PUT 하지 않는다", async () => {
    const dest = fakeGl("target", { ...scopes("tgt", 20) });
    const ctx = ctxWith(origin(), dest);
    const res = await deployKeys.apply(ctx, await deployKeys.plan(ctx));
    expect(res.map((r) => [r.ok, r.action])).toEqual([[true, "생성"]]);
    expect(dest.calls.filter((c) => c.method !== "getAll" && c.method !== "getOrNull")).toEqual([
      {
        method: "post",
        path: "/projects/20/deploy_keys",
        body: { title: "ci", key: DOC_KEY, can_push: true, expires_at: "2999-01-01T00:00:00Z" },
      },
    ]);
  });

  it("POST가 기존 키에 연결돼 제목·push 허용이 다르면 PUT으로 맞춘다", async () => {
    const dest = fakeGl("target", { ...scopes("tgt", 20), "POST /projects/20/deploy_keys": { id: 55, title: "shared", can_push: false } });
    const ctx = ctxWith(origin(), dest);
    await deployKeys.apply(ctx, await deployKeys.plan(ctx));
    expect(dest.calls.at(-1)).toEqual({ method: "put", path: "/projects/20/deploy_keys/55", body: { title: "ci", can_push: true } });
  });

  it("같은 키가 다른 프로젝트에 있어 POST가 400이면 지문으로 찾아 enable 후 PUT 한다", async () => {
    const dest = fakeGl(
      "target",
      { ...scopes("tgt", 20), "/keys": { id: 77, deploy_keys_projects: [{ project_id: 99 }] } },
      { "/projects/20/deploy_keys": new GitLabError("target", 400, "fingerprint has already been taken") },
    );
    const ctx = ctxWith(origin(), dest);
    const res = await deployKeys.apply(ctx, await deployKeys.plan(ctx));
    expect(res[0].ok).toBe(true);
    const writes = dest.calls.filter((c) => c.method !== "getAll");
    expect(writes.slice(-3)).toEqual([
      { method: "getOrNull", path: "/keys", query: { fingerprint: DOC_FP } },
      { method: "post", path: "/projects/20/deploy_keys/77/enable", body: undefined },
      { method: "put", path: "/projects/20/deploy_keys/77", body: { title: "ci", can_push: true } },
    ]);
  });

  it("같은 공개키가 사용자 SSH 키면 실패로 남긴다", async () => {
    const dest = fakeGl(
      "target",
      { ...scopes("tgt", 20), "/keys": { id: 77, user: { username: "u" } } },
      { "/projects/20/deploy_keys": new GitLabError("target", 400, "fingerprint has already been taken") },
    );
    const ctx = ctxWith(origin(), dest);
    const res = await deployKeys.apply(ctx, await deployKeys.plan(ctx));
    expect(res[0]).toMatchObject({ ok: false, action: "실패" });
    expect(res[0].message).toMatch(/사용자 SSH 키/);
  });

  it("다르면 PUT(title·can_push)만 한다", async () => {
    const dest = fakeGl("target", { ...scopes("tgt", 20), "/projects/20/deploy_keys": [dk(7, "old", DOC_KEY, false)] });
    const ctx = ctxWith(origin(), dest);
    const res = await deployKeys.apply(ctx, await deployKeys.plan(ctx));
    expect(res.map((r) => r.action)).toEqual(["갱신"]);
    expect(dest.calls.filter((c) => c.method === "put" || c.method === "post")).toEqual([
      { method: "put", path: "/projects/20/deploy_keys/7", body: { title: "ci", can_push: true } },
    ]);
  });
});
