import { createHash } from "node:crypto";
import { eachEntry, type Entry } from "../context";
import { pairByKey, statusOf } from "../diff-core";
import { mapLimit } from "../gitlab";
import { progressReporter, reportRun } from "../lanes";
import type { Change, DiffItem } from "../types";
import type { ToolCtx, ToolModule } from "./context";
import { stopOnAuthError, ToolError, type ToolHttp } from "./http";

/**
 * Nexus hosted 저장소의 파일(asset) 비교·동기화.
 * - 비교: 저장소 이름이 같은 hosted 저장소끼리, 경로가 같은 파일의 체크섬(SHA-1, 없으면 MD5)을 비교한다
 * - 동기화: 원본에서 내려받아 대상 저장소 경로에 PUT 한다(maven2·raw 형식만)
 * - 사용자·역할·토큰·저장소 설정은 옮기지 않는다. 대상에만 있는 파일은 건드리지 않는다
 * - maven2 의 체크섬 파일(.md5·.sha1 등)은 Nexus가 만들어 주므로 비교하지 않는다(raw 는 올린 파일이라 비교한다)
 */

type Repo = { name: string; format: string; type: string };
type Asset = { path: string; sha1?: string; md5?: string; size?: number };
/** plannedDest: 비교 때 본 대상 체크섬(없으면 null). 메타데이터는 쓰기 직전에 다시 확인한다 */
type Payload = { repo: string; path: string; plannedDest?: Asset | null; has?: { sha1: boolean; md5: boolean } };

/** 경로에 PUT 해서 올릴 수 있는 형식 */
export const PUT_FORMATS = new Set(["maven2", "raw"]);
const CHECKSUM_RE = /\.(md5|sha1|sha256|sha512)$/i;
const REPO_PARALLEL = 3;
/** 파일 전송은 전체 시간 제한 없이, 이 시간 동안 받은 바이트가 없을 때만 끊는다(큰 파일이 느린 망에서 매번 끊기지 않게) */
const IDLE_MS = 10 * 60_000;
/** 메타데이터처럼 작은 파일 읽기 */
const SMALL_FILE_TIMEOUT_MS = 10 * 60_000;
const MB = 1024 * 1024;

type AssetPage = {
  items: { path: string; checksum?: { sha1?: string; md5?: string }; fileSize?: number }[];
  continuationToken: string | null;
};

async function listRepos(http: ToolHttp): Promise<Repo[]> {
  return http.json<Repo[]>("/service/rest/v1/repositories");
}

export async function listAssets(http: ToolHttp, repo: string, format: string): Promise<Asset[]> {
  const out: Asset[] = [];
  let token: string | null = null;
  do {
    const q: string = token ? `&continuationToken=${encodeURIComponent(token)}` : "";
    const page: AssetPage = await http.json<AssetPage>(`/service/rest/v1/assets?repository=${encodeURIComponent(repo)}${q}`);
    for (const a of page.items) {
      // 3.98 은 경로 앞에 / 가 붙는다
      const asset = toAsset(a);
      if (format === "maven2" && CHECKSUM_RE.test(asset.path)) continue;
      out.push(asset);
    }
    token = page.continuationToken;
  } while (token);
  return out;
}

const toAsset = (a: AssetPage["items"][number]): Asset => ({
  path: a.path.replace(/^\/+/, ""),
  sha1: a.checksum?.sha1,
  md5: a.checksum?.md5,
  size: a.fileSize,
});

/**
 * 경로 하나의 파일을 검색 API로 찾는다(선택 동기화가 저장소 전체 목록을 읽지 않게. 3.18은 목록이 페이지당 10건이라 큰 저장소는 수 분 걸린다).
 * raw는 이름이 경로(3.98은 앞에 /), maven2는 경로에서 groupId·artifactId·버전을 뽑아 찾는다.
 * 찾을 방법이 없는 형식·경로(메타데이터 등)는 undefined → 호출자가 목록 전체를 읽는다. 없으면 null
 */
export async function findAsset(http: ToolHttp, repo: string, format: string, path: string): Promise<Asset | null | undefined> {
  let queries: string[];
  if (format === "raw") queries = [`name=${encodeURIComponent(path)}`, `name=${encodeURIComponent(`/${path}`)}`];
  else if (format === "maven2") {
    const parts = path.split("/");
    if (parts.length < 4 || isMetadata(path)) return undefined;
    const q = (k: string, v: string) => `maven.${k}=${encodeURIComponent(v)}`;
    queries = [[q("groupId", parts.slice(0, -3).join(".")), q("artifactId", parts.at(-3)!), q("baseVersion", parts.at(-2)!)].join("&")];
  } else return undefined;
  for (const query of queries) {
    let token: string | null = null;
    do {
      const more: string = token ? `&continuationToken=${encodeURIComponent(token)}` : "";
      const page: AssetPage = await http.json<AssetPage>(`/service/rest/v1/search/assets?repository=${encodeURIComponent(repo)}&${query}${more}`);
      const hit = page.items.map(toAsset).find((a) => a.path === path);
      if (hit) return hit;
      token = page.continuationToken;
    } while (token);
  }
  // 검색 색인은 늦게 반영된다(방금 쓴 파일이 안 나옴). 파일이 실제로 없을 때만 없음으로 보고, 있으면 목록 전체로 다시 비교한다
  // (없는 것으로 잘못 보면 같은 파일을 다시 올리다 재배포 금지 저장소에서 실패한다)
  const head = await http.request("HEAD", assetUrl(repo, path), { allow404: true });
  return head ? undefined : null;
}

/**
 * 고른 경로들만 양쪽에서 찾는다. 어느 쪽이든 판단할 수 없는 경로가 있으면(검색 색인 지연, 찾을 수 없는 형식) undefined → 목록 전체를 읽는다.
 * 원본에 없는 경로도 목록으로 다시 확인한다
 */
async function findAssets(ctx: ToolCtx, repo: Repo, destUsable: boolean, paths: string[]): Promise<{ origin: Asset[]; dest: Asset[] } | undefined> {
  const origin: Asset[] = [];
  const dest: Asset[] = [];
  for (const path of paths) {
    const [o, d] = await Promise.all([
      findAsset(ctx.origin, repo.name, repo.format, path),
      destUsable ? findAsset(ctx.dest, repo.name, repo.format, path) : Promise.resolve(null),
    ]);
    if (!o || d === undefined) return undefined;
    origin.push(o);
    if (d) dest.push(d);
  }
  return { origin, dest };
}

/** 두 파일의 체크섬 비교. 같은 종류가 양쪽에 없으면 비교할 수 없다(null) */
export function checksumDiff(a: Asset, b: Asset): { field: string; from: string; to: string } | null | "unknown" {
  const field = a.sha1 && b.sha1 ? "sha1" : a.md5 && b.md5 ? "md5" : null;
  if (!field) return "unknown";
  return a[field] === b[field] ? null : { field, from: a[field]!.slice(0, 12), to: b[field]!.slice(0, 12) };
}

const keyOf = (repo: string, path: string) => `asset:${repo}/${path}`;
const repoOfKey = (key: string) => key.slice("asset:".length, key.indexOf("/"));

/** 저장소 경로 URL. URL 정규화로 다른 API 경로에 닿지 않게 . .. 조각은 받지 않는다 */
export function assetUrl(repo: string, path: string) {
  const parts = path.split("/");
  if (parts.some((p) => p === "." || p === "..")) throw new Error(`쓸 수 없는 경로: ${path}`);
  return `/repository/${encodeURIComponent(repo)}/${parts.map(encodeURIComponent).join("/")}`;
}

/** 메타데이터는 내용 파일을 다 올린 뒤에 올린다 */
export const isMetadata = (path: string) => /(^|\/)maven-metadata\.xml$/.test(path);
const dirOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/** 저장소 단위로만 나오는 안내 항목(파일이 없거나 저장소 자체를 쓸 수 없을 때) */
/** 화면 항목 필터용 확장자(폴더 이름의 점은 보지 않음) */
const extOf = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "(확장자 없음)";
};

function repoItem(name: string, status: DiffItem["status"], note: string): Entry<Payload> {
  return {
    item: { key: `repo:${name}`, scope: name, scopeRel: `#browse/browse:${name}`, title: "(저장소)", type: "저장소", status, changes: [], syncable: false, note },
    payload: { repo: name, path: "" },
  };
}

async function plan(ctx: ToolCtx, only?: ReadonlySet<string>): Promise<Entry<Payload>[]> {
  const wanted = new Set(ctx.pair.repositories);
  const onlyRepos = only ? new Set([...only].filter((k) => k.startsWith("asset:")).map(repoOfKey)) : null;
  const [originRepos, destRepos] = await Promise.all([listRepos(ctx.origin), listRepos(ctx.dest)]);
  const originByName = new Map(originRepos.map((r) => [r.name, r]));
  const destByName = new Map(destRepos.map((r) => [r.name, r]));
  const notes: Entry<Payload>[] = [];
  // 설정에 적은 저장소가 원본에 없거나 hosted 가 아니면 그 저장소만 안내하고 나머지는 비교한다(역방향 비교가 막히지 않게)
  for (const name of wanted) {
    const o = originByName.get(name);
    if (!o) notes.push(repoItem(name, destByName.has(name) ? "extra" : "missing", `원본(${ctx.origin.side})에 저장소 없음`));
    else if (o.type !== "hosted") notes.push(repoItem(name, "missing", `hosted 저장소가 아님(${o.type}): 비교하지 않음`));
  }
  const repos = originRepos
    .filter((r) => r.type === "hosted" && (!wanted.size || wanted.has(r.name)) && (!onlyRepos || onlyRepos.has(r.name)))
    .sort((a, b) => a.name.localeCompare(b.name));

  const perRepo = await mapLimit(repos, REPO_PARALLEL, async (repo) => {
    const destRepo = destByName.get(repo.name);
    const destUsable = destRepo?.type === "hosted" && destRepo.format === repo.format;
    const onlyPaths = only ? [...only].filter((k) => k.startsWith("asset:") && repoOfKey(k) === repo.name).map((k) => k.slice(`asset:${repo.name}/`.length)) : null;
    const found = onlyPaths ? await findAssets(ctx, repo, destUsable, onlyPaths) : undefined;
    const [origin, dest] = found
      ? [found.origin, found.dest]
      : await Promise.all([
          listAssets(ctx.origin, repo.name, repo.format),
          destUsable ? listAssets(ctx.dest, repo.name, repo.format) : Promise.resolve([]),
        ]);
    let blocked: string | undefined;
    if (!destRepo) blocked = "대상에 같은 이름의 저장소 없음: 대상에 hosted 저장소를 먼저 만드세요";
    else if (!destUsable) blocked = `대상 저장소 유형이 다름: ${destRepo.format}/${destRepo.type}`;
    else if (!PUT_FORMATS.has(repo.format)) blocked = `${repo.format} 형식은 자동 업로드를 지원하지 않음(수동 이관)`;
    return pairByKey(origin, dest, (a) => a.path)
      .filter((p) => !only || only.has(keyOf(repo.name, p.key)))
      .map((p): Entry<Payload> => {
        const changes: Change[] = [];
        let note = p.origin ? blocked : undefined;
        let comparable = true;
        if (p.origin && p.dest) {
          const diff = checksumDiff(p.origin, p.dest);
          if (diff === "unknown") {
            comparable = false;
            changes.push({ field: "체크섬", from: "(없음)", to: "(비교 불가)" });
            note = "양쪽에 같은 종류의 체크섬이 없어 비교할 수 없음(수동 확인)";
          } else if (diff) {
            changes.push(diff);
            if (p.origin.size !== undefined && p.dest.size !== undefined && p.origin.size !== p.dest.size) {
              changes.push({ field: "크기", from: String(p.origin.size), to: String(p.dest.size) });
            }
          }
        }
        const sum = (a: Asset) => ({ sha1: a.sha1 ?? "", md5: a.md5 ?? "" });
        return {
          item: {
            key: keyOf(repo.name, p.key),
            scope: repo.name,
            // 화면에서 Nexus 저장소 탐색 화면으로 연다
            scopeRel: `#browse/browse:${repo.name}`,
            title: p.key,
            size: p.origin?.size ?? p.dest?.size,
            type: extOf(p.key),
            status: statusOf(p, changes),
            changes,
            syncable: !!p.origin && !blocked && comparable,
            note,
          },
          payload: {
            repo: repo.name,
            path: p.key,
            plannedDest: p.dest ?? null,
            has: { sha1: !!p.origin?.sha1, md5: !!p.origin?.md5 },
          },
          snap: p.origin && comparable ? { origin: sum(p.origin), dest: p.dest ? sum(p.dest) : undefined } : undefined,
        };
      });
  });
  return [...notes, ...perRepo.flat()];
}

/** 내려받는 내용을 그대로 흘려보내며 SHA-1·MD5를 계산한다. 쓴 내용의 체크섬으로 확인 단계의 목록 재조회를 대신한다 */
function hashing(body: ReadableStream<Uint8Array> | null, onChunk: (bytes: number) => void) {
  const sha1 = createHash("sha1");
  const md5 = createHash("md5");
  const stream = (body ?? new Blob([]).stream()).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, c) {
        sha1.update(chunk);
        md5.update(chunk);
        onChunk(chunk.byteLength);
        c.enqueue(chunk);
      },
    }),
  );
  return { stream, digest: () => ({ sha1: sha1.digest("hex"), md5: md5.digest("hex") }) };
}

async function checksumOf(ctx: ToolCtx, url: string): Promise<Asset | null> {
  const res = await ctx.dest.request("GET", url, { allow404: true, timeoutMs: SMALL_FILE_TIMEOUT_MS });
  if (!res) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  return { path: url, sha1: createHash("sha1").update(buf).digest("hex"), md5: createHash("md5").update(buf).digest("hex") };
}

async function apply(ctx: ToolCtx, entries: Entry<Payload>[]) {
  const sorted = [...entries].sort((a, b) => Number(isMetadata(a.payload.path)) - Number(isMetadata(b.payload.path)));
  // 대상에 없던 내용 파일을 올리지 못한 디렉터리(과 그 상위)의 메타데이터는 올리지 않는다. 없는 버전을 가리키게 되기 때문이다.
  // 이미 있던 파일의 덮어쓰기 실패(재배포 금지 등)는 그 버전이 대상에 있으므로 메타데이터를 막지 않는다
  const failedDirs: string[] = [];
  return eachEntry(
    sorted,
    stopOnAuthError(async (entry) => {
      const { item, payload: p } = entry;
      // 화면 상단과 표에 지금 쓰는 파일을 보여 준다
      reportRun(0, `${p.repo} · ${p.path}`, item.key);
      const url = assetUrl(p.repo, p.path);
      if (isMetadata(p.path)) {
        const dir = dirOf(p.path);
        if (failedDirs.some((d) => d === dir || d.startsWith(`${dir}/`))) {
          throw new Error("같은 디렉터리의 내용 파일이 실패해 메타데이터를 올리지 않음");
        }
        // 메타데이터는 대상 CI가 배포하며 바꿀 수 있다. 비교 이후 대상이 바뀌었으면 덮어써 대상 버전을 지우지 않게 쓰지 않는다(작은 파일이라 비용이 적다)
        const now = await checksumOf(ctx, url);
        const planned = p.plannedDest;
        const changed = planned ? !now || checksumDiff(planned, now) !== null : now !== null;
        if (changed) throw new Error("비교 이후 대상 메타데이터가 바뀌어 쓰지 않음(다시 비교 후 실행)");
      }
      let sums: { sha1: string; md5: string };
      // 받은 바이트가 IDLE_MS 동안 없을 때만 끊는다. 보낸 크기는 상단 상태 줄에 보여 준다
      const idle = new AbortController();
      let last = Date.now();
      let sent = 0;
      const show = progressReporter();
      const watch = setInterval(() => {
        if (Date.now() - last > IDLE_MS) idle.abort(new Error(`${IDLE_MS / 60_000}분 동안 전송이 없어 중단함`));
        else if (Date.now() - last >= 60_000) show(`${(sent / MB).toFixed(1)} MB 전송 · ${Math.floor((Date.now() - last) / 60_000)}분째 진행 없음`);
      }, 5000);
      try {
        const src = (await ctx.origin.request("GET", url, { timeoutMs: 0, signal: idle.signal }))!;
        last = Date.now();
        const total = Number(src.headers.get("content-length")) || 0;
        const h = hashing(src.body, (n) => {
          last = Date.now();
          sent += n;
          show(`${(sent / MB).toFixed(1)}${total ? ` / ${(total / MB).toFixed(1)}` : ""} MB 전송`);
        });
        try {
          // 원본 Content-Type 을 그대로 보내면 form 형식일 때 서버가 본문을 폼으로 읽어 버린다
          await ctx.dest.request("PUT", url, {
            body: h.stream,
            headers: { "Content-Type": "application/octet-stream" },
            timeoutMs: 0,
            signal: idle.signal,
          });
        } catch (e) {
          await src.body?.cancel().catch(() => undefined);
          if (e instanceof ToolError && (e.status === 400 || e.status === 409) && item.status === "different") {
            e.message += " (저장소 쓰기 정책이 덮어쓰기를 막았을 수 있음: Deployment policy를 Allow redeploy로 바꾸거나 수동 처리)";
          }
          throw e;
        }
        sums = h.digest();
      } catch (e) {
        if (!isMetadata(p.path) && item.status === "missing") failedDirs.push(dirOf(p.path));
        throw e;
      } finally {
        clearInterval(watch);
        show(undefined);
      }
      // 확인: 쓴 내용의 체크섬을 양쪽 값으로 남긴다(원본에서 그 순간 받은 내용 = 대상에 쓴 내용).
      // 목록에 없던 종류의 체크섬은 비교 값과 모양을 맞추려고 비운다
      const snap = { sha1: p.has?.sha1 ? sums.sha1 : "", md5: p.has?.md5 ? sums.md5 : "" };
      // 메타데이터는 대상이 받은 뒤 다시 만들 수 있어, 작은 파일이니 대상 값을 다시 읽어 남긴다
      let destSnap = snap;
      if (isMetadata(p.path)) {
        const now = await checksumOf(ctx, url);
        if (now) destSnap = { sha1: p.has?.sha1 ? now.sha1! : "", md5: p.has?.md5 ? now.md5! : "" };
      }
      entry.after = { origin: snap, dest: destSnap };
      return item.status === "missing" ? "업로드" : "덮어씀";
    }),
    () => ctx.run && ctx.run.progress++,
  );
}

export const nexus: ToolModule<Payload> = { plan, apply };

/** 설정 화면의 연결 테스트 */
export async function testNexus(http: ToolHttp) {
  const res = (await http.request("GET", "/service/rest/v1/repositories", { headers: { Accept: "application/json" } }))!;
  const repos = (await res.json()) as Repo[];
  const server = res.headers.get("server") ?? "";
  const hosted = repos.filter((r) => r.type === "hosted");
  const warnings: string[] = [];
  const unsupported = hosted.filter((r) => !PUT_FORMATS.has(r.format)).map((r) => `${r.name}(${r.format})`);
  if (unsupported.length) warnings.push(`자동 업로드 미지원 형식 저장소: ${unsupported.join(", ")}`);
  // 3.77+ CE 는 EULA 동의 전에는 /repository 읽기·쓰기가 403 이다. 동의 API 가 없는 버전은 404
  const eula = await http.request("GET", "/service/rest/v1/system/eula", { allow404: true, headers: { Accept: "application/json" } }).catch(() => null);
  if (eula && ((await eula.json().catch(() => ({}))) as { accepted?: boolean }).accepted === false) {
    warnings.push("CE EULA 미동의: 파일 읽기·쓰기가 403 으로 실패합니다(관리 화면이나 /v1/system/eula 로 동의).");
  }
  return { version: server.match(/Nexus\/([\w.-]+)/)?.[1], username: undefined, warnings, hosted: hosted.length };
}
