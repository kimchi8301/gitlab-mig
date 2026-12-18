import { createHash } from "node:crypto";
import type { Entry } from "../context";
import { mapLimit } from "../gitlab";
import { progressReporter, reportRun } from "../lanes";
import type { Change, DiffItem, Side, ToolEndpoint } from "../types";
import type { ToolCtx } from "./context";
import { STOP_STATUS, ToolError, ToolHttp, type ReqOpts } from "./http";

/**
 * Nexus docker hosted 저장소의 이미지(태그) 비교·복사. 대시보드가 source 레지스트리에서 받아 target 레지스트리로 스트림 복사한다(디스크에 쌓지 않음).
 * - 항목 하나 = 이미지:태그. 키는 `docker:<저장소>/<이미지>:<태그>`
 * - 비교: 태그마다 매니페스트 digest(Docker-Content-Digest). 대상에만 있는 태그는 extra(건드리지 않음)
 * - 쓰기: 대상에 없는 blob만 올리고(HEAD로 확인), 원본 매니페스트 바이트를 그대로 PUT 한다(digest 유지)
 * - OCI 형식은 복사하지 않는다(docs/migration-scripts/nexus/server/05-copy.sh와 같음. 3.18.1은 OCI 매니페스트에 docker v2 Content-Type을 붙여 내보냄)
 * - 인증: 연결 쌍의 Nexus 계정으로 Basic을 보내고, 401 Bearer 도전이면 realm에서 토큰을 받아 다시 보낸다
 */

const DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";
const DOCKER_LIST = "application/vnd.docker.distribution.manifest.list.v2+json";
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
const ACCEPT = [DOCKER_MANIFEST, DOCKER_LIST, OCI_MANIFEST, OCI_INDEX].join(", ");

const PAGE = 1000;
const IMAGE_PARALLEL = 3;
const TAG_PARALLEL = 6;
/** nexus.ts 파일 전송과 같은 기준: 이 시간 동안 주고받은 바이트가 없을 때만 끊는다 */
const IDLE_MS = 10 * 60_000;
const MB = 1024 * 1024;
/** 한 번에 올리기(PUT 본문)를 받지 않을 때 레지스트리가 내는 상태. 이때만 PATCH 방식으로 한 번 다시 올린다 */
const MONOLITHIC_REFUSED = new Set([400, 405, 415, 416, 501]);

export const NO_REGISTRY = "docker 레지스트리 주소 미설정: 설정의 Nexus 연결에서 이 저장소의 source·target 레지스트리 주소를 입력하세요";

export type DockerInfo = { image: string; tag: string; digest: string; plannedDest: string | null };
type DockerPayload = { repo: string; format: string; path: string; docker: DockerInfo };
type Descriptor = { mediaType?: string; digest: string; size?: number; urls?: string[] };
type ManifestJson = { mediaType?: string; schemaVersion?: number; config?: Descriptor; layers?: Descriptor[]; manifests?: Descriptor[] };
/** digest: 레지스트리가 알려 준 값(없으면 내용 해시), computed: 받은 바이트의 sha256 */
type Manifest = { digest: string; computed: string; mediaType: string; bytes: Uint8Array; json: ManifestJson };

type Challenge = { realm: string; service?: string; scope?: string };

function parseBearer(header?: string): Challenge | undefined {
  if (!header || !/^\s*Bearer\s/i.test(header)) return undefined;
  const params = Object.fromEntries([...header.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1].toLowerCase(), m[2]]));
  return params.realm ? { realm: params.realm, service: params.service, scope: params.scope } : undefined;
}

const withBearer = (opts: ReqOpts, token?: string): ReqOpts => (token ? { ...opts, headers: { ...opts.headers, Authorization: `Bearer ${token}` } } : opts);

/**
 * docker 레지스트리 HTTP(v2 API). 요청 제한·재시도·동기화 스위치 중단·오류 가리기는 ToolHttp를 그대로 쓴다.
 * 토큰·비밀번호는 Authorization 헤더로만 보내고 로그·오류 문구에 넣지 않는다
 */
export class Registry {
  private http: ToolHttp;
  private base: URL;
  private challenge?: Challenge;
  private tokens = new Map<string, string>();

  constructor(
    public side: Side,
    readonly url: string,
    account: ToolEndpoint,
  ) {
    this.base = new URL(url);
    this.http = new ToolHttp(side, { url, user: account.user, token: account.token });
  }

  /** 원격이 준 주소(Location·realm)를 이 레지스트리 기준 경로로 바꾼다. 다른 호스트이거나 설정한 주소 밖이면 undefined(인증값을 보내지 않음) */
  local(raw: string, from: string): string | undefined {
    const u = URL.parse(raw, `${this.url}${from}`);
    if (!u || u.origin !== this.base.origin) return undefined;
    const prefix = this.base.pathname.replace(/\/+$/, "");
    if (prefix && !u.pathname.startsWith(`${prefix}/`)) return undefined;
    return u.pathname.slice(prefix.length) + u.search;
  }

  /**
   * scope: Bearer 토큰 범위(예: repository:img:pull). followSameHost면 같은 호스트(설정한 주소 안)로의 리다이렉트만 따라간다(blob 받기).
   * 다른 호스트로 보내면 인증값이 새 나갈 수 있어 받지 않는다
   */
  async request(method: string, path: string, scope: string | undefined, opts: ReqOpts & { followSameHost?: boolean } = {}): Promise<Response | null> {
    for (let hop = 0; ; hop++) {
      try {
        return await this.authed(method, path, scope, opts);
      } catch (e) {
        if (!(e instanceof ToolError) || !opts.followSameHost || !e.location || hop >= 3) throw e;
        const next = this.local(e.location, path);
        if (!next) throw new ToolError(this.side, e.status, `${this.side} ${method} ${path.split("?")[0]} → ${e.status} 다른 호스트로 리다이렉트되어 받지 않음(인증값 보호)`);
        path = next;
      }
    }
  }

  private async authed(method: string, path: string, scope: string | undefined, opts: ReqOpts): Promise<Response | null> {
    // 스트림 본문은 다시 보낼 수 없으므로, Bearer 방식이면 보내기 전에 새 토큰을 받아 둔다(앞 단계 POST에서 도전을 받아 둠)
    const stream = opts.body instanceof ReadableStream;
    const token = this.challenge ? await this.token(scope, stream) : undefined;
    try {
      return await this.http.request(method, path, withBearer(opts, token));
    } catch (e) {
      const c = e instanceof ToolError && e.status === 401 && !stream ? parseBearer(e.challenge) : undefined;
      if (!c) throw e;
      // Basic만으로 안 되거나 토큰이 만료되면 realm에서 (새) 토큰을 받아 한 번 다시 보낸다
      this.challenge = c;
      return this.http.request(method, path, withBearer(opts, await this.token(scope, true)));
    }
  }

  private async token(scope: string | undefined, fresh: boolean): Promise<string> {
    const c = this.challenge!;
    const want = scope ?? c.scope ?? "";
    const cached = this.tokens.get(want);
    if (cached && !fresh) return cached;
    const path = this.local(c.realm, "/");
    if (!path) throw new ToolError(this.side, 401, `${this.side} 토큰 발급 주소가 설정한 레지스트리 주소 밖이라 계정을 보내지 않음`);
    const q = new URLSearchParams();
    if (c.service) q.set("service", c.service);
    if (want) q.set("scope", want);
    const res = await this.http.request("GET", q.size ? `${path}${path.includes("?") ? "&" : "?"}${q}` : path, { headers: { Accept: "application/json" } });
    const body = (await res!.json().catch(() => ({}))) as { token?: string; access_token?: string };
    const t = body.token ?? body.access_token;
    if (!t) throw new ToolError(this.side, 401, `${this.side} 레지스트리 토큰을 받지 못함`);
    this.tokens.set(want, t);
    return t;
  }
}

/** 연결 쌍·방향별 레지스트리 클라이언트(토큰을 실행 안에서 다시 쓴다) */
const clients = new WeakMap<ToolCtx, Map<string, { origin: Registry; dest: Registry }>>();

export function registries(ctx: ToolCtx, repo: string): { origin: Registry; dest: Registry } | undefined {
  const r = ctx.pair.dockerRegistries?.find((x) => x.repo === repo);
  if (!r) return undefined;
  let byRepo = clients.get(ctx);
  if (!byRepo) clients.set(ctx, (byRepo = new Map()));
  let c = byRepo.get(repo);
  if (!c) {
    const source = new Registry("source", r.source, ctx.pair.source);
    const target = new Registry("target", r.target, ctx.pair.target);
    c = ctx.direction === "forward" ? { origin: source, dest: target } : { origin: target, dest: source };
    byRepo.set(repo, c);
  }
  return c;
}

/** 이미지 이름 경로. URL 정규화로 다른 API 경로에 닿지 않게 . .. 조각은 받지 않는다 */
function imagePath(image: string) {
  const parts = image.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) throw new Error(`쓸 수 없는 이미지 이름: ${image}`);
  return `/v2/${parts.map(encodeURIComponent).join("/")}`;
}
// digest(sha256:…)의 : 는 그대로 둔다
const ref = (r: string) => encodeURIComponent(r).replace(/%3A/gi, ":");
const manifestPath = (image: string, r: string) => `${imagePath(image)}/manifests/${ref(r)}`;
const blobPath = (image: string, digest: string) => `${imagePath(image)}/blobs/${ref(digest)}`;
const pullScope = (image: string) => `repository:${image}:pull`;
const pushScope = (image: string) => `repository:${image}:pull,push`;
const short = (digest: string) => digest.replace(/^sha256:/, "").slice(0, 12);

export const dockerKey = (repo: string, image: string, tag: string) => `docker:${repo}/${image}:${tag}`;
function parseKey(repo: string, key: string): { image: string; tag: string } | undefined {
  const rest = key.slice(`docker:${repo}/`.length);
  const at = rest.lastIndexOf(":");
  return at > 0 ? { image: rest.slice(0, at), tag: rest.slice(at + 1) } : undefined;
}

/** _catalog·tags/list를 끝까지 읽는다. 다음 페이지는 Link rel="next"의 last 값만 받아 같은 경로로 묻는다(원격 주소로 요청하지 않음) */
async function listPaged(reg: Registry, path: string, field: "repositories" | "tags", scope: string): Promise<string[]> {
  const out: string[] = [];
  let last: string | undefined;
  for (;;) {
    const q = `n=${PAGE}${last ? `&last=${encodeURIComponent(last)}` : ""}`;
    // 태그가 없는 이미지는 tags/list가 404일 수 있다
    const res = await reg.request("GET", `${path}?${q}`, scope, { headers: { Accept: "application/json" }, allow404: field === "tags" });
    if (!res) return out;
    const page = ((await res.json()) as Record<string, string[] | null>)[field] ?? [];
    out.push(...page);
    const link = res.headers.get("link")?.match(/<([^>]*)>\s*;\s*rel="?next"?/i)?.[1];
    const next = link ? (URL.parse(link, "http://x")?.searchParams.get("last") ?? undefined) : undefined;
    if (!next || next === last || !page.length) return out;
    last = next;
  }
}

const listTags = (reg: Registry, image: string) => listPaged(reg, `${imagePath(image)}/tags/list`, "tags", pullScope(image));

async function getManifest(reg: Registry, image: string, r: string, scope: string): Promise<Manifest | null> {
  const res = await reg.request("GET", manifestPath(image, r), scope, { headers: { Accept: ACCEPT }, allow404: true });
  if (!res) return null;
  const bytes = new Uint8Array(await res.arrayBuffer());
  const computed = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  let json: ManifestJson = {};
  try {
    json = JSON.parse(new TextDecoder().decode(bytes)) as ManifestJson;
  } catch {
    // JSON이 아니면 Content-Type으로만 형식을 본다(아래에서 지원하지 않음으로 처리)
  }
  // 형식은 본문 mediaType으로 본다(3.18.1은 OCI 매니페스트에도 docker v2 Content-Type을 붙인다). OCI는 mediaType을 생략할 수 있다
  const header = (res.headers.get("content-type") ?? "").split(";")[0].trim();
  const mediaType = json.mediaType ?? (json.manifests ? OCI_INDEX : json.config?.mediaType?.includes(".oci.") ? OCI_MANIFEST : header);
  return { digest: res.headers.get("docker-content-digest") ?? computed, computed, mediaType, bytes, json };
}

/** 대상 태그(또는 digest)의 매니페스트 digest. 없으면 null. HEAD에 digest 헤더가 없으면 받아서 계산한다 */
async function headDigest(reg: Registry, image: string, r: string, scope: string): Promise<string | null> {
  const res = await reg.request("HEAD", manifestPath(image, r), scope, { headers: { Accept: ACCEPT }, allow404: true });
  if (!res) return null;
  return res.headers.get("docker-content-digest") ?? (await getManifest(reg, image, r, scope))?.digest ?? null;
}

/** 복사하지 않는 형식이면 사유. list=false면 manifest list·index도 받지 않는다(하위 매니페스트) */
function unsupported(m: Manifest, list = true): string | undefined {
  if (m.mediaType.startsWith("application/vnd.oci.")) return `OCI 형식(${m.mediaType}) 이미지는 복사하지 않음(수동 이관, Nexus 작업가이드 4.4)`;
  if (m.mediaType === DOCKER_MANIFEST || (list && m.mediaType === DOCKER_LIST)) return undefined;
  return `지원하지 않는 매니페스트 형식(${m.mediaType || "알 수 없음"}): 수동 이관`;
}

/** 화면 크기: 이미지 매니페스트는 config + 레이어 합. manifest list는 모름 */
function sizeOf(m: Manifest): number | undefined {
  if (m.json.manifests || !m.json.layers) return undefined;
  return [m.json.config, ...m.json.layers].reduce((n, d) => n + (d?.size ?? 0), 0);
}

type Row = { image: string; tag: string; inOrigin: boolean; inDest?: boolean };

/**
 * docker 저장소 하나의 비교. only가 있으면 그 저장소의 고른 태그만 양쪽에서 조회한다(목록을 읽지 않음).
 * destUsable이 거짓이면(대상 저장소 없음·형식 다름) 대상은 읽지 않는다
 */
export async function planDocker(
  ctx: ToolCtx,
  repo: string,
  destUsable: boolean,
  blocked: string | undefined,
  only?: ReadonlySet<string>,
): Promise<Entry<DockerPayload>[]> {
  const reg = registries(ctx, repo)!;
  let rows: Row[];
  const picked = only ? [...only].filter((k) => k.startsWith(`docker:${repo}/`)).map((k) => parseKey(repo, k)) : undefined;
  if (picked) {
    rows = picked.filter((p) => !!p).map((p) => ({ ...p, inOrigin: true }));
  } else {
    const catalog = (r: Registry) => listPaged(r, "/v2/_catalog", "repositories", "registry:catalog:*");
    const [o, d] = await Promise.all([catalog(reg.origin), destUsable ? catalog(reg.dest) : Promise.resolve([])]);
    const oSet = new Set(o);
    const dSet = new Set(d);
    const perImage = await mapLimit([...new Set([...o, ...d])].sort(), IMAGE_PARALLEL, async (image) => {
      const [ot, dt] = await Promise.all([oSet.has(image) ? listTags(reg.origin, image) : [], dSet.has(image) ? listTags(reg.dest, image) : []]);
      const os = new Set(ot);
      const ds = new Set(dt);
      return [...new Set([...ot, ...dt])].sort().map((tag): Row => ({ image, tag, inOrigin: os.has(tag), inDest: ds.has(tag) }));
    });
    rows = perImage.flat();
  }
  const entries = await mapLimit(rows, TAG_PARALLEL, async (row): Promise<Entry<DockerPayload> | null> => {
    const { image, tag } = row;
    const base = { key: dockerKey(repo, image, tag), scope: repo, scopeRel: `#browse/browse:${repo}`, title: `${image}:${tag}`, type: "docker" };
    const payload = (digest: string, plannedDest: string | null): DockerPayload => ({ repo, format: "docker", path: `${image}:${tag}`, docker: { image, tag, digest, plannedDest } });
    // 대상에만 있는 태그는 건드리지 않는다
    if (!row.inOrigin) return { item: { ...base, status: "extra", changes: [], syncable: false }, payload: payload("", null) };
    let src: Manifest | null;
    let dest: string | null;
    try {
      src = await getManifest(reg.origin, image, tag, pullScope(image));
      dest = row.inDest === false || !destUsable ? null : await headDigest(reg.dest, image, tag, pullScope(image));
    } catch (e) {
      // 인증·권한·중단은 저장소 단위로 올리고, 태그 하나의 다른 오류는 그 태그만 안내한다
      if (e instanceof ToolError && [STOP_STATUS, 401, 403].includes(e.status)) throw e;
      const item: DiffItem = { ...base, status: row.inDest ? "different" : "missing", changes: [], syncable: false, note: `매니페스트를 읽지 못해 비교하지 않음: ${(e as Error).message}` };
      return { item, payload: payload("", null) };
    }
    // 목록과 조회 사이에 원본에서 지워진 태그
    if (!src) return null;
    const why = unsupported(src);
    const changes: Change[] = dest && dest !== src.digest ? [{ field: "digest", from: short(src.digest), to: short(dest) }] : [];
    return {
      item: {
        ...base,
        size: sizeOf(src),
        status: !dest ? "missing" : changes.length ? "different" : "same",
        changes,
        syncable: !blocked && !why,
        note: blocked ?? why,
      },
      payload: payload(src.digest, dest),
      snap: { origin: { digest: src.digest }, dest: dest ? { digest: dest } : undefined },
    };
  });
  return entries.filter((e): e is Entry<DockerPayload> => !!e);
}

/** 전송 진행 표시와 무응답 끊기(blob 여러 개를 이어 보내는 동안 하나로 쓴다) */
function transfer() {
  const idle = new AbortController();
  const show = progressReporter();
  let last = Date.now();
  let label = "";
  let sent = 0;
  let total = 0;
  const text = () => `${label} ${(sent / MB).toFixed(1)}${total ? ` / ${(total / MB).toFixed(1)}` : ""} MB 전송`;
  const watch = setInterval(() => {
    if (Date.now() - last > IDLE_MS) idle.abort(new Error(`${IDLE_MS / 60_000}분 동안 전송이 없어 중단함`));
    else if (Date.now() - last >= 60_000) show(`${text()} · ${Math.floor((Date.now() - last) / 60_000)}분째 진행 없음`);
  }, 5000);
  return {
    signal: idle.signal,
    begin(name: string, size: number) {
      [label, sent, total, last] = [name, 0, size, Date.now()];
      show(text());
    },
    /** 같은 blob을 다시 보낼 때 보낸 크기를 처음부터 센다 */
    reset() {
      [sent, last] = [0, Date.now()];
    },
    add(n: number) {
      last = Date.now();
      sent += n;
      show(text());
    },
    done() {
      clearInterval(watch);
      show(undefined);
    },
  };
}
type Transfer = ReturnType<typeof transfer>;

/** 응답 Location(상대·절대)을 이 레지스트리 경로로. 다른 호스트면 보내지 않는다 */
function uploadLocation(reg: Registry, res: Response, from: string): string {
  const raw = res.headers.get("location");
  if (!raw) throw new Error(`${reg.side} 업로드 주소(Location)를 받지 못함`);
  const path = reg.local(raw, from);
  if (!path) throw new Error(`${reg.side} 업로드 주소가 설정한 레지스트리 주소 밖이라 보내지 않음(인증값 보호)`);
  return path;
}

const withDigest = (loc: string, digest: string) => `${loc}${loc.includes("?") ? "&" : "?"}digest=${encodeURIComponent(digest)}`;

function checkDigest(res: Response | null, want: string, what: string) {
  const got = res?.headers.get("docker-content-digest");
  if (got && got !== want) throw new Error(`대상이 받은 ${what} digest(${short(got)})가 원본(${short(want)})과 다름`);
}

/** 원본 blob을 받는 스트림(전송 바이트를 진행 표시에 더함). 같은 호스트 리다이렉트만 따라간다 */
async function openBlob(reg: Registry, image: string, b: Descriptor, xfer: Transfer) {
  // 대상 쓰기가 실패하면 받던 원본 연결도 끊는다(스트림은 PUT이 잡고 있어 cancel로 닫을 수 없다)
  const own = new AbortController();
  const signal = AbortSignal.any([xfer.signal, own.signal]);
  const res = (await reg.request("GET", blobPath(image, b.digest), pullScope(image), { followSameHost: true, timeoutMs: 0, signal }))!;
  const header = res.headers.get("content-length");
  const length = header !== null ? Number(header) : b.size;
  if (length === undefined || (b.size !== undefined && length !== b.size)) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`원본 blob ${short(b.digest)} 크기가 매니페스트와 다름`);
  }
  const stream = (res.body ?? new Blob([]).stream()).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, c) {
        xfer.add(chunk.byteLength);
        c.enqueue(chunk);
      },
    }),
  );
  return { stream, length, cancel: () => own.abort(new Error("대상 쓰기 실패로 원본 받기를 멈춤")) };
}

/** blob 하나를 올린다: POST로 업로드를 열고 PUT ?digest= 로 원본 스트림을 보낸다. 한 번에 올리기를 거부하면 PATCH 후 빈 PUT으로 한 번 다시 */
async function uploadBlob(reg: { origin: Registry; dest: Registry }, image: string, b: Descriptor, xfer: Transfer) {
  const scope = pushScope(image);
  const uploads = `${imagePath(image)}/blobs/uploads/`;
  const start = async () => uploadLocation(reg.dest, (await reg.dest.request("POST", uploads, scope))!, uploads);
  const send = (loc: string, method: "PUT" | "PATCH", body: Awaited<ReturnType<typeof openBlob>>) =>
    reg.dest.request(method, method === "PUT" ? withDigest(loc, b.digest) : loc, scope, {
      body: body.stream,
      headers: { "Content-Type": "application/octet-stream", "Content-Length": String(body.length) },
      timeoutMs: 0,
      signal: xfer.signal,
    });
  let loc = await start();
  let body = await openBlob(reg.origin, image, b, xfer);
  try {
    checkDigest(await send(loc, "PUT", body), b.digest, "blob");
    return;
  } catch (e) {
    body.cancel();
    if (!(e instanceof ToolError) || !MONOLITHIC_REFUSED.has(e.status)) throw e;
  }
  loc = await start();
  xfer.reset();
  body = await openBlob(reg.origin, image, b, xfer);
  try {
    const res = (await send(loc, "PATCH", body))!;
    const done = await reg.dest.request("PUT", withDigest(uploadLocation(reg.dest, res, loc), b.digest), scope);
    checkDigest(done, b.digest, "blob");
  } catch (e) {
    body.cancel();
    throw e;
  }
}

/** 매니페스트 하나가 가리키는 config·layer blob 중 대상에 없는 것만 올린다(외부 URL 레이어는 레지스트리에 없어 뺀다) */
async function copyBlobs(reg: { origin: Registry; dest: Registry }, image: string, m: Manifest, xfer: Transfer) {
  const blobs = [m.json.config, ...(m.json.layers ?? [])].filter((d): d is Descriptor => !!d?.digest && !d.urls?.length);
  for (const [i, b] of blobs.entries()) {
    if (await reg.dest.request("HEAD", blobPath(image, b.digest), pushScope(image), { allow404: true })) continue;
    xfer.begin(`blob ${i + 1}/${blobs.length}`, b.size ?? 0);
    await uploadBlob(reg, image, b, xfer);
  }
}

/** 원본 바이트를 그대로, 원본 mediaType으로 올린다(digest 유지) */
async function putManifest(reg: Registry, image: string, r: string, m: Manifest) {
  const res = await reg.request("PUT", manifestPath(image, r), pushScope(image), { body: m.bytes as Uint8Array<ArrayBuffer>, headers: { "Content-Type": m.mediaType } });
  checkDigest(res, m.digest, "매니페스트");
}

/** 태그 하나를 복사한다. 쓰기 직전 대상 digest가 비교 때와 다르면 쓰지 않는다 */
export async function writeDocker(ctx: ToolCtx, entry: Entry<DockerPayload>): Promise<string> {
  const { item, payload: p } = entry;
  const { image, tag, plannedDest } = p.docker;
  reportRun(0, `${p.repo} · ${image}:${tag}`, item.key);
  const reg = registries(ctx, p.repo);
  if (!reg) throw new Error(NO_REGISTRY);
  const push = pushScope(image);
  const src = await getManifest(reg.origin, image, tag, pullScope(image));
  if (!src) throw new Error("비교 이후 원본에서 태그가 사라져 쓰지 않음");
  const why = unsupported(src);
  if (why) throw new Error(why);
  if (src.computed !== src.digest) throw new Error(`원본 매니페스트 digest(${short(src.digest)})가 내용과 달라 복사하지 않음`);
  // 비교와 쓰기 사이(차례 대기·앞 항목 전송 시간)에 대상에서 생기거나 바뀐 태그는 덮어쓰지 않는다
  const now = await headDigest(reg.dest, image, tag, push);
  if (now !== plannedDest) {
    throw new Error(`비교 이후 대상 태그가 ${!now ? "사라져" : plannedDest ? "바뀌어" : "생겨"} 쓰지 않음(다시 비교 후 실행)`);
  }
  const xfer = transfer();
  try {
    if (src.mediaType === DOCKER_LIST) {
      // 하위 매니페스트(플랫폼별)를 먼저 올린다. 대상에 이미 있으면 건너뛴다
      for (const child of src.json.manifests ?? []) {
        if ((await headDigest(reg.dest, image, child.digest, push)) === child.digest) continue;
        const m = await getManifest(reg.origin, image, child.digest, pullScope(image));
        if (!m) throw new Error(`원본 하위 매니페스트 ${short(child.digest)} 없음`);
        if (m.computed !== child.digest) throw new Error(`원본 하위 매니페스트 ${short(child.digest)} 내용이 digest와 다름`);
        const childWhy = unsupported(m, false);
        if (childWhy) throw new Error(`하위 매니페스트 ${short(child.digest)}: ${childWhy}`);
        await copyBlobs(reg, image, m, xfer);
        await putManifest(reg.dest, image, child.digest, m);
      }
    } else {
      await copyBlobs(reg, image, src, xfer);
    }
    await putManifest(reg.dest, image, tag, src);
  } finally {
    xfer.done();
  }
  const after = await headDigest(reg.dest, image, tag, push);
  if (after !== src.digest) throw new Error(`쓴 뒤 대상 digest(${after ? short(after) : "없음"})가 원본(${short(src.digest)})과 다름`);
  entry.after = { origin: { digest: src.digest }, dest: { digest: after } };
  return item.status === "missing" ? "업로드" : "덮어씀";
}
