import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "@/lib/config";
import type { ToolPair } from "@/lib/types";

const DATA_DIR = path.join(os.tmpdir(), `dx-nexus-docker-${process.pid}`);
vi.stubEnv("DX_DATA_DIR", DATA_DIR);
vi.mock("@/lib/baseline", () => ({ getBaseline: () => undefined, setBaselines: () => {} }));
vi.mock("@/lib/history", () => ({ appendHistory: (e: unknown) => e, markWrite: () => {} }));
vi.mock("@/lib/debug-log", () => ({ dlog: () => undefined }));
/** 동기화 스위치: stop()을 부르면 도는 요청을 끊고 남은 항목을 쓰지 않는다 */
const sw = { stopped: false, ac: new AbortController() };
vi.mock("@/lib/lanes", () => ({
  isStopped: () => sw.stopped,
  overBudget: () => false,
  stopGeneration: () => 0,
  runStopSignal: () => sw.ac.signal,
  reportRun: () => undefined,
  progressReporter: () => () => undefined,
  setBudget: () => undefined,
  setPhase: () => undefined,
  runInLane: (_l: string, _k: string, _s: unknown, fn: (run: unknown) => unknown) => fn({ startedAt: new Date().toISOString(), progress: 0 }),
}));

const { executeTool, runToolDiff } = await import("@/lib/tools/index");
const { isConfigKey } = await import("@/lib/tools/nexus-config");
/** 가짜 서버는 설정 API를 흉내 내지 않으므로 설정 항목(읽기 실패 안내)은 빼고 본다 */
const fileItems = (r: { items: { key: string }[] }) => r.items.filter((i) => !isConfigKey(i.key));
const { ToolCtx } = await import("@/lib/tools/context");
const { nexus } = await import("@/lib/tools/nexus");
const { saveToolPairs } = await import("@/lib/config");

const V2 = "application/vnd.docker.distribution.manifest.v2+json";
const LIST = "application/vnd.docker.distribution.manifest.list.v2+json";
const OCI = "application/vnd.oci.image.manifest.v1+json";
const sha = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

type Stored = { type: string; bytes: Buffer };
type Opts = { deny?: boolean; bearer?: boolean; redirect?: "same" | "other"; refuseMonolithic?: boolean; absoluteLocation?: boolean; stallBlobPut?: () => void };

/** docker 레지스트리 v2 API 일부를 메모리로 흉내 낸다(목록은 한 페이지 2건으로 잘라 Link 페이지네이션을 쓴다) */
async function fakeRegistry(opts: Opts = {}) {
  const images = new Map<string, Map<string, Stored>>();
  const blobs = new Map<string, Buffer>();
  const uploads = new Map<string, Buffer[]>();
  const log: string[] = [];
  const blobPuts: { length?: string; chunked: boolean }[] = [];
  const authHeaders: string[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    try {
      for await (const c of req) chunks.push(c as Buffer);
    } catch {
      return; // 클라이언트가 끊음(스위치 끄기 시험)
    }
    const body = Buffer.concat(chunks);
    const u = new URL(req.url!, "http://x");
    const p = decodeURIComponent(u.pathname);
    const auth = req.headers.authorization ?? "";
    authHeaders.push(auth);
    log.push(`${req.method} ${p}`);
    const basicOk = auth === `Basic ${Buffer.from("u:t").toString("base64")}`;
    if (p === "/v2/token") {
      if (!basicOk || opts.deny) return void res.writeHead(401).end();
      return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ token: "secret-token" }));
    }
    if (opts.deny || (opts.bearer ? auth !== "Bearer secret-token" : !basicOk)) {
      const challenge = opts.bearer ? `Bearer realm="${base}/v2/token",service="${base}/v2/token"` : 'Basic realm="Sonatype Nexus"';
      return void res.writeHead(401, { "WWW-Authenticate": challenge }).end("unauthorized");
    }
    const page = (all: string[], field: string, extra: object) => {
      const sorted = [...all].sort();
      const last = u.searchParams.get("last");
      const from = last ? sorted.findIndex((x) => x > last) : 0;
      const items = from < 0 ? [] : sorted.slice(from, from + 2);
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (from >= 0 && from + 2 < sorted.length) headers.Link = `<${p}?n=2&last=${encodeURIComponent(items.at(-1)!)}>; rel="next"`;
      res.writeHead(200, headers).end(JSON.stringify({ ...extra, [field]: items }));
    };
    if (p === "/v2/_catalog") return page([...images.keys()], "repositories", {});
    if (p.startsWith("/_redirected/")) return void res.writeHead(200, { "Content-Length": blobs.get(p.slice(13))!.length }).end(blobs.get(p.slice(13)));
    let m = p.match(/^\/v2\/(.+)\/blobs\/uploads\/(.*)$/);
    if (m) {
      const [, image, id] = m;
      if (req.method === "POST") {
        const nid = randomUUID();
        uploads.set(nid, []);
        const loc = `/v2/${image}/blobs/uploads/${nid}?_state=abc`;
        return void res.writeHead(202, { Location: opts.absoluteLocation ? `${base}${loc}` : loc }).end();
      }
      if (req.method === "PATCH") {
        uploads.get(id)!.push(body);
        return void res.writeHead(202, { Location: `/v2/${image}/blobs/uploads/${id}?_state=def` }).end();
      }
      if (req.method === "PUT") {
        if (body.length) {
          blobPuts.push({ length: req.headers["content-length"], chunked: req.headers["transfer-encoding"] === "chunked" });
          if (opts.refuseMonolithic) return void res.writeHead(405).end();
        }
        const data = Buffer.concat([...uploads.get(id)!, body]);
        const want = u.searchParams.get("digest")!;
        if (sha(data) !== want) return void res.writeHead(400).end("DIGEST_INVALID");
        blobs.set(want, data);
        return void res.writeHead(201, { "Docker-Content-Digest": want }).end();
      }
    }
    m = p.match(/^\/v2\/(.+)\/(manifests|blobs|tags)\/(.+)$/);
    if (!m) return void res.writeHead(404).end();
    const [, image, what, ref] = m;
    if (what === "tags") return images.has(image) ? page([...images.get(image)!.keys()].filter((r) => !r.startsWith("sha256:")), "tags", { name: image }) : void res.writeHead(404).end();
    if (what === "blobs") {
      const b = blobs.get(ref);
      if (!b) return void res.writeHead(404).end();
      if (req.method === "GET" && opts.redirect && !p.startsWith("/_")) {
        return void res.writeHead(307, { Location: opts.redirect === "same" ? `/_redirected/${ref}` : `http://other.invalid/_redirected/${ref}` }).end();
      }
      return void res.writeHead(200, { "Content-Length": b.length, "Docker-Content-Digest": ref }).end(req.method === "HEAD" ? undefined : b);
    }
    if (req.method === "PUT") {
      const stored = { type: req.headers["content-type"]!, bytes: body };
      if (!images.has(image)) images.set(image, new Map());
      images.get(image)!.set(ref, stored);
      images.get(image)!.set(sha(body), stored);
      return void res.writeHead(201, { "Docker-Content-Digest": sha(body) }).end();
    }
    const s = images.get(image)?.get(ref);
    if (!s) return void res.writeHead(404).end();
    // 3.18.1처럼 OCI 매니페스트에도 docker v2 Content-Type을 붙인다
    const ctype = s.type === OCI ? V2 : s.type;
    res.writeHead(200, { "Content-Type": ctype, "Docker-Content-Digest": sha(s.bytes), "Content-Length": s.bytes.length }).end(req.method === "HEAD" ? undefined : s.bytes);
  });
  // 업로드 PUT 본문을 다 받기 전에 스위치를 끄는 시험용: 본문을 받는 중에 멈춘다
  if (opts.stallBlobPut) {
    server.prependListener("request", (req: http.IncomingMessage) => {
      if (req.method === "PUT" && req.url!.includes("/blobs/uploads/")) opts.stallBlobPut!();
    });
  }
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const putBlob = (data: Buffer) => (blobs.set(sha(data), data), { digest: sha(data), size: data.length });
  const putManifest = (image: string, tag: string, type: string, json: object) => {
    const bytes = Buffer.from(JSON.stringify(json, null, 3));
    if (!images.has(image)) images.set(image, new Map());
    images.get(image)!.set(tag, { type, bytes });
    images.get(image)!.set(sha(bytes), { type, bytes });
    return { digest: sha(bytes), size: bytes.length, bytes };
  };
  /** 레이어 내용으로 docker v2 이미지를 만든다 */
  const image = (name: string, tag: string, layers: string[], type = V2) => {
    const config = putBlob(Buffer.from(`config:${name}:${layers.join(",")}`));
    const ls = layers.map((l) => putBlob(Buffer.from(l.repeat(1000))));
    const layerType = type === OCI ? "application/vnd.oci.image.layer.v1.tar+gzip" : "application/vnd.docker.image.rootfs.diff.tar.gzip";
    const configType = type === OCI ? "application/vnd.oci.image.config.v1+json" : "application/vnd.docker.container.image.v1+json";
    return putManifest(name, tag, type, {
      schemaVersion: 2,
      mediaType: type,
      config: { mediaType: configType, ...config },
      layers: ls.map((l) => ({ mediaType: layerType, ...l })),
    });
  };
  return { server, base, images, blobs, log, blobPuts, authHeaders, image, putManifest, putBlob };
}

type Fake = Awaited<ReturnType<typeof fakeRegistry>>;
const servers: Fake[] = [];
const make = async (o?: Opts) => {
  const f = await fakeRegistry(o);
  servers.push(f);
  return f;
};
afterAll(() => {
  servers.forEach((s) => (s.server.closeAllConnections(), s.server.close()));
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

/** Nexus REST는 저장소 목록만 쓴다(docker는 레지스트리 API로 비교) */
const nexusRest = (repos: { name: string; format: string; type: string }[]) => ({
  json: async () => repos,
  text: async () => null,
  request: async () => null,
});

function makeCtx(src: Fake, tgt: Fake, over: Partial<ToolPair> = {}) {
  const pair: ToolPair = {
    name: "p",
    source: { url: "http://s", user: "u", token: "t" },
    target: { url: "http://t", user: "u", token: "t" },
    repositories: [],
    dockerRegistries: [{ repo: "docker-hosted", source: src.base, target: tgt.base }],
    ...over,
  };
  const cfg = { options: { syncEnabled: true }, jenkins: [], nexus: [pair] } as unknown as Config;
  const ctx = new ToolCtx(cfg, "nexus", "forward", pair);
  const repos = [{ name: "docker-hosted", format: "docker", type: "hosted" }];
  Object.assign(ctx, { origin: nexusRest(repos), dest: nexusRest(repos) });
  return ctx;
}

beforeEach(() => {
  sw.stopped = false;
  sw.ac = new AbortController();
});
afterEach(() => vi.restoreAllMocks());

describe("Nexus docker: 비교", () => {
  it("태그별 digest로 missing·same·different·extra를 나누고, 목록 페이지를 끝까지 읽는다", async () => {
    const src = await make();
    const tgt = await make();
    src.image("app", "1.0", ["a"]);
    src.image("app", "2.0", ["a", "b"]);
    src.image("lib/base", "1", ["c"]);
    src.image("zzz", "x", ["d"]);
    tgt.image("app", "1.0", ["a"]);
    tgt.image("app", "2.0", ["a", "changed"]);
    tgt.image("app", "only-target", ["e"]);
    const { items } = await runToolDiff(makeCtx(src, tgt));
    const by = Object.fromEntries(items.map((i) => [i.key, i]));
    expect(by["docker:docker-hosted/app:1.0"].status).toBe("same");
    expect(by["docker:docker-hosted/app:2.0"].status).toBe("different");
    expect(by["docker:docker-hosted/app:2.0"].changes[0].field).toBe("digest");
    expect(by["docker:docker-hosted/lib/base:1"].status).toBe("missing");
    // 목록 페이지(2건)를 넘는 이미지도 읽는다
    expect(by["docker:docker-hosted/zzz:x"].status).toBe("missing");
    expect(by["docker:docker-hosted/app:only-target"]).toMatchObject({ status: "extra", syncable: false });
    expect(by["docker:docker-hosted/lib/base:1"]).toMatchObject({ type: "docker", syncable: true, size: Buffer.from("config:lib/base:c").length + 1000 });
    // 기준선 없는 다름은 기존 규칙대로 충돌
    expect(by["docker:docker-hosted/app:2.0"].conflict).toContain("기준선 없음");
  });

  it("레지스트리 주소가 없으면 저장소 안내 항목 하나만 낸다", async () => {
    const src = await make();
    const tgt = await make();
    const items = fileItems(await runToolDiff(makeCtx(src, tgt, { dockerRegistries: [] })));
    expect(items).toEqual([expect.objectContaining({ key: "repo:docker-hosted", syncable: false, note: expect.stringContaining("docker 레지스트리 주소 미설정") })]);
  });

  it("OCI 형식(본문 mediaType)은 Content-Type이 docker v2여도 쓸 수 없음으로 표시하고 복사하지 않는다", async () => {
    const src = await make();
    const tgt = await make();
    src.image("oci", "1", ["o"], OCI);
    const ctx = makeCtx(src, tgt);
    const items = fileItems(await runToolDiff(ctx));
    expect(items[0]).toMatchObject({ status: "missing", syncable: false, note: expect.stringContaining("OCI 형식") });
    const res = await executeTool(ctx, ["docker:docker-hosted/oci:1"]);
    expect(res.total).toBe(0);
    expect(res.skipped).toBe(1);
    expect(tgt.log.filter((l) => !l.startsWith("GET") && !l.startsWith("HEAD"))).toEqual([]);
  });
});

describe("Nexus docker: 복사", () => {
  it("대상에 없는 blob만 Content-Length와 함께 올리고 매니페스트를 원본 바이트 그대로 올린다", async () => {
    const src = await make();
    const tgt = await make({ absoluteLocation: true });
    const m = src.image("app", "1.0", ["shared", "new"]);
    tgt.putBlob(Buffer.from("shared".repeat(1000)));
    const res = await executeTool(makeCtx(src, tgt));
    expect(res).toMatchObject({ ok: 1, failed: 0 });
    expect(res.results[0].action).toBe("업로드");
    // config·new 두 개만 올림(shared는 대상에 있음)
    expect(tgt.blobPuts).toHaveLength(2);
    expect(tgt.blobPuts.every((b) => b.length && !b.chunked)).toBe(true);
    const stored = tgt.images.get("app")!.get("1.0")!;
    expect(stored.type).toBe(V2);
    expect(Buffer.compare(stored.bytes, m.bytes)).toBe(0);
  });

  it("manifest list는 하위 매니페스트를 digest로 먼저 올리고 목록을 태그로 올린다", async () => {
    const src = await make();
    const tgt = await make();
    const amd = src.image("multi", "amd64", ["x"]);
    const arm = src.image("multi", "arm64", ["y"]);
    const list = src.putManifest("multi", "1.0", LIST, {
      schemaVersion: 2,
      mediaType: LIST,
      manifests: [
        { mediaType: V2, digest: amd.digest, size: amd.size, platform: { architecture: "amd64", os: "linux" } },
        { mediaType: V2, digest: arm.digest, size: arm.size, platform: { architecture: "arm64", os: "linux" } },
      ],
    });
    const res = await executeTool(makeCtx(src, tgt), ["docker:docker-hosted/multi:1.0"]);
    expect(res).toMatchObject({ ok: 1, failed: 0 });
    const puts = tgt.log.filter((l) => l.startsWith("PUT /v2/multi/manifests/"));
    expect(puts).toEqual([`PUT /v2/multi/manifests/${amd.digest}`, `PUT /v2/multi/manifests/${arm.digest}`, "PUT /v2/multi/manifests/1.0"]);
    expect(tgt.images.get("multi")!.get("1.0")!.type).toBe(LIST);
    expect(sha(tgt.images.get("multi")!.get("1.0")!.bytes)).toBe(list.digest);
  });

  it("Bearer 도전이면 realm에서 토큰을 받아 쓰고, 토큰은 결과에 남지 않는다", async () => {
    const src = await make({ bearer: true });
    const tgt = await make({ bearer: true });
    src.image("app", "1.0", ["a"]);
    const res = await executeTool(makeCtx(src, tgt));
    expect(res).toMatchObject({ ok: 1, failed: 0 });
    expect(tgt.log).toContain("GET /v2/token");
    expect(tgt.authHeaders).toContain("Bearer secret-token");
    expect(JSON.stringify(res)).not.toContain("secret-token");
  });

  it("쓰는 도중 인증이 거부되면(토큰 발급 401) 남은 항목은 요청하지 않는다", async () => {
    const src = await make();
    const opts: Opts = { bearer: true };
    const tgt = await make(opts);
    src.image("app", "1.0", ["a"]);
    src.image("app", "2.0", ["b"]);
    const ctx = makeCtx(src, tgt);
    const entries = await nexus.plan(ctx);
    opts.deny = true;
    const results = await nexus.apply(ctx, entries.filter((e) => e.item.syncable));
    expect(results.map((r) => r.ok)).toEqual([false, false]);
    expect(results[0].message).toContain("401");
    expect(results[1].message).toContain("앞 항목의 인증 오류로 시도하지 않음");
  });

  it("비교 때 인증이 거부되면 저장소 안내 항목으로 남긴다", async () => {
    const src = await make({ deny: true });
    const tgt = await make();
    const items = fileItems(await runToolDiff(makeCtx(src, tgt)));
    expect(items).toEqual([expect.objectContaining({ key: "repo:docker-hosted", note: expect.stringContaining("이미지 목록을 읽지 못해") })]);
  });

  it("쓰기 직전 대상 태그가 비교 때와 다르면 덮어쓰지 않는다", async () => {
    const src = await make();
    const tgt = await make();
    src.image("app", "1.0", ["a"]);
    const ctx = makeCtx(src, tgt);
    const entries = await nexus.plan(ctx);
    // 비교 뒤 대상에 다른 내용으로 생김
    tgt.image("app", "1.0", ["other"]);
    const before = tgt.images.get("app")!.get("1.0")!.bytes;
    const [r] = await nexus.apply(ctx, entries.filter((e) => e.item.syncable));
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining("비교 이후 대상 태그가 생겨") });
    expect(tgt.images.get("app")!.get("1.0")!.bytes).toBe(before);
    expect(tgt.blobPuts).toHaveLength(0);
  });

  it("같은 호스트 리다이렉트는 따라가고, 다른 호스트로 가는 blob 리다이렉트는 받지 않는다", async () => {
    const same = await make({ redirect: "same" });
    const tgt1 = await make();
    same.image("app", "1.0", ["a"]);
    expect(await executeTool(makeCtx(same, tgt1))).toMatchObject({ ok: 1 });

    const other = await make({ redirect: "other" });
    const tgt2 = await make();
    other.image("app", "1.0", ["a"]);
    const res = await executeTool(makeCtx(other, tgt2));
    expect(res.failed).toBe(1);
    expect(res.results[0].message).toContain("다른 호스트로 리다이렉트되어 받지 않음");
  });

  it("한 번에 올리기를 거부하면 PATCH로 다시 올린다", async () => {
    const src = await make();
    const tgt = await make({ refuseMonolithic: true });
    src.image("app", "1.0", ["a"]);
    const res = await executeTool(makeCtx(src, tgt));
    expect(res).toMatchObject({ ok: 1, failed: 0 });
    expect(tgt.log.some((l) => l.startsWith("PATCH /v2/app/blobs/uploads/"))).toBe(true);
  });

  it("전송 중 동기화 스위치를 끄면 그 항목과 남은 항목을 중단으로 끝낸다", async () => {
    const src = await make();
    const tgt = await make({
      stallBlobPut: () => {
        sw.stopped = true;
        sw.ac.abort(new Error("동기화 스위치를 꺼 중지함"));
      },
    });
    src.image("app", "1.0", ["a"]);
    src.image("app", "2.0", ["b"]);
    const res = await executeTool(makeCtx(src, tgt));
    expect(res.ok).toBe(0);
    expect(res.stopped).toBe(2);
    expect(tgt.images.get("app")).toBeUndefined();
  });
});

describe("Nexus docker: 설정", () => {
  const input = (registries: { repo: string; source: string; target: string }[], token = "pw") => [
    {
      name: "nx",
      source: { url: "http://nexus-a:8081", user: "u", token },
      target: { url: "http://nexus-b:8081", user: "u", token },
      dockerRegistries: registries,
    },
  ];

  it("계정·비밀번호가 든 레지스트리 주소와 겹치는 저장소 이름을 거부한다", () => {
    expect(() => saveToolPairs("nexus", input([{ repo: "d", source: "http://u:p@a:8083", target: "http://b:8083" }]))).toThrow("계정·비밀번호");
    expect(() => saveToolPairs("nexus", input([{ repo: "d", source: "ftp://a", target: "http://b:8083" }]))).toThrow("http://");
    const dup = { repo: "d", source: "http://a:8083", target: "http://b:8083" };
    expect(() => saveToolPairs("nexus", input([dup, dup]))).toThrow("겹칩니다");
  });

  it("레지스트리 주소를 추가·변경하려면 비밀번호를 다시 입력해야 한다", () => {
    const reg = { repo: "d", source: "http://a:8083", target: "http://b:8083" };
    const saved = saveToolPairs("nexus", input([reg]));
    expect(saved.nexus[0].dockerRegistries).toEqual([reg]);
    // 같은 주소면 비밀번호를 비워도 유지
    expect(saveToolPairs("nexus", input([reg], "")).nexus[0].target.token).toBe("pw");
    expect(() => saveToolPairs("nexus", input([{ ...reg, target: "http://evil:8083" }], ""))).toThrow("target docker 레지스트리 주소를 바꾸거나 추가하려면");
  });
});

