import type { Entry } from "../context";
import { reportRun } from "../lanes";
import type { Change, DiffItem, Status } from "../types";
import type { ToolCtx } from "./context";
import { STOP_STATUS, ToolError, type ToolHttp } from "./http";

/**
 * Nexus 설정 항목(저장소 정의·privilege·역할·로컬 사용자·realm·익명 접근)의 비교·동기화. docs/migration-scripts/nexus/server/04-config.sh 를 옮긴 것.
 * - 읽기: 공개 REST를 먼저 쓰고, 없으면(3.18.1, 404) UI 조회 RPC(ExtDirect `coreui_*` read)로 읽는다. ExtDirect는 read 메서드만 보낸다
 * - 쓰기: 대상 REST(`/v1/repositories/{형식}/{유형}`, `/v1/security/*`). 역방향(온프레미스에 쓰기)은 하지 않는다(3.18.1에는 설정 쓰기 REST가 없음)
 * - 대상에만 있는 저장소·privilege·역할·사용자·realm은 건드리지 않는다. 기존 사용자의 비밀번호는 바꾸지 않는다
 * - 항목 키: `config:repo/<이름>`, `config:privilege/<이름>`, `config:role/<id>`, `config:user/<id>`, `config:realms`, `config:anonymous`
 */

export type ConfigKind = "repo" | "privilege" | "role" | "user" | "realms" | "anonymous";
type Fields = Record<string, string>;
export type ConfigInfo = {
  kind: ConfigKind;
  id: string;
  /** 비교 때 본 원본·대상 값(정규화한 필드). 대상에 없으면 null. 쓰기 직전에 대상 값을 다시 읽어 비교한다 */
  origin: Fields;
  plannedDest: Fields | null;
  /** 저장소: 형식·유형, privilege: 유형 */
  format?: string;
  type?: string;
};
type ConfigPayload = { repo: string; path: string; config: ConfigInfo };

export const isConfigKey = (key: string) => key.startsWith("config:") || key.startsWith("config-error:");
const keyOf = (kind: ConfigKind, id?: string) => (id === undefined ? `config:${kind}` : `config:${kind}/${id}`);

const LABEL: Record<ConfigKind, string> = {
  repo: "설정·저장소",
  privilege: "설정·privilege",
  role: "설정·역할",
  user: "설정·사용자",
  realms: "설정·realm",
  anonymous: "설정·익명 접근",
};
const LINK: Record<ConfigKind, string> = {
  repo: "#admin/repository/repositories",
  privilege: "#admin/security/privileges",
  role: "#admin/security/roles",
  user: "#admin/security/users",
  realms: "#admin/security/realms",
  anonymous: "#admin/security/anonymous",
};
/** 쓰기 순서: realm·익명 → 저장소(hosted → proxy → group) → privilege → 역할 → 사용자. 파일(asset·docker)보다 먼저 쓴다 */
const ORDER: Record<ConfigKind, number> = { realms: 0, anonymous: 1, repo: 2, privilege: 3, role: 4, user: 5 };
const REPO_TYPE_ORDER: Record<string, number> = { hosted: 0, proxy: 1, group: 2 };
export function configOrder(c: ConfigInfo): number {
  return ORDER[c.kind] * 10 + (c.kind === "repo" ? (REPO_TYPE_ORDER[c.type ?? ""] ?? 3) : 0);
}

/** 기본 제공·특수 사용자는 옮기지 않는다(04-config.sh 와 같음) */
const SKIP_USERS = new Set(["admin", "anonymous"]);
/** 자동으로 만들 수 있는 저장소 형식(04-config.sh 가 다루는 형식). 나머지는 형식별 필수 설정이 달라 수동 */
const REPO_CREATE_FORMATS = new Set(["maven2", "npm", "raw", "docker", "nuget", "pypi"]);
const PRIVILEGE_TYPES = new Set(["application", "wildcard", "repository-view", "repository-admin", "repository-content-selector", "script"]);

const JSON_HEADERS = { Accept: "application/json", "Content-Type": "application/json" };
const apiFormat = (format: string) => (format === "maven2" ? "maven" : format);
const enc = encodeURIComponent;

// ---- 읽기 ----

/** 경로를 차례로 GET 해서 처음으로 있는(404가 아닌) 응답의 JSON. 모두 없으면 undefined */
async function getFirst<T>(http: ToolHttp, paths: string[]): Promise<T | undefined> {
  for (const p of paths) {
    const res = await http.request("GET", p, { allow404: true, headers: { Accept: "application/json" } });
    if (res) return (await res.json()) as T;
  }
  return undefined;
}

/**
 * 3.18.1 UI 조회 RPC. read 메서드만 보낸다(원본에 쓰기를 만들지 않음, 00-preflight.sh 와 같은 요청).
 * 성공이 아니면 오류. 응답 문구는 200자로 줄인다
 */
export async function extRead<T>(http: ToolHttp, action: string, data: unknown = null): Promise<T> {
  const res = await http.request("POST", "/service/extdirect", {
    body: JSON.stringify({ action, method: "read", data, type: "rpc", tid: 1 }),
    headers: { ...JSON_HEADERS, "X-Nexus-UI": "true" },
  });
  const body = (await res?.json().catch(() => null)) as { result?: { success?: boolean; data?: T; message?: string }; message?: string } | null;
  if (!body?.result?.success) {
    const why = String(body?.result?.message ?? body?.message ?? "응답 형식이 다름").slice(0, 200);
    throw new ToolError(http.side, 502, `${http.side} ExtDirect ${action}.read 실패: ${why}`);
  }
  return body.result.data as T;
}

type AnyObj = Record<string, unknown>;
const obj = (v: unknown): AnyObj => (v && typeof v === "object" ? (v as AnyObj) : {});
const str = (v: unknown, dv: unknown) => String(v ?? dv);
const upper = (v: unknown, dv: string) => String(v ?? dv).toUpperCase();
const sortedList = (v: unknown) => (Array.isArray(v) ? [...v].map(String).sort().join(",") : "");

/** 저장소 정의의 비교 필드. REST 응답(3.98)과 ExtDirect attributes(3.18.1)를 같은 모양으로 맞춘다(00-preflight.sh 초안 생성 규칙과 같은 기본값) */
function repoFields(format: string, type: string, rest: AnyObj): Fields {
  const f: Fields = {};
  const storage = obj(rest.storage);
  f.online = str(rest.online, true);
  f["storage.blobStoreName"] = str(storage.blobStoreName, "default");
  f["storage.strictContentTypeValidation"] = str(storage.strictContentTypeValidation, true);
  if (type === "hosted") f["storage.writePolicy"] = upper(storage.writePolicy, "ALLOW");
  if (format === "maven2" && type !== "group") {
    const m = obj(rest.maven);
    f["maven.versionPolicy"] = upper(m.versionPolicy, "RELEASE");
    f["maven.layoutPolicy"] = upper(m.layoutPolicy, "STRICT");
  }
  if (type === "proxy") {
    const p = obj(rest.proxy);
    const n = obj(rest.negativeCache);
    const h = obj(rest.httpClient);
    f["proxy.remoteUrl"] = str(p.remoteUrl, "");
    f["proxy.contentMaxAge"] = str(p.contentMaxAge, 1440);
    f["proxy.metadataMaxAge"] = str(p.metadataMaxAge, 1440);
    f["negativeCache.enabled"] = str(n.enabled, true);
    f["negativeCache.timeToLive"] = str(n.timeToLive, 1440);
    f["httpClient.blocked"] = str(h.blocked, false);
    f["httpClient.autoBlock"] = str(h.autoBlock, true);
  }
  // 그룹 멤버는 순서가 검색 순서라 정렬하지 않는다
  if (type === "group") f["group.memberNames"] = (Array.isArray(obj(rest.group).memberNames) ? (obj(rest.group).memberNames as unknown[]) : []).join(",");
  if (format === "docker") {
    const d = obj(rest.docker);
    f["docker.v1Enabled"] = str(d.v1Enabled, false);
    f["docker.forceBasicAuth"] = str(d.forceBasicAuth, true);
    f["docker.httpPort"] = str(d.httpPort, "");
    f["docker.httpsPort"] = str(d.httpsPort, "");
    if (type === "proxy") {
      const dp = obj(rest.dockerProxy);
      f["dockerProxy.indexType"] = upper(dp.indexType, "REGISTRY");
      f["dockerProxy.indexUrl"] = str(dp.indexUrl, "");
    }
  }
  return f;
}

/** ExtDirect RepositoryXO.attributes → REST 응답 모양 */
function fromExtRepo(x: AnyObj): AnyObj {
  const a = obj(x.attributes);
  const conn = obj(obj(a.httpclient).connection);
  return {
    online: x.online,
    storage: a.storage,
    maven: a.maven,
    proxy: a.proxy,
    negativeCache: a.negativeCache,
    httpClient: { blocked: conn.blocked, autoBlock: conn.autoBlock, authentication: obj(a.httpclient).authentication },
    group: a.group,
    docker: a.docker,
    dockerProxy: a.dockerProxy,
  };
}

type RepoDef = { name: string; format: string; type: string; fields: Fields; raw: AnyObj; remoteAuth: boolean };

/** 저장소 정의 전체. 3.98: `/v1/repositorySettings`(한 번에 상세), 3.18.1: ExtDirect `coreui_Repository` read */
async function readRepos(http: ToolHttp): Promise<RepoDef[]> {
  const rest = await getFirst<AnyObj[]>(http, ["/service/rest/v1/repositorySettings"]);
  const list: AnyObj[] = rest ?? (await extRead<AnyObj[]>(http, "coreui_Repository")).map((x) => ({ name: x.name, format: x.format, type: x.type, ...fromExtRepo(x) }));
  return list.map((r) => {
    const format = String(r.format);
    const type = String(r.type);
    return { name: String(r.name), format, type, fields: repoFields(format, type, r), raw: r, remoteAuth: !!obj(r.httpClient).authentication };
  });
}

async function readOneRepo(http: ToolHttp, format: string, type: string, name: string): Promise<RepoDef | null> {
  const res = await http.request("GET", `/service/rest/v1/repositories/${enc(apiFormat(format))}/${enc(type)}/${enc(name)}`, { allow404: true, headers: { Accept: "application/json" } });
  if (!res) return null;
  const r = (await res.json()) as AnyObj;
  return { name, format, type, fields: repoFields(format, type, r), raw: r, remoteAuth: false };
}

const PRIV_FIELDS = ["domain", "pattern", "format", "repository", "contentSelector", "scriptName"] as const;
const actionsOf = (v: unknown) =>
  (Array.isArray(v) ? v : String(v ?? "").split(","))
    .map((a) => String(a).trim().toUpperCase())
    .filter(Boolean)
    .map((a) => (a === "*" ? "ALL" : a))
    .sort()
    .join(",");

type Priv = { name: string; type: string; readOnly: boolean; fields: Fields };
function privFields(type: string, p: AnyObj): Fields {
  const f: Fields = { type, description: str(p.description, "") };
  for (const k of PRIV_FIELDS) if (p[k] !== undefined && p[k] !== null && p[k] !== "") f[k] = String(p[k]);
  if (p.actions !== undefined) f.actions = actionsOf(p.actions);
  return f;
}

/** privilege 전체. 3.18.1(REST 없음)은 ExtDirect `coreui_Privilege` read. properties 의 script 이름 키는 name */
async function readPrivileges(http: ToolHttp): Promise<Priv[]> {
  const rest = await getFirst<AnyObj[]>(http, ["/service/rest/v1/security/privileges", "/service/rest/beta/security/privileges"]);
  if (rest) return rest.map((p) => ({ name: String(p.name), type: String(p.type), readOnly: p.readOnly === true, fields: privFields(String(p.type), p) }));
  const ext = await extRead<AnyObj[]>(http, "coreui_Privilege", [{ page: 1, start: 0, limit: 100000 }]);
  return ext.map((x) => {
    const props = obj(x.properties);
    const type = String(x.type);
    const p: AnyObj = { ...props, description: x.description };
    if (type === "script") p.scriptName = props.name;
    delete p.name;
    return { name: String(x.name), type, readOnly: x.readOnly === true, fields: privFields(type, p) };
  });
}

type Role = { id: string; readOnly: boolean; source: string; fields: Fields; raw: AnyObj };
async function readRoles(http: ToolHttp): Promise<Role[]> {
  const rest = await getFirst<AnyObj[]>(http, ["/service/rest/v1/security/roles?source=default", "/service/rest/beta/security/roles?source=default"]);
  const list = rest ?? (await extRead<AnyObj[]>(http, "coreui_Role"));
  return list.map((r) => ({
    id: String(r.id),
    readOnly: r.readOnly === true,
    source: str(r.source, "default"),
    fields: { name: str(r.name, r.id), description: str(r.description, ""), privileges: sortedList(r.privileges), roles: sortedList(r.roles) },
    raw: r,
  }));
}

type User = { id: string; source: string; fields: Fields; raw: AnyObj };
/** 로컬 사용자(source=default). 3.18.1은 `/beta/security/users`(00-preflight.sh 와 같음) */
async function readUsers(http: ToolHttp): Promise<User[]> {
  const list = await getFirst<AnyObj[]>(http, ["/service/rest/v1/security/users?source=default", "/service/rest/beta/security/users"]);
  if (!list) throw new ToolError(http.side, 404, `${http.side} 사용자 조회 API 없음`);
  return list
    .map((u) => ({
      id: String(u.userId),
      source: str(u.source, "default"),
      fields: { firstName: str(u.firstName, ""), lastName: str(u.lastName, ""), emailAddress: str(u.emailAddress, ""), status: str(u.status, "active").toLowerCase(), roles: sortedList(u.roles) },
      raw: u,
    }))
    .filter((u) => u.source === "default");
}

async function readRealms(http: ToolHttp): Promise<string[]> {
  const rest = await getFirst<string[]>(http, ["/service/rest/v1/security/realms/active", "/service/rest/beta/security/realms/active"]);
  return rest ?? ((await extRead<{ realms?: string[] }>(http, "coreui_RealmSettings")).realms ?? []);
}

async function readAnonymous(http: ToolHttp): Promise<Fields> {
  const a = (await getFirst<AnyObj>(http, ["/service/rest/v1/security/anonymous", "/service/rest/beta/security/anonymous"])) ?? (await extRead<AnyObj>(http, "coreui_AnonymousSettings"));
  return { enabled: str(a.enabled, false), userId: str(a.userId, "anonymous"), realmName: str(a.realmName, "NexusAuthorizingRealm") };
}

// ---- 비교 ----

const diffFields = (o: Fields, d: Fields): Change[] =>
  [...new Set([...Object.keys(o), ...Object.keys(d)])].filter((k) => o[k] !== d[k]).map((k) => ({ field: k, from: o[k] ?? "(없음)", to: d[k] ?? "(없음)" }));

function entry(
  ctx: ToolCtx,
  kind: ConfigKind,
  id: string | undefined,
  title: string,
  o: Fields | null,
  d: Fields | null,
  extra: { note?: string; blocked?: string; format?: string; type?: string; status?: Status; changes?: Change[] } = {},
): Entry<ConfigPayload> {
  const changes = extra.changes ?? (o && d ? diffFields(o, d) : []);
  const status: Status = extra.status ?? (!o ? "extra" : !d ? "missing" : changes.length ? "different" : "same");
  // 역방향(온프레미스에 쓰기)은 설정을 쓰지 않는다
  const blocked = extra.blocked ?? (ctx.direction === "reverse" && o ? "역방향 설정 쓰기는 지원하지 않음(온프레미스 3.18.1은 설정 쓰기 REST가 없음)" : undefined);
  const item: DiffItem = {
    key: keyOf(kind, id),
    scope: "(설정)",
    scopeRel: LINK[kind],
    title,
    type: LABEL[kind],
    status,
    changes,
    syncable: !!o && !blocked,
    note: [blocked, extra.note].filter(Boolean).join(" · ") || undefined,
  };
  return {
    item,
    payload: { repo: LABEL[kind], path: "", config: { kind, id: id ?? kind, origin: o ?? {}, plannedDest: d, format: extra.format, type: extra.type } },
    snap: o ? { origin: o, dest: d ?? undefined } : undefined,
  };
}

function errorItem(kind: ConfigKind, e: unknown): Entry<ConfigPayload> {
  return {
    item: {
      key: `config-error:${kind}`,
      scope: "(설정)",
      scopeRel: LINK[kind],
      title: `(${LABEL[kind]})`,
      type: LABEL[kind],
      status: "missing",
      changes: [],
      syncable: false,
      note: `읽지 못해 비교하지 않음: ${(e as Error).message}`,
    },
    payload: { repo: LABEL[kind], path: "", config: { kind, id: kind, origin: {}, plannedDest: null } },
  };
}

async function planRepos(ctx: ToolCtx, ids?: Set<string>): Promise<Entry<ConfigPayload>[]> {
  const [o, d, blobs] = await Promise.all([
    readRepos(ctx.origin),
    readRepos(ctx.dest),
    getFirst<AnyObj[]>(ctx.dest, ["/service/rest/v1/blobstores"]).catch(() => undefined),
  ]);
  const blobNames = blobs ? new Set(blobs.map((b) => String(b.name))) : undefined;
  const dByName = new Map(d.map((r) => [r.name, r]));
  const oNames = new Set(o.map((r) => r.name));
  const out: Entry<ConfigPayload>[] = [];
  for (const r of o) {
    if (ids && !ids.has(r.name)) continue;
    const dr = dByName.get(r.name);
    const title = `${r.name} (${r.format}/${r.type})`;
    const meta = { format: r.format, type: r.type };
    let blocked: string | undefined;
    const notes: string[] = [];
    if (dr && (dr.format !== r.format || dr.type !== r.type)) blocked = `대상에 같은 이름이 다른 형식·유형(${dr.format}/${dr.type})으로 있음: 수동 정리`;
    else if (!dr && !REPO_CREATE_FORMATS.has(r.format)) blocked = `${r.format} 형식 저장소는 자동 생성하지 않음(수동)`;
    else if (!dr && blobNames && !blobNames.has(r.fields["storage.blobStoreName"])) blocked = `대상에 blob store '${r.fields["storage.blobStoreName"]}' 없음: 먼저 만드세요`;
    else if (dr && dr.fields["storage.blobStoreName"] !== r.fields["storage.blobStoreName"]) blocked = "blob store가 다름: 기존 저장소의 blob store는 바꿀 수 없음(수동)";
    if (r.remoteAuth) notes.push("proxy 원격 인증 정보는 옮기지 않음(대상에서 입력)");
    if (r.type === "group" && dr === undefined) {
      const missing = r.fields["group.memberNames"].split(",").filter((m) => m && !dByName.has(m) && !oNames.has(m));
      if (missing.length) notes.push(`대상·원본에 없는 멤버: ${missing.join(", ")}`);
    }
    out.push(entry(ctx, "repo", r.name, title, r.fields, dr && dr.format === r.format && dr.type === r.type ? dr.fields : dr ? {} : null, { ...meta, blocked, note: notes.join(" · ") || undefined }));
  }
  for (const r of d) if (!oNames.has(r.name) && (!ids || ids.has(r.name))) out.push(entry(ctx, "repo", r.name, `${r.name} (${r.format}/${r.type})`, null, r.fields));
  return out;
}

async function planPrivileges(ctx: ToolCtx, ids?: Set<string>): Promise<Entry<ConfigPayload>[]> {
  const [o, d] = await Promise.all([readPrivileges(ctx.origin), readPrivileges(ctx.dest)]);
  const dByName = new Map(d.map((p) => [p.name, p]));
  const custom = o.filter((p) => !p.readOnly && (!ids || ids.has(p.name)));
  const out = custom.map((p) => {
    const dp = dByName.get(p.name);
    let blocked: string | undefined;
    if (!PRIVILEGE_TYPES.has(p.type)) blocked = `${p.type} 유형 privilege는 자동으로 만들지 않음(수동)`;
    else if (dp?.readOnly) blocked = "대상의 기본 제공 privilege와 이름이 같음(바꿀 수 없음)";
    else if (dp && dp.type !== p.type) blocked = `대상에 같은 이름이 다른 유형(${dp.type})으로 있음`;
    const note = p.type === "repository-content-selector" ? "콘텐츠 셀렉터는 옮기지 않음(대상에 같은 이름이 있어야 함)" : undefined;
    return entry(ctx, "privilege", p.name, p.name, p.fields, dp?.fields ?? null, { type: p.type, blocked, note });
  });
  const oNames = new Set(o.map((p) => p.name));
  for (const p of d) if (!p.readOnly && !oNames.has(p.name) && (!ids || ids.has(p.name))) out.push(entry(ctx, "privilege", p.name, p.name, null, p.fields));
  return out;
}

async function planRoles(ctx: ToolCtx, ids?: Set<string>): Promise<Entry<ConfigPayload>[]> {
  const [o, d] = await Promise.all([readRoles(ctx.origin), readRoles(ctx.dest)]);
  const dById = new Map(d.map((r) => [r.id, r]));
  const custom = (r: Role) => !r.readOnly && r.source === "default" && (!ids || ids.has(r.id));
  const out = o.filter(custom).map((r) => {
    const dr = dById.get(r.id);
    const blocked = dr?.readOnly ? "대상의 기본 제공 역할과 id가 같음(바꿀 수 없음)" : undefined;
    return entry(ctx, "role", r.id, r.id, r.fields, dr?.fields ?? null, { blocked });
  });
  const oIds = new Set(o.map((r) => r.id));
  for (const r of d) if (custom(r) && !oIds.has(r.id)) out.push(entry(ctx, "role", r.id, r.id, null, r.fields));
  return out;
}

async function planUsers(ctx: ToolCtx, ids?: Set<string>): Promise<Entry<ConfigPayload>[]> {
  const [o, d] = await Promise.all([readUsers(ctx.origin), readUsers(ctx.dest)]);
  const dById = new Map(d.map((u) => [u.id, u]));
  const want = (u: User) => !SKIP_USERS.has(u.id) && (!ids || ids.has(u.id));
  const out = o.filter(want).map((u) => {
    const du = dById.get(u.id);
    // 비밀번호는 옮길 수 없다. 새 사용자는 연결 설정의 초기 비밀번호로 만든다(기존 사용자 비밀번호는 그대로)
    const blocked = !du && !ctx.pair.newUserPassword ? "신규 사용자 초기 비밀번호 미설정: 설정의 Nexus 연결에서 입력하세요" : undefined;
    const note = !du ? "비밀번호는 옮기지 않음(초기 비밀번호로 생성, 재설정 안내 필요)" : undefined;
    return entry(ctx, "user", u.id, u.id, u.fields, du?.fields ?? null, { blocked, note });
  });
  const oIds = new Set(o.map((u) => u.id));
  for (const u of d) if (want(u) && !oIds.has(u.id)) out.push(entry(ctx, "user", u.id, u.id, null, u.fields));
  return out;
}

/**
 * realm: 원본에 활성인데 대상에 없는 realm만 추가 대상이다. 대상에만 활성인 realm·순서는 건드리지 않는다.
 * 대상 값은 "원본 활성 realm 중 대상에도 활성인 것"(원본 순서)으로 둔다. 다 있으면 원본과 같아 동일이 된다
 */
async function realmState(ctx: ToolCtx) {
  const [o, d, avail] = await Promise.all([
    readRealms(ctx.origin),
    readRealms(ctx.dest),
    getFirst<AnyObj[]>(ctx.dest, ["/service/rest/v1/security/realms/available", "/service/rest/beta/security/realms/available"]).catch(() => undefined),
  ]);
  const available = avail ? new Set(avail.map((r) => String(r.id))) : undefined;
  const missing = o.filter((r) => !d.includes(r));
  return { o, d, missing, addable: missing.filter((r) => !available || available.has(r)) };
}
const realmFields = (o: string[], d: string[]) => ({ origin: { active: o.join(",") }, dest: { active: o.filter((r) => d.includes(r)).join(",") } });

async function planRealms(ctx: ToolCtx): Promise<Entry<ConfigPayload>[]> {
  const s = await realmState(ctx);
  const f = realmFields(s.o, s.d);
  const unknown = s.missing.filter((r) => !s.addable.includes(r));
  const changes = s.missing.length ? [{ field: "추가할 realm", from: s.missing.join(", "), to: "(대상에 비활성)" }] : [];
  const blocked = s.missing.length && !s.addable.length ? `대상에 없는 realm: ${unknown.join(", ")}(플러그인·설정 확인)` : undefined;
  const note = unknown.length && s.addable.length ? `대상에 없는 realm은 빼고 추가: ${unknown.join(", ")}` : "대상에만 활성인 realm·순서는 그대로 둠";
  return [entry(ctx, "realms", undefined, "활성 realm", f.origin, f.dest, { status: s.missing.length ? "different" : "same", changes, blocked, note })];
}

async function planAnonymous(ctx: ToolCtx): Promise<Entry<ConfigPayload>[]> {
  const [o, d] = await Promise.all([readAnonymous(ctx.origin), readAnonymous(ctx.dest)]);
  return [entry(ctx, "anonymous", undefined, "익명 접근", o, d)];
}

const PLANNERS: Record<ConfigKind, (ctx: ToolCtx, ids?: Set<string>) => Promise<Entry<ConfigPayload>[]>> = {
  realms: (ctx) => planRealms(ctx),
  anonymous: (ctx) => planAnonymous(ctx),
  repo: planRepos,
  privilege: planPrivileges,
  role: planRoles,
  user: planUsers,
};

/** 설정 항목 비교. only가 있으면 그 안의 설정 키 종류만 읽는다(없으면 읽지 않음). 종류 하나를 못 읽으면 그 종류만 안내 항목으로 둔다 */
export async function planConfig(ctx: ToolCtx, only?: ReadonlySet<string>): Promise<Entry<ConfigPayload>[]> {
  const wanted = new Map<ConfigKind, Set<string> | undefined>();
  if (!only) for (const k of Object.keys(PLANNERS) as ConfigKind[]) wanted.set(k, undefined);
  else
    for (const key of only) {
      const m = key.match(/^config:(\w+)(?:\/(.*))?$/);
      if (!m || !(m[1] in PLANNERS)) continue;
      const kind = m[1] as ConfigKind;
      if (m[2] === undefined) wanted.set(kind, undefined);
      else if (!wanted.has(kind) || wanted.get(kind)) wanted.set(kind, new Set([...(wanted.get(kind) ?? []), m[2]]));
    }
  const parts = await Promise.all(
    [...wanted].map(async ([kind, ids]) => {
      try {
        return await PLANNERS[kind](ctx, ids);
      } catch (e) {
        if (e instanceof ToolError && e.status === STOP_STATUS) throw e;
        return [errorItem(kind, e)];
      }
    }),
  );
  return parts.flat().sort((a, b) => configOrder(a.payload.config) - configOrder(b.payload.config) || a.item.title.localeCompare(b.item.title));
}

// ---- 쓰기 ----

const same = (a: Fields | null, b: Fields | null) => (!a || !b ? a === b : diffFields(a, b).length === 0);
const changed = (planned: Fields | null, now: Fields | null) =>
  new Error(`비교 이후 대상 설정이 ${!now ? "사라져" : planned ? "바뀌어" : "생겨"} 쓰지 않음(다시 비교 후 실행)`);

const bool = (v: string) => v === "true";
const num = (v: string) => (v === "" ? undefined : Number(v));
const list = (v: string) => (v ? v.split(",") : []);

/** 비교 필드(점 경로)를 REST 본문에 넣는다 */
function setPath(target: AnyObj, path: string, value: unknown) {
  const parts = path.split(".");
  let cur = target;
  for (const p of parts.slice(0, -1)) cur = (cur[p] = { ...obj(cur[p]) });
  if (value === undefined) delete cur[parts.at(-1)!];
  else cur[parts.at(-1)!] = value;
}
const NUMERIC = new Set(["proxy.contentMaxAge", "proxy.metadataMaxAge", "negativeCache.timeToLive", "docker.httpPort", "docker.httpsPort"]);
const fieldValue = (k: string, v: string) =>
  k === "group.memberNames" ? list(v) : NUMERIC.has(k) ? num(v) : v === "true" || v === "false" ? bool(v) : v;

/** 새 저장소 본문(04-config.sh 의 초안 규칙). 형식별로 3.98이 요구하는 기본값을 더한다 */
function createRepoBody(name: string, format: string, type: string, f: Fields): AnyObj {
  const b: AnyObj = { name };
  for (const [k, v] of Object.entries(f)) setPath(b, k, fieldValue(k, v));
  if (format === "maven2" && type !== "group") setPath(b, "maven.contentDisposition", "INLINE");
  if (format === "raw") setPath(b, "raw.contentDisposition", "ATTACHMENT");
  if (format === "nuget" && type === "proxy") b.nugetProxy = { queryCacheItemMaxAge: 3600, nugetVersion: /v3/i.test(f["proxy.remoteUrl"] ?? "") ? "V3" : "V2" };
  return b;
}

async function send(http: ToolHttp, method: "POST" | "PUT", path: string, body: unknown) {
  return http.request(method, path, { body: JSON.stringify(body), headers: JSON_HEADERS });
}

/** 대상의 지금 값(쓰기 직전 재확인과 쓴 뒤 확인) */
async function readDest(ctx: ToolCtx, c: ConfigInfo): Promise<{ fields: Fields | null; raw?: AnyObj }> {
  const d = ctx.dest;
  switch (c.kind) {
    case "repo": {
      const r = await readOneRepo(d, c.format!, c.type!, c.id);
      return { fields: r?.fields ?? null, raw: r?.raw };
    }
    case "privilege": {
      const res = await d.request("GET", `/service/rest/v1/security/privileges/${enc(c.id)}`, { allow404: true, headers: { Accept: "application/json" } });
      const p = res ? ((await res.json()) as AnyObj) : null;
      return { fields: p ? privFields(String(p.type), p) : null };
    }
    case "role": {
      const res = await d.request("GET", `/service/rest/v1/security/roles/${enc(c.id)}`, { allow404: true, headers: { Accept: "application/json" } });
      const r = res ? ((await res.json()) as AnyObj) : null;
      return { fields: r ? { name: str(r.name, r.id), description: str(r.description, ""), privileges: sortedList(r.privileges), roles: sortedList(r.roles) } : null };
    }
    case "user": {
      const users = await d.json<AnyObj[]>(`/service/rest/v1/security/users?source=default&userId=${enc(c.id)}`);
      const u = users.find((x) => x.userId === c.id && str(x.source, "default") === "default");
      if (!u) return { fields: null };
      const fields = { firstName: str(u.firstName, ""), lastName: str(u.lastName, ""), emailAddress: str(u.emailAddress, ""), status: str(u.status, "active").toLowerCase(), roles: sortedList(u.roles) };
      return { fields, raw: u };
    }
    case "realms":
      return { fields: realmFields(c.origin.active ? c.origin.active.split(",") : [], await readRealms(d)).dest };
    case "anonymous":
      return { fields: await readAnonymous(d) };
  }
}

/** 설정 항목 하나를 쓴다. 쓰기 직전 대상 값이 비교 때와 다르면 쓰지 않고, 쓴 뒤 다시 읽은 값을 기준선으로 남긴다 */
export async function writeConfig(ctx: ToolCtx, e: Entry<ConfigPayload>): Promise<string> {
  const { item, payload } = e;
  const c = payload.config;
  reportRun(0, `${LABEL[c.kind]} · ${item.title}`, item.key);
  if (ctx.direction === "reverse") throw new Error("역방향 설정 쓰기는 지원하지 않음");
  const now = await readDest(ctx, c);
  if (!same(c.plannedDest, now.fields)) throw changed(c.plannedDest, now.fields);
  const creating = !now.fields;
  const o = c.origin;
  const d = ctx.dest;
  let action = creating ? "생성" : "갱신";
  switch (c.kind) {
    case "repo": {
      const base = `/service/rest/v1/repositories/${enc(apiFormat(c.format!))}/${enc(c.type!)}`;
      if (creating) await send(d, "POST", base, createRepoBody(c.id, c.format!, c.type!, o));
      else {
        // 대상의 다른 설정(cleanup·routing 등)은 두고 비교 필드만 원본 값으로 바꾼다
        const body: AnyObj = { ...now.raw };
        for (const k of ["url", "format", "type"]) delete body[k];
        for (const [k, v] of Object.entries(o)) setPath(body, k, fieldValue(k, v));
        await send(d, "PUT", `${base}/${enc(c.id)}`, body);
      }
      break;
    }
    case "privilege": {
      const body: AnyObj = { name: c.id, description: o.description };
      for (const k of PRIV_FIELDS) if (o[k] !== undefined) body[k] = o[k];
      if (o.actions !== undefined) body.actions = list(o.actions);
      const base = `/service/rest/v1/security/privileges/${enc(c.type!)}`;
      await send(d, creating ? "POST" : "PUT", creating ? base : `${base}/${enc(c.id)}`, body);
      break;
    }
    case "role": {
      const body = { id: c.id, name: o.name, description: o.description, privileges: list(o.privileges), roles: list(o.roles) };
      await send(d, creating ? "POST" : "PUT", creating ? "/service/rest/v1/security/roles" : `/service/rest/v1/security/roles/${enc(c.id)}`, body);
      break;
    }
    case "user": {
      const fields = { firstName: o.firstName, lastName: o.lastName, emailAddress: o.emailAddress, status: o.status, roles: list(o.roles) };
      if (creating) {
        // 비밀번호는 요청 본문에만 넣는다(결과·이력·기준선에 남기지 않음)
        const password = ctx.pair.newUserPassword;
        if (!password) throw new Error("신규 사용자 초기 비밀번호 미설정");
        await send(d, "POST", "/service/rest/v1/security/users", { userId: c.id, ...fields, password });
      } else {
        // 기존 사용자의 비밀번호는 건드리지 않는다(PUT 본문에는 비밀번호가 없다)
        await send(d, "PUT", `/service/rest/v1/security/users/${enc(c.id)}`, { ...now.raw, ...fields });
      }
      break;
    }
    case "realms": {
      // 대상 활성 목록 뒤에 원본에만 활성인 realm(대상에 있는 것)을 붙인다. 대상 것은 빼지 않는다
      const s = await realmState(ctx);
      if (!s.addable.length) return "변경 없음";
      await d.request("PUT", "/service/rest/v1/security/realms/active", { body: JSON.stringify([...s.d, ...s.addable]), headers: JSON_HEADERS });
      action = `추가(${s.addable.join(", ")})`;
      break;
    }
    case "anonymous":
      await send(d, "PUT", "/service/rest/v1/security/anonymous", { enabled: bool(o.enabled), userId: o.userId, realmName: o.realmName });
      break;
  }
  const after = await readDest(ctx, c);
  if (!after.fields) throw new Error("쓴 뒤 대상에서 찾지 못함");
  e.after = { origin: o, dest: after.fields };
  const left = diffFields(o, after.fields).map((x) => x.field);
  return left.length ? `${action}(대상 값이 다른 필드: ${left.join(", ")})` : action;
}
