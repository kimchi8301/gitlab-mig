import { createHash } from "node:crypto";
import { createWriteStream, openAsBlob } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { eachEntry, type Entry } from "../context";
import { pairByKey, statusOf } from "../diff-core";
import { mapLimit } from "../gitlab";
import { progressReporter, reportRun } from "../lanes";
import type { Change, DiffItem } from "../types";
import type { ToolCtx, ToolModule } from "./context";
import { STOP_STATUS, stopOnAuthError, ToolError, type ToolHttp } from "./http";
import { configOrder, isConfigKey, planConfig, writeConfig, type ConfigInfo } from "./nexus-config";
import { NO_REGISTRY, planDocker, registries, writeDocker, type DockerInfo } from "./nexus-docker";
import { rebuildSnapshots, type Written } from "./nexus-rebuild";

/**
 * Nexus hosted 저장소의 파일(asset) 비교·동기화.
 * - 비교: 저장소 이름이 같은 hosted 저장소끼리, 경로가 같은 파일의 체크섬(SHA-1, 없으면 MD5)을 비교한다
 * - 동기화: 원본에서 내려받아 대상 저장소 경로에 PUT 한다(maven2·raw). npm·pypi는 패키지 파일만 비교하고 components API(`npm.asset`·`pypi.asset`)로 올린다
 * - maven SNAPSHOT을 올린 뒤 대상 메타데이터가 원본과 맞지 않으면 재빌드 태스크를 돌린다(nexus-rebuild.ts)
 * - docker 저장소는 레지스트리 API로 태그 단위 비교·복사한다(nexus-docker.ts)
 * - 저장소 정의·privilege·역할·로컬 사용자·realm·익명 접근은 설정 항목으로 비교·생성·갱신한다(nexus-config.ts). 토큰은 옮기지 않는다
 * - 대상에만 있는 파일·설정은 건드리지 않는다
 * - proxy 캐시 복사(`proxyCopies`, 정방향만): 원본 proxy 저장소에 받아 둔 파일을 대상 hosted 저장소에 올린다(대상이 외부망에 못 나갈 때).
 *   pypi는 proxy와 hosted의 경로 규칙이 다를 수 있어 파일 이름으로 짝짓는다. maven 메타데이터는 proxy가 원격에서 받은 것이라 옮기지 않는다
 * - maven2 의 체크섬 파일(.md5·.sha1 등)은 Nexus가 만들어 주므로 비교하지 않는다(raw 는 올린 파일이라 비교한다)
 */

type Repo = { name: string; format: string; type: string };
type Asset = { path: string; sha1?: string; md5?: string; size?: number };
/**
 * plannedDest: 비교 때 본 대상 체크섬(없으면 null). 쓰기 직전에 다시 확인한다.
 * 메타데이터는 작은 파일이라 내려받아 비교하고, 내용 파일은 HEAD(있는지)와 검색 API 체크섬(다름일 때만)으로 비교한다(큰 파일을 내려받지 않게)
 */
/** repo: 쓸 대상 저장소, path: 원본 경로. from·destPath: proxy 캐시 복사일 때 원본 저장소와(다르면) 대상 경로 */
type Payload = { repo: string; format?: string; path: string; from?: string; destPath?: string; plannedDest?: Asset | null; has?: { sha1: boolean; md5: boolean }; docker?: DockerInfo; config?: ConfigInfo };

/** 경로에 PUT 해서 올릴 수 있는 형식 */
export const PUT_FORMATS = new Set(["maven2", "raw"]);
/**
 * components API(`POST /v1/components`)로 올리는 형식. 패키지 파일만 비교·전송하고, 인덱스·메타데이터는 Nexus가 업로드로 만든다.
 * - field: multipart 필드 이름(Nexus Upload API 공식 문서). filename: 보낼 파일 이름. hint: 올린 뒤 같은 경로에 없을 때 덧붙이는 사유
 * - npm: `.tgz`만(패키지 메타데이터는 package.json 경로). 파일 이름은 .tgz 로 끝나야 받는다(05-copy.sh 와 같음)
 * - pypi: 배포 파일 확장자만(`simple/` 인덱스 등 생성물 제외). 파일 이름은 원본 그대로 보낸다(wheel 태그가 이름에 있음)
 */
const COMPONENT_UPLOAD: Record<string, { isPackage: (path: string) => boolean; field: string; filename: (path: string) => string; hint: string }> = {
  npm: { isPackage: (p) => p.endsWith(".tgz"), field: "npm.asset", filename: () => "package.tgz", hint: "tgz 안 package.json 의 이름·버전이 경로와 다를 수 있음" },
  pypi: {
    // proxy 캐시는 버전·원격 URL에 따라 packages/ 밖 경로에 둘 수 있어 확장자로 고르고 simple/ 인덱스만 뺀다
    isPackage: (p) => !p.startsWith("simple/") && /\.(whl|tar\.gz|tgz|tar\.bz2|zip|egg)$/i.test(p),
    field: "pypi.asset",
    filename: (p) => p.slice(p.lastIndexOf("/") + 1),
    hint: "패키지 메타데이터의 이름·버전이 경로와 다를 수 있음",
  },
};
/** 자동으로 올리는 형식: 경로 PUT(maven2·raw) + components API(npm·pypi) */
export const UPLOAD_FORMATS = new Set([...PUT_FORMATS, ...Object.keys(COMPONENT_UPLOAD)]);
const CHECKSUM_RE = /\.(md5|sha1|sha256|sha512)$/i;
const REPO_PARALLEL = 3;
/** 파일 전송은 전체 시간 제한 없이, 이 시간 동안 받은 바이트가 없을 때만 끊는다(큰 파일이 느린 망에서 매번 끊기지 않게) */
const IDLE_MS = 10 * 60_000;
/** 메타데이터처럼 작은 파일 읽기 */
const SMALL_FILE_TIMEOUT_MS = 10 * 60_000;
const MB = 1024 * 1024;
/** 검색으로 확인할 수 없는 "다름" 파일을 쓰기 직전에 내려받아 체크섬을 확인하는 크기 상한. 넘으면 쓰지 않고 실패한다 */
export const RECHECK_MAX_BYTES = 64 * MB;

type AssetPage = {
  items: { path: string; checksum?: { sha1?: string; md5?: string }; fileSize?: number }[];
  continuationToken: string | null;
};

async function listRepos(http: ToolHttp): Promise<Repo[]> {
  return http.json<Repo[]>("/service/rest/v1/repositories");
}

/** 목록에서 뺀 파일 수와 예시(원본 파일이 비교에 하나도 안 나올 때 사유를 보여 주려고) */
export type AssetStats = { total: number; excluded: number; sample?: string };

export async function listAssets(http: ToolHttp, repo: string, format: string, stats?: AssetStats): Promise<Asset[]> {
  const out: Asset[] = [];
  let token: string | null = null;
  do {
    const q: string = token ? `&continuationToken=${encodeURIComponent(token)}` : "";
    const page: AssetPage = await http.json<AssetPage>(`/service/rest/v1/assets?repository=${encodeURIComponent(repo)}${q}`);
    for (const a of page.items) {
      // 3.98 은 경로 앞에 / 가 붙는다
      const asset = toAsset(a);
      if (stats) stats.total++;
      if (format === "maven2" && CHECKSUM_RE.test(asset.path)) continue;
      if (COMPONENT_UPLOAD[format] && !COMPONENT_UPLOAD[format].isPackage(asset.path)) {
        if (stats) {
          stats.excluded++;
          stats.sample ??= asset.path;
        }
        continue;
      }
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
 * 경로 하나를 찾을 검색 질의(앞의 것부터 시도). raw는 이름이 경로(3.98은 앞에 /), maven2는 경로에서 groupId·artifactId·버전을 뽑는다.
 * 찾을 방법이 없는 형식·경로(메타데이터 등)는 undefined
 */
function searchQueries(format: string, path: string): string[] | undefined {
  if (format === "raw") return [`name=${encodeURIComponent(path)}`, `name=${encodeURIComponent(`/${path}`)}`];
  if (format !== "maven2") return undefined;
  const parts = path.split("/");
  if (parts.length < 4 || isMetadata(path)) return undefined;
  const q = (k: string, v: string) => `maven.${k}=${encodeURIComponent(v)}`;
  return [[q("groupId", parts.slice(0, -3).join(".")), q("artifactId", parts.at(-3)!), q("baseVersion", parts.at(-2)!)].join("&")];
}

/** 검색 질의 하나의 결과를 모든 페이지에 걸쳐 읽는다 */
async function searchAll(http: ToolHttp, repo: string, query: string): Promise<Asset[]> {
  const out: Asset[] = [];
  let token: string | null = null;
  do {
    const more: string = token ? `&continuationToken=${encodeURIComponent(token)}` : "";
    const page: AssetPage = await http.json<AssetPage>(`/service/rest/v1/search/assets?repository=${encodeURIComponent(repo)}&${query}${more}`);
    out.push(...page.items.map(toAsset));
    token = page.continuationToken;
  } while (token);
  return out;
}

const SEARCH_PARALLEL = 6;

/**
 * 여러 경로의 파일을 검색 API로 찾는다(선택 동기화가 저장소 전체 목록을 읽지 않게. 3.18은 목록이 페이지당 10건이라 큰 저장소는 수 분 걸린다).
 * 같은 질의(maven2의 같은 버전 jar·pom·sources 등)는 한 번만 보내고 결과를 경로별로 나눠 쓴다. 다음 질의는 앞 질의로 못 찾은 경로만 보낸다.
 * 경로마다: 찾을 방법이 없으면 undefined → 호출자가 목록 전체를 읽는다. 없으면 null
 */
async function findMany(http: ToolHttp, repo: string, format: string, paths: string[]): Promise<(Asset | null | undefined)[]> {
  const queries = paths.map((p) => searchQueries(format, p));
  const out = new Array<Asset | null | undefined>(paths.length).fill(undefined);
  let pending = paths.map((_, i) => i).filter((i) => queries[i]);
  for (let round = 0; pending.length; round++) {
    const asked = pending.filter((i) => queries[i]![round] !== undefined);
    if (!asked.length) break;
    const unique = [...new Set(asked.map((i) => queries[i]![round]))];
    const found = await mapLimit(unique, SEARCH_PARALLEL, (q) => searchAll(http, repo, q));
    const byQuery = new Map(unique.map((q, k) => [q, found[k]]));
    for (const i of asked) {
      const hit = byQuery.get(queries[i]![round])!.find((a) => a.path === paths[i]);
      if (hit) out[i] = hit;
    }
    pending = pending.filter((i) => !out[i]);
  }
  // 검색 색인은 늦게 반영된다(방금 쓴 파일이 안 나옴). 파일이 실제로 없을 때만 없음으로 보고, 있으면 목록 전체로 다시 비교한다
  // (없는 것으로 잘못 보면 같은 파일을 다시 올리다 재배포 금지 저장소에서 실패한다)
  await mapLimit(pending, SEARCH_PARALLEL, async (i) => {
    const head = await http.request("HEAD", assetUrl(repo, paths[i]), { allow404: true });
    out[i] = head ? undefined : null;
  });
  return out;
}

/** 경로 하나의 파일을 검색 API로 찾는다. 찾을 방법이 없거나 색인에 아직 없으면 undefined, 없으면 null */
export async function findAsset(http: ToolHttp, repo: string, format: string, path: string): Promise<Asset | null | undefined> {
  return (await findMany(http, repo, format, [path]))[0];
}

/**
 * 고른 경로들만 양쪽에서 찾는다. 어느 쪽이든 판단할 수 없는 경로가 있으면(검색 색인 지연, 찾을 수 없는 형식) undefined → 목록 전체를 읽는다.
 * 원본에 없는 경로도 목록으로 다시 확인한다
 */
async function findAssets(ctx: ToolCtx, repo: Repo, destName: string, destUsable: boolean, paths: string[]): Promise<{ origin: Asset[]; dest: Asset[] } | undefined> {
  // 찾을 방법이 없는 경로가 하나라도 있으면 검색을 보내지 않고 바로 목록 전체로 넘어간다
  if (paths.some((p) => !searchQueries(repo.format, p))) return undefined;
  const [o, d] = await Promise.all([
    findMany(ctx.origin, repo.name, repo.format, paths),
    destUsable ? findMany(ctx.dest, destName, repo.format, paths) : Promise.resolve(paths.map(() => null)),
  ]);
  if (o.some((a) => !a) || d.some((a) => a === undefined)) return undefined;
  return { origin: o as Asset[], dest: d.filter((a): a is Asset => !!a) };
}

/** 두 파일의 체크섬 비교. 같은 종류가 양쪽에 없으면 비교할 수 없다(null) */
export function checksumDiff(a: Asset, b: Asset): { field: string; from: string; to: string } | null | "unknown" {
  const field = a.sha1 && b.sha1 ? "sha1" : a.md5 && b.md5 ? "md5" : null;
  if (!field) return "unknown";
  return a[field] === b[field] ? null : { field, from: a[field]!.slice(0, 12), to: b[field]!.slice(0, 12) };
}

const keyOf = (repo: string, path: string) => `asset:${repo}/${path}`;
/** asset:·docker: 키의 저장소 이름(저장소 이름에는 / 와 : 가 없다) */
const repoOfKey = (key: string) => key.slice(key.indexOf(":") + 1, key.indexOf("/"));
const isRepoItemKey = (key: string) => key.startsWith("asset:") || key.startsWith("docker:");

/** 저장소 경로 URL. URL 정규화로 다른 API 경로에 닿지 않게 . .. 조각은 받지 않는다 */
export function assetUrl(repo: string, path: string) {
  const parts = path.split("/");
  if (parts.some((p) => p === "." || p === "..")) throw new Error(`쓸 수 없는 경로: ${path}`);
  return `/repository/${encodeURIComponent(repo)}/${parts.map(encodeURIComponent).join("/")}`;
}

/** 메타데이터는 내용 파일을 다 올린 뒤에 올린다 */
export const isMetadata = (path: string) => /(^|\/)maven-metadata\.xml$/.test(path);
const dirOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
/** 저장소+디렉터리 범위 키. 저장소 이름에는 / 가 없으므로 "저장소/" 접두어로 그 저장소 하위 전체를 찾을 수 있다 */
const scopeOf = (repo: string, dir: string) => (dir ? `${repo}/${dir}` : repo);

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
  // 설정 항목은 파일 목록과 함께 읽는다. 선택 비교에서는 고른 설정 종류만 읽는다
  const wantConfig = !only || [...only].some(isConfigKey);
  const [files, config] = await Promise.all([planFiles(ctx, only), wantConfig ? planConfig(ctx, only) : Promise.resolve([])]);
  return [...config, ...files];
}

async function planFiles(ctx: ToolCtx, only?: ReadonlySet<string>): Promise<Entry<Payload>[]> {
  const wanted = new Set(ctx.pair.repositories);
  const onlyRepos = only ? new Set([...only].filter(isRepoItemKey).map(repoOfKey)) : null;
  const [originRepos, destRepos] = await Promise.all([listRepos(ctx.origin), listRepos(ctx.dest)]);
  const originByName = new Map(originRepos.map((r) => [r.name, r]));
  const destByName = new Map(destRepos.map((r) => [r.name, r]));
  const notes: Entry<Payload>[] = [];
  // 설정에 적은 저장소가 원본에 없거나 hosted 가 아니면 그 저장소만 안내하고 나머지는 비교한다(역방향 비교가 막히지 않게)
  for (const name of wanted) {
    const o = originByName.get(name);
    if (!o) notes.push(repoItem(name, destByName.has(name) ? "extra" : "missing", `원본(${ctx.origin.side})에 저장소 없음`));
    else if (o.type !== "hosted" && !ctx.pair.proxyCopies?.some((c) => c.from === name)) {
      notes.push(repoItem(name, "missing", `hosted 저장소가 아님(${o.type}): 파일은 비교·동기화하지 않음(proxy 캐시는 연결 설정의 proxy 캐시 복사로 대상 hosted에 올림)`));
    }
  }
  // 비교 작업: hosted 저장소는 같은 이름끼리, proxy 캐시 복사는 원본 proxy → 대상 hosted
  type Job = { repo: Repo; dest: string; copy: boolean };
  const jobs: Job[] = originRepos
    .filter((r) => r.type === "hosted" && (!wanted.size || wanted.has(r.name)) && (!onlyRepos || onlyRepos.has(r.name)))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((repo) => ({ repo, dest: repo.name, copy: false }));
  for (const c of ctx.pair.proxyCopies ?? []) {
    if (onlyRepos && !onlyRepos.has(c.from)) continue;
    const o = originByName.get(c.from);
    if (ctx.direction !== "forward") notes.push(repoItem(c.from, "same", `proxy 캐시 복사(→ ${c.to})는 정방향에서만 함`));
    else if (!o) notes.push(repoItem(c.from, "missing", `proxy 캐시 복사: 원본(${ctx.origin.side})에 저장소 없음`));
    else if (o.type !== "proxy") notes.push(repoItem(c.from, "missing", `proxy 캐시 복사: proxy 저장소가 아님(${o.type})`));
    else if (o.format === "docker") notes.push(repoItem(c.from, "missing", "proxy 캐시 복사: docker는 지원하지 않음(docker hosted 저장소로 옮김)"));
    else jobs.push({ repo: o, dest: c.to, copy: true });
  }

  const perRepo = await mapLimit(jobs, REPO_PARALLEL, async ({ repo, dest: destName, copy }) => {
    const destRepo = destByName.get(destName);
    const destUsable = destRepo?.type === "hosted" && destRepo.format === repo.format;
    const onlyPaths = only ? [...only].filter((k) => k.startsWith("asset:") && repoOfKey(k) === repo.name).map((k) => k.slice(`asset:${repo.name}/`.length)) : null;
    // 고른 메타데이터의 디렉터리(와 하위 버전 디렉터리) 항목은 고르지 않았어도 남긴다. 실행기의 hold가 대상에 없는 내용 파일을 보고 메타데이터를 미룬다
    const metaDirs = (onlyPaths ?? []).filter(isMetadata).map(dirOf);
    const keep = (path: string) => only?.has(keyOf(repo.name, path)) || metaDirs.some((d) => !d || path.startsWith(`${d}/`));
    let blocked: string | undefined;
    if (!destRepo) blocked = copy ? `대상에 hosted 저장소 ${destName} 없음: 먼저 만드세요` : "대상에 같은 이름의 저장소 없음: 저장소 정의(설정·저장소) 항목을 먼저 동기화하세요";
    else if (!destUsable) blocked = `대상 저장소${copy ? ` ${destName}` : ""} 유형이 다름: ${destRepo.format}/${destRepo.type}`;
    else if (!UPLOAD_FORMATS.has(repo.format) && repo.format !== "docker") blocked = `${repo.format} 형식은 자동 업로드를 지원하지 않음(수동 이관)`;
    if (repo.format === "docker") {
      // docker는 파일 목록 대신 레지스트리 API(docker 커넥터 주소)로 태그를 비교한다
      if (!registries(ctx, repo.name)) return [repoItem(repo.name, "missing", NO_REGISTRY)];
      try {
        return await planDocker(ctx, repo.name, destUsable, blocked, only);
      } catch (e) {
        if (e instanceof ToolError && e.status === STOP_STATUS) throw e;
        return [repoItem(repo.name, "missing", `이미지 목록을 읽지 못해 비교하지 않음: ${(e as Error).message}`)];
      }
    }
    let origin: Asset[];
    let dest: Asset[];
    const originStats: AssetStats = { total: 0, excluded: 0 };
    try {
      // pypi 복사는 키가 파일 이름이라 검색으로 찾지 않고 목록을 읽는다
      const found = onlyPaths && !(copy && repo.format === "pypi") ? await findAssets(ctx, repo, destName, destUsable, onlyPaths) : undefined;
      [origin, dest] = found
        ? [found.origin, found.dest]
        : await Promise.all([
            listAssets(ctx.origin, repo.name, repo.format, originStats),
            destUsable ? listAssets(ctx.dest, destName, repo.format) : Promise.resolve([]),
          ]);
      if (copy) origin = origin.filter((a) => !isMetadata(a.path));
    } catch (e) {
      // 저장소 하나의 목록을 못 읽었다고 비교 전체를 멈추지 않는다. 동기화 스위치를 꺼 끊긴 것은 그대로 올린다
      if (e instanceof ToolError && e.status === STOP_STATUS) throw e;
      return [repoItem(repo.name, "missing", `파일 목록을 읽지 못해 비교하지 않음: ${(e as Error).message}`)];
    }
    // 원본에서 비교할 파일이 하나도 없으면 표에 아무것도 안 나와 "동기화가 안 된 것"과 구분되지 않으므로 이유를 한 줄 남긴다
    const emptyNote: Entry<Payload>[] = [];
    if (!only && !origin.length) {
      const why = !originStats.total
        ? copy
          ? "원본 proxy 캐시에 파일 없음"
          : "원본 저장소에 파일 없음(group은 묶어 보여 주기만 함. proxy 캐시는 연결 설정의 proxy 캐시 복사로 옮김)"
        : `원본 파일 ${originStats.total}건이 모두 패키지 파일 경로가 아니라 제외됨(예: ${originStats.sample})`;
      // 할 일이 없는 안내라 "같음"으로 둔다(대상에 없음 건수를 부풀리지 않게). "동일 항목 표시"를 켜면 보인다
      emptyNote.push(repoItem(repo.name, "same", why));
    }
    // pypi 복사는 파일 이름(배포 파일 이름은 PyPI 전체에서 하나뿐)으로, 나머지는 경로로 짝짓는다
    const pairKey = copy && repo.format === "pypi" ? (a: Asset) => a.path.slice(a.path.lastIndexOf("/") + 1) : (a: Asset) => a.path;
    return [...emptyNote, ...pairByKey(origin, dest, pairKey)
      // 복사는 대상 hosted 의 다른 파일(원본 hosted 에서 온 것 등)을 보이지 않는다
      .filter((p) => (!copy || p.origin) && (!only || keep(p.key)))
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
            scope: copy ? `${repo.name} → ${destName}` : repo.name,
            // 화면에서 Nexus 저장소 탐색 화면으로 연다
            scopeRel: `#browse/browse:${repo.name}`,
            title: p.origin?.path ?? p.key,
            size: p.origin?.size ?? p.dest?.size,
            type: extOf(p.key),
            status: statusOf(p, changes),
            changes,
            syncable: !!p.origin && !blocked && comparable,
            note,
          },
          payload: {
            repo: destName,
            format: repo.format,
            path: p.origin?.path ?? p.key,
            ...(copy ? { from: repo.name, ...(p.dest && p.dest.path !== p.origin?.path ? { destPath: p.dest.path } : {}) } : {}),
            plannedDest: p.dest ?? null,
            has: { sha1: !!p.origin?.sha1, md5: !!p.origin?.md5 },
          },
          snap: p.origin && comparable ? { origin: sum(p.origin), dest: p.dest ? sum(p.dest) : undefined } : undefined,
        };
      })];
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

/** 대상 파일을 내려받아 체크섬을 낸다(없으면 null). maxBytes를 넘으면 받기를 멈추고 실패한다 */
async function checksumOf(ctx: ToolCtx, url: string, maxBytes = Infinity): Promise<Asset | null> {
  const res = await ctx.dest.request("GET", url, { allow404: true, timeoutMs: SMALL_FILE_TIMEOUT_MS });
  if (!res) return null;
  const tooBig = () => new Error(`대상 파일이 ${maxBytes / MB}MB를 넘어 쓰기 전 확인을 할 수 없어 쓰지 않음(수동 확인)`);
  if (Number(res.headers.get("content-length")) > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw tooBig();
  }
  const sha1 = createHash("sha1");
  const md5 = createHash("md5");
  let size = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      size += r.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooBig();
      }
      sha1.update(r.value);
      md5.update(r.value);
    }
  }
  return { path: url, sha1: sha1.digest("hex"), md5: md5.digest("hex") };
}

/** 쓰기 순서: 설정(nexus-config.ts 순서) → 내용 파일·docker → maven 메타데이터 */
const writeOrder = (p: Payload) => (p.config ? configOrder(p.config) : isMetadata(p.path) ? 1001 : 1000);

/** 받은 바이트가 IDLE_MS 동안 없을 때만 끊는 감시. 보낸 크기는 상단 상태 줄에 보여 준다 */
function transferWatch() {
  const idle = new AbortController();
  let last = Date.now();
  let sent = 0;
  const show = progressReporter();
  const watch = setInterval(() => {
    if (Date.now() - last > IDLE_MS) idle.abort(new Error(`${IDLE_MS / 60_000}분 동안 전송이 없어 중단함`));
    else if (Date.now() - last >= 60_000) show(`${(sent / MB).toFixed(1)} MB 전송 · ${Math.floor((Date.now() - last) / 60_000)}분째 진행 없음`);
  }, 5000);
  return {
    signal: idle.signal,
    touch: () => (last = Date.now()),
    progress: (n: number, total: number) => {
      last = Date.now();
      sent += n;
      show(`${(sent / MB).toFixed(1)}${total ? ` / ${(total / MB).toFixed(1)}` : ""} MB 전송`);
    },
    stop: () => {
      clearInterval(watch);
      show(undefined);
    },
  };
}

/** components API 업로드의 전체 시간 제한: 10분 + 초당 100KB 기준 전송 시간(업로드 중에는 보낸 바이트를 셀 수 없어 무전송 감시 대신 쓴다) */
const uploadTimeoutMs = (size: number) => SMALL_FILE_TIMEOUT_MS + Math.ceil(size / (100 * 1024)) * 1000;

/**
 * 패키지 파일(npm·pypi)을 원본에서 받아 대상 components API로 올리고, 대상 같은 경로의 체크섬이 원본과 같은지 확인한다.
 * 큰 파일이 메모리에 올라가지 않게 임시 파일로 받은 뒤 파일 기반 Blob(크기를 알아 Content-Length를 붙여 스트림으로 보냄)으로 올리고 지운다
 */
async function uploadComponent(ctx: ToolCtx, format: string, repo: string, path: string, url: string, destUrl: string, copy: boolean): Promise<{ sha1: string; md5: string; unchecked?: boolean }> {
  const spec = COMPONENT_UPLOAD[format];
  const dir = await mkdtemp(join(tmpdir(), "dx-nexus-"));
  const w = transferWatch();
  let sums: { sha1: string; md5: string };
  try {
    const src = (await ctx.origin.request("GET", url, { timeoutMs: 0, signal: w.signal }))!;
    w.touch();
    const total = Number(src.headers.get("content-length")) || 0;
    const h = hashing(src.body, (n) => w.progress(n, total));
    const file = join(dir, "asset");
    await pipeline(Readable.fromWeb(h.stream as WebReadableStream<Uint8Array>), createWriteStream(file));
    sums = h.digest();
    const blob = await openAsBlob(file);
    const form = new FormData();
    // 경로는 Nexus가 파일 안 메타데이터(npm package.json, pypi PKG-INFO·METADATA)로 정한다
    form.append(spec.field, blob, spec.filename(path));
    await ctx.dest.request("POST", `/service/rest/v1/components?repository=${encodeURIComponent(repo)}`, { body: form, timeoutMs: uploadTimeoutMs(blob.size) });
  } finally {
    w.stop();
    await rm(dir, { recursive: true, force: true });
  }
  const now = await checksumOf(ctx, destUrl);
  // proxy 캐시 복사는 hosted 경로 규칙이 proxy와 다를 수 있다. 다음 비교가 파일 이름으로 다시 확인한다
  if (!now && copy) return { ...sums, unchecked: true };
  if (!now) throw new Error(`업로드 후 대상 같은 경로에 파일이 없음(${spec.hint})`);
  if (now.sha1 !== sums.sha1) throw new Error(`업로드 후 대상 체크섬(${now.sha1!.slice(0, 12)})이 원본(${sums.sha1.slice(0, 12)})과 다름`);
  return sums;
}

async function apply(ctx: ToolCtx, entries: Entry<Payload>[]) {
  const sorted = [...entries].sort((a, b) => writeOrder(a.payload) - writeOrder(b.payload));
  // 대상에 없던 내용 파일을 올리지 못한 디렉터리(과 그 상위)의 메타데이터는 올리지 않는다. 없는 버전을 가리키게 되기 때문이다.
  // 이미 있던 파일의 덮어쓰기 실패(재배포 금지 등)는 그 버전이 대상에 있으므로 메타데이터를 막지 않는다
  // 키는 저장소를 포함한 범위(scopeOf). 다른 저장소의 같은 경로 메타데이터는 막지 않는다
  const failedDirs: string[] = [];
  const write = async (entry: Entry<Payload>) => {
    const { item, payload: p } = entry;
    if (p.config) return writeConfig(ctx, entry as Entry<Payload & { config: ConfigInfo }>);
    if (p.docker) return writeDocker(ctx, entry as Entry<Payload & { format: string; docker: DockerInfo }>);
    // 화면 상단과 표에 지금 쓰는 파일을 보여 준다
    reportRun(0, `${p.repo} · ${p.path}`, item.key);
    // url: 대상 경로(메타데이터·쓰기 전 확인·PUT), srcUrl: 원본 경로(proxy 캐시 복사면 원본 proxy 저장소)
    const url = assetUrl(p.repo, p.destPath ?? p.path);
    const srcUrl = assetUrl(p.from ?? p.repo, p.path);
    if (isMetadata(p.path)) {
      // 저장소 루트 메타데이터(dir "")는 범위가 저장소 이름이라 그 저장소의 모든 하위 실패에 막힌다
      const dir = scopeOf(p.repo, dirOf(p.path));
      if (failedDirs.some((d) => d === dir || d.startsWith(`${dir}/`))) {
        throw new Error("같은 디렉터리의 내용 파일이 실패해 메타데이터를 올리지 않음");
      }
      // 메타데이터는 대상 CI가 배포하며 바꿀 수 있다. 비교 이후 대상이 바뀌었으면 덮어써 대상 버전을 지우지 않게 쓰지 않는다(작은 파일이라 비용이 적다)
      const now = await checksumOf(ctx, url);
      const planned = p.plannedDest;
      const changed = planned ? !now || checksumDiff(planned, now) !== null : now !== null;
      if (changed) throw new Error("비교 이후 대상 메타데이터가 바뀌어 쓰지 않음(다시 비교 후 실행)");
    } else {
      // 비교와 쓰기 사이(차례 대기·앞 파일 전송 시간)에 대상에서 생기거나 바뀐 파일은 덮어쓰지 않는다. 다음 비교에서 다시 판단한다
      const exists = await ctx.dest.request("HEAD", url, { allow404: true });
      if (item.status === "missing" && exists) throw new Error("비교 이후 대상에 생겨 쓰지 않음(다시 비교 후 실행)");
      if (item.status === "different") {
        if (!exists) throw new Error("비교 이후 대상에서 사라져 쓰지 않음(다시 비교 후 실행)");
        // 검색으로 판단할 수 없으면(찾을 수 없는 경로·색인 지연) 내려받아 체크섬을 본다(상한을 넘으면 쓰지 않음)
        const found = await findAsset(ctx.dest, p.repo, p.format ?? "", p.destPath ?? p.path);
        const now = found === undefined ? await checksumOf(ctx, url, RECHECK_MAX_BYTES) : found;
        if (!now || !p.plannedDest || checksumDiff(p.plannedDest, now) !== null) {
          throw new Error("비교 이후 대상 파일이 바뀌어 쓰지 않음(다시 비교 후 실행)");
        }
      }
    }
    let sums: { sha1: string; md5: string };
    if (p.format && COMPONENT_UPLOAD[p.format]) {
      try {
        const up = await uploadComponent(ctx, p.format, p.repo, p.path, srcUrl, url, !!p.from);
        sums = up;
        if (up.unchecked) {
          entry.after = undefined;
          return "업로드(대상 경로가 원본 proxy와 달라 다음 비교에서 확인)";
        }
      } catch (e) {
        if (e instanceof ToolError && e.status === 400 && item.status === "different") {
          e.message += " (저장소 쓰기 정책이 덮어쓰기를 막았을 수 있음: Deployment policy를 Allow redeploy로 바꾸거나 수동 처리)";
        }
        throw e;
      }
      const snap = { sha1: p.has?.sha1 ? sums.sha1 : "", md5: p.has?.md5 ? sums.md5 : "" };
      entry.after = { origin: snap, dest: snap };
      return item.status === "missing" ? "업로드" : "덮어씀";
    }
    const w = transferWatch();
    try {
      const src = (await ctx.origin.request("GET", srcUrl, { timeoutMs: 0, signal: w.signal }))!;
      w.touch();
      const total = Number(src.headers.get("content-length")) || 0;
      const h = hashing(src.body, (n) => w.progress(n, total));
      try {
        // 원본 Content-Type 을 그대로 보내면 form 형식일 때 서버가 본문을 폼으로 읽어 버린다
        await ctx.dest.request("PUT", url, {
          body: h.stream,
          headers: { "Content-Type": "application/octet-stream" },
          timeoutMs: 0,
          signal: w.signal,
        });
      } catch (e) {
        await src.body?.cancel().catch(() => undefined);
        if (e instanceof ToolError && (e.status === 400 || e.status === 409) && item.status === "different") {
          e.message += " (저장소 쓰기 정책이 덮어쓰기를 막았을 수 있음: Deployment policy를 Allow redeploy로 바꾸거나 수동 처리)";
        }
        throw e;
      }
      sums = h.digest();
    } finally {
      w.stop();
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
  };
  const written: Written[] = [];
  const results = await eachEntry(
    sorted,
    stopOnAuthError(
      async (entry) => {
        try {
          const action = await write(entry);
          if (entry.payload.format === "maven2" && !entry.payload.docker) written.push({ repo: entry.payload.repo, path: entry.payload.path });
          return action;
        } catch (e) {
          // 대상에 없던 내용 파일이 어떤 이유로든(쓰기 직전 확인 포함) 올라가지 못하면 그 디렉터리의 메타데이터를 막는다
          if (!entry.payload.docker && !entry.payload.config && !isMetadata(entry.payload.path) && entry.item.status === "missing") failedDirs.push(scopeOf(entry.payload.repo, dirOf(entry.payload.path)));
          throw e;
        }
      },
      // 403은 같은 저장소(설정은 같은 설정 종류)의 남은 항목만 막는다
      (e) => e.payload.repo,
    ),
    () => ctx.run && ctx.run.progress++,
  );
  // SNAPSHOT 을 올렸는데 메타데이터를 맞추지 못한 버전은 대상에서 재빌드 태스크를 돌린다(결과는 버전마다 한 줄 덧붙임)
  return [...results, ...(await rebuildSnapshots(ctx, written))];
}

/**
 * 이번에 쓰지 않는 내용 파일(건수 상한·선택 밖)이 대상에 없는 디렉터리(과 그 상위)의 메타데이터는 다음 실행으로 미룬다.
 * 먼저 올리면 대상에 없는 버전을 가리키게 된다. 이미 대상에 있는 파일(다름)은 그 버전이 있으므로 막지 않는다.
 * 앞으로도 자동으로 쓰지 않을 파일(충돌·쓸 수 없음)은 세지 않는다. 세면 그 디렉터리의 메타데이터가 영영 미뤄진다
 */
function hold(chosen: Entry<Payload>[], planned: Entry<Payload>[]): Entry<Payload>[] {
  const picked = new Set(chosen);
  const pending = new Set<string>();
  for (const e of planned) {
    if (picked.has(e) || e.payload.docker || e.item.status !== "missing" || !e.item.syncable || e.item.conflict || !e.payload.path || isMetadata(e.payload.path)) continue;
    // 디렉터리와 그 상위를 모두 넣어, 메타데이터 디렉터리 아래 어디든 남은 파일이 있는지 한 번에 찾는다
    for (let d = dirOf(e.payload.path); ; d = dirOf(d)) {
      const k = scopeOf(e.payload.repo, d);
      if (pending.has(k)) break;
      pending.add(k);
      if (!d) break;
    }
  }
  return chosen.filter((e) => !isMetadata(e.payload.path) || !pending.has(scopeOf(e.payload.repo, dirOf(e.payload.path))));
}

export const nexus: ToolModule<Payload> = { plan, apply, hold };

/** 설정 화면의 연결 테스트 */
export async function testNexus(http: ToolHttp) {
  const res = (await http.request("GET", "/service/rest/v1/repositories", { headers: { Accept: "application/json" } }))!;
  const repos = (await res.json()) as Repo[];
  const server = res.headers.get("server") ?? "";
  const hosted = repos.filter((r) => r.type === "hosted");
  const warnings: string[] = [];
  const unsupported = hosted.filter((r) => !UPLOAD_FORMATS.has(r.format) && r.format !== "docker").map((r) => `${r.name}(${r.format})`);
  if (unsupported.length) warnings.push(`자동 업로드 미지원 형식 저장소: ${unsupported.join(", ")}`);
  // 3.77+ CE 는 EULA 동의 전에는 /repository 읽기·쓰기가 403 이다. 동의 API 가 없는 버전은 404
  const eula = await http.request("GET", "/service/rest/v1/system/eula", { allow404: true, headers: { Accept: "application/json" } }).catch(() => null);
  if (eula && ((await eula.json().catch(() => ({}))) as { accepted?: boolean }).accepted === false) {
    warnings.push("CE EULA 미동의: 파일 읽기·쓰기가 403 으로 실패합니다(관리 화면이나 /v1/system/eula 로 동의).");
  }
  return { version: server.match(/Nexus\/([\w.-]+)/)?.[1], username: undefined, warnings, hosted: hosted.length };
}
