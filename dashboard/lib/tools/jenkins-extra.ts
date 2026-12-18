import type { Entry } from "../context";
import { pairByKey, statusOf } from "../diff-core";
import { mapLimit } from "../gitlab";
import { reportRun } from "../lanes";
import type { Change, DiffItem } from "../types";
import type { ToolCtx } from "./context";
import { ToolError, type ToolHttp } from "./http";
import { firstDiff, maskSecretLine, normalizeConfig } from "./jenkins-xml";

/**
 * Jenkins 플러그인·에이전트 노드·최상위 뷰 비교·동기화와 컷오버 점검(실행 중 빌드) 안내.
 * - 플러그인: 대상에 없거나 버전이 낮으면 대상 업데이트 센터로 설치를 요청한다(재시작은 하지 않고 안내만).
 *   대상이 더 높거나 대상에만 있는 플러그인은 건드리지 않는다
 * - 노드: 고정 에이전트(DumbSlave, config.xml 루트 <slave>)만 만든다. 기본 노드(built-in)는 뺀다
 * - 뷰: 최상위 뷰만(폴더 안 뷰는 범위 밖). 기본 뷰 All(AllView)은 뺀다
 * - 자격증명 값은 REST로 읽을 수 없어 옮기지 않는다. 노드가 참조하는 자격증명 ID가 대상에 없으면 비고로 알린다
 */

export type ExtraKind = "plugin" | "node" | "view" | "info";
export const EXTRA_PREFIX: Record<ExtraKind, string> = { plugin: "plugin:", node: "node:", view: "view:", info: "info:" };

export type ExtraPayload =
  | { kind: "plugin"; name: string; version: string; destVersion?: string }
  | { kind: "node" | "view"; name: string; originXml: string; planned?: { o: string; d?: string } }
  | { kind: "info" };

const enc = encodeURIComponent;
const XML = { "Content-Type": "application/xml; charset=utf-8" };
const PARALLEL = 6;

/** 플러그인 설치 결과를 기다리는 시간. 넘으면 "진행 중"으로 끝내고 다음 비교에서 다시 본다 */
export const PLUGIN_WAIT = { timeoutMs: 60_000, intervalMs: 2_000 };

/**
 * 버전 비교(근사). 점·대시·밑줄로 나눠 숫자는 숫자로, 글자는 글자로 비교한다.
 * 숫자 조각이 글자 조각(rc·beta 등)보다 높고, 1.0 은 1.0-rc1 보다 높다
 */
export function compareVersions(a: string, b: string): number {
  const x = a.split(/[.\-_+]/);
  const y = b.split(/[.\-_+]/);
  const num = (s: string) => /^\d+$/.test(s);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i];
    const q = y[i];
    if (p === undefined) return num(q) ? -1 : 1;
    if (q === undefined) return num(p) ? 1 : -1;
    if (num(p) && num(q)) {
      const d = BigInt(p) - BigInt(q);
      if (d !== BigInt(0)) return d > 0 ? 1 : -1;
    } else if (num(p) !== num(q)) {
      return num(p) ? 1 : -1;
    } else if (p !== q) {
      return p < q ? -1 : 1;
    }
  }
  return 0;
}

/** config.xml 의 루트 요소 이름(노드 유형 판단용) */
export function rootElement(xml: string): string {
  return xml.match(/<(?![?!])([A-Za-z_][\w.:$-]*)/)?.[1] ?? "";
}

/** 설정이 참조하는 자격증명 ID(<credentialsId>) */
export function credentialRefs(xml: string): string[] {
  return [...new Set([...xml.matchAll(/<credentialsId>([^<]+)<\/credentialsId>/g)].map((m) => m[1].trim()))].filter(Boolean).sort();
}

const xmlAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** 노드·뷰 이름을 URL 조각으로. . .. 빈 이름은 다른 경로에 닿을 수 있어 받지 않는다 */
function segment(name: string): string {
  if (!name || name === "." || name === "..") throw new Error(`쓸 수 없는 이름: '${name}'`);
  return enc(name);
}

const nodePath = (name: string) => `/computer/${segment(name)}`;
const viewPath = (name: string) => `/view/${segment(name)}`;

/**
 * 리다이렉트(3xx)로 답하는 쓰기(플러그인 설치 요청, 옛 노드 생성·삭제). 리다이렉트는 따라가지 않고 접수로 보며,
 * 실제 결과는 호출자가 다시 읽어 확인한다
 */
async function postAccepting3xx(http: ToolHttp, path: string, opts: { body: string; headers: Record<string, string> }) {
  try {
    await http.request("POST", path, opts);
  } catch (e) {
    if (e instanceof ToolError && e.status >= 300 && e.status < 400) return;
    throw e;
  }
}

// ── 플러그인 ──────────────────────────────────────────────

type PluginInfo = { shortName: string; version: string; active?: boolean };
type UcJob = { id: number; errorMessage?: string | null; plugin?: { name?: string; version?: string }; status?: { type?: string; success?: boolean } };
type UcState = { restartRequiredForCompletion?: boolean; jobs?: UcJob[] };

const PLUGIN_TREE = enc("plugins[shortName,version,active]");
const UC_TREE = enc("restartRequiredForCompletion,jobs[id,errorMessage,plugin[name,version],status[type,success]]");
const RUNNING = new Set(["Pending", "Installing"]);
const INSTALLED = new Set(["Success", "SuccessButRequiresRestart"]);

async function listPlugins(http: ToolHttp): Promise<PluginInfo[]> {
  return (await http.json<{ plugins?: PluginInfo[] }>(`/pluginManager/api/json?tree=${PLUGIN_TREE}`)).plugins ?? [];
}

const updateCenter = (http: ToolHttp) => http.json<UcState>(`/updateCenter/api/json?tree=${UC_TREE}`);

/** 업데이트 센터 작업 중 이 플러그인의 가장 최근 설치 작업 */
const lastJob = (uc: UcState | null, name: string, afterId = -1) =>
  (uc?.jobs ?? []).filter((j) => j.plugin?.name === name && j.id > afterId).sort((a, b) => b.id - a.id)[0];

async function planPlugins(ctx: ToolCtx, only?: ReadonlySet<string>): Promise<Entry<ExtraPayload>[]> {
  const [origin, dest] = await Promise.all([listPlugins(ctx.origin), listPlugins(ctx.dest)]);
  // 설치 작업 상태는 보조 정보라 못 읽어도(권한) 비교는 계속한다
  const uc = await updateCenter(ctx.dest).catch(() => null);
  const pairs = pairByKey(origin, dest, (p) => p.shortName).filter((p) => !only || only.has(EXTRA_PREFIX.plugin + p.key));
  return pairs.map((p): Entry<ExtraPayload> => {
    const base = { key: EXTRA_PREFIX.plugin + p.key, scope: "플러그인", scopeRel: "pluginManager/installed", title: p.key, type: "플러그인" };
    const o = p.origin;
    const d = p.dest;
    if (!o) return { item: { ...base, status: "extra", changes: [], syncable: false, note: `대상에만 있음(${d!.version})` }, payload: { kind: "info" } };
    const payload: ExtraPayload = { kind: "plugin", name: p.key, version: o.version, destVersion: d?.version };
    if (d && compareVersions(d.version, o.version) >= 0) {
      const notes = [compareVersions(d.version, o.version) > 0 ? `대상이 더 높음(${d.version}): 건드리지 않음` : "", d.active === false ? "대상에서 비활성" : ""];
      const item: DiffItem = { ...base, status: "same", changes: [], syncable: false, note: notes.filter(Boolean).join(" · ") || undefined };
      // 동일일 때만 기준선을 남긴다(나중에 대상에서 지우면 "대상에서 삭제됨" 충돌로 다시 설치하지 않게)
      return { item, payload, snap: { origin: { version: o.version }, dest: { version: d.version } } };
    }
    // 대상이 낮은 경우는 쓰는 방향이 분명해(올리기만 함) 기준선 충돌 판정을 하지 않는다(snap 없음)
    const changes: Change[] = [{ field: "버전", from: o.version, to: d?.version ?? "(없음)" }];
    const notes: string[] = [];
    let syncable = true;
    if (o.active === false) {
      syncable = false;
      notes.push("원본에서 비활성: 설치하지 않음");
    }
    const job = lastJob(uc, p.key);
    const st = job?.status?.type ?? "";
    if (RUNNING.has(st)) {
      syncable = false;
      notes.push("대상 업데이트 센터에서 설치 진행 중");
    } else if (INSTALLED.has(st)) {
      syncable = false;
      notes.push(`대상 재시작 필요: 설치됨(${job!.plugin?.version ?? "?"}), 재시작 후 반영`);
    } else if (st === "Failure") {
      notes.push(`대상의 지난 설치 실패: ${job!.errorMessage ?? "사유 없음"}`);
    }
    if (!notes.length) notes.push(d ? "대상 버전 낮음: 업데이트 센터로 설치 요청" : "대상에 없음: 업데이트 센터로 설치 요청");
    return { item: { ...base, status: statusOf({ origin: o, dest: d }, changes), changes, syncable, note: notes.join(" · ") }, payload };
  });
}

async function applyPlugin(ctx: ToolCtx, entry: Entry<ExtraPayload>): Promise<string> {
  const p = entry.payload as Extract<ExtraPayload, { kind: "plugin" }>;
  const [origin, dest, uc] = await Promise.all([listPlugins(ctx.origin), listPlugins(ctx.dest), updateCenter(ctx.dest)]);
  const o = origin.find((x) => x.shortName === p.name);
  if (!o || o.version !== p.version) throw new Error("비교 이후 원본이 바뀌어 쓰지 않음(다시 비교 후 실행)");
  const d = dest.find((x) => x.shortName === p.name);
  // 앞 항목의 의존성으로 이미 같거나 높은 버전이 설치됐으면 쓸 것이 없다
  if (d && compareVersions(d.version, p.version) >= 0) {
    entry.after = { origin: { version: p.version }, dest: { version: d.version } };
    return `이미 설치됨(${d.version}, 앞 항목의 의존성 등)`;
  }
  if (d?.version !== p.destVersion) throw new Error("비교 이후 대상이 바뀌어 쓰지 않음(다시 비교 후 실행)");
  const prev = lastJob(uc, p.name);
  if (prev && (RUNNING.has(prev.status?.type ?? "") || INSTALLED.has(prev.status?.type ?? ""))) {
    return `이미 설치 요청됨(${prev.status?.type}${INSTALLED.has(prev.status?.type ?? "") ? ", 대상 재시작 필요" : ""})`;
  }
  const maxId = Math.max(-1, ...(uc.jobs ?? []).map((j) => j.id));
  // 대상 업데이트 센터에서 받는다(dashboard 서버가 파일을 옮기지 않음). 성공하면 업데이트 센터 화면으로 리다이렉트한다
  await postAccepting3xx(ctx.dest, "/pluginManager/installNecessaryPlugins", {
    body: `<jenkins><install plugin="${xmlAttr(`${p.name}@${p.version}`)}"/></jenkins>`,
    headers: XML,
  });
  const deadline = Date.now() + PLUGIN_WAIT.timeoutMs;
  let polls = 0;
  for (;;) {
    const now = await updateCenter(ctx.dest);
    const job = lastJob(now, p.name, maxId);
    polls++;
    if (!job) {
      // 요청 처리 중에 작업이 바로 생긴다. 없으면 대상 업데이트 센터 목록에 그 플러그인이 없는 것이다
      if (polls >= 2) {
        throw new Error("대상 업데이트 센터에서 플러그인을 찾지 못해 설치 작업이 생기지 않음: 대상이 업데이트 센터에 접속할 수 있는지, 플러그인 관리의 업데이트 목록을 확인(사내·폐기 플러그인은 수동 설치)");
      }
    } else {
      const st = job.status?.type ?? "";
      if (st === "Failure") throw new Error(`대상 설치 실패: ${job.errorMessage ?? "사유 없음"} (대상이 업데이트 센터에 접속하지 못하면 실패함)`);
      if (!RUNNING.has(st)) {
        const ver = job.plugin?.version ?? p.version;
        const restart = st === "SuccessButRequiresRestart" || !!now.restartRequiredForCompletion;
        entry.after = { origin: { version: p.version }, dest: { version: ver } };
        const lower = compareVersions(ver, p.version) < 0 ? ` (원본 ${p.version}보다 낮음: 업데이트 센터가 주는 판)` : "";
        return `${d ? "업그레이드" : "설치"} ${ver}${lower}${restart ? " · 대상 재시작 필요(자동 재시작 안 함)" : ""}`;
      }
    }
    if (Date.now() >= deadline) return "설치 요청됨(진행 중: 대상 업데이트 센터에서 확인, 다음 비교에서 다시 봄)";
    await new Promise((r) => setTimeout(r, PLUGIN_WAIT.intervalMs));
  }
}

// ── 노드 ──────────────────────────────────────────────────

type Computer = { _class: string; displayName: string; oneOffExecutors?: { currentExecutable?: unknown }[] };
type ComputerSet = { busyExecutors?: number; computer?: Computer[] };
const BUILT_IN = "hudson.model.Hudson$MasterComputer";
const COMPUTER_TREE = enc("busyExecutors,computer[displayName,oneOffExecutors[currentExecutable[url]]]");
/** 고정 에이전트(DumbSlave)의 config.xml 루트 요소 */
const DUMB_SLAVE_ROOT = "slave";

const computers = (http: ToolHttp) => http.json<ComputerSet>(`/computer/api/json?tree=${COMPUTER_TREE}`);

/** 대상 시스템 자격증명(전역 도메인)의 ID. 읽지 못하면(플러그인 없음·권한) null */
async function credentialIdsOf(http: ToolHttp): Promise<Set<string> | null> {
  try {
    const res = await http.request("GET", `/credentials/store/system/domain/_/api/json?tree=${enc("credentials[id]")}`, {
      allow404: true,
      headers: { Accept: "application/json" },
    });
    if (!res) return null;
    return new Set(((await res.json()) as { credentials?: { id: string }[] }).credentials?.map((c) => c.id) ?? []);
  } catch {
    return null;
  }
}

/** 노드·뷰 공통: config.xml 을 읽어 비교한다 */
async function planConfigs(
  ctx: ToolCtx,
  kind: "node" | "view",
  names: { origin: { name: string; cls: string }[]; dest: { name: string; cls: string }[] },
  only: ReadonlySet<string> | undefined,
  extra: (args: { name: string; originXml: string; destXml: string | null; notes: string[] }) => boolean,
): Promise<Entry<ExtraPayload>[]> {
  const path = kind === "node" ? nodePath : viewPath;
  const label = kind === "node" ? "노드" : "뷰";
  const pairs = pairByKey(names.origin, names.dest, (n) => n.name).filter((p) => !only || only.has(EXTRA_PREFIX[kind] + p.key));
  return mapLimit(pairs, PARALLEL, async (p): Promise<Entry<ExtraPayload>> => {
    const cls = (p.origin ?? p.dest)!.cls;
    const short = cls.slice(cls.lastIndexOf(".") + 1);
    const base = {
      key: EXTRA_PREFIX[kind] + p.key,
      scope: label,
      scopeRel: kind === "node" ? "computer" : `view/${enc(p.key)}`,
      title: p.key,
      type: label,
    };
    const payload: ExtraPayload = { kind, name: p.key, originXml: "" };
    if (!p.origin) return { item: { ...base, status: "extra", changes: [], syncable: false, note: short }, payload };
    let originXml: string;
    let destXml: string | null;
    try {
      [originXml, destXml] = await Promise.all([
        ctx.origin.text(`${path(p.key)}/config.xml`) as Promise<string>,
        p.dest ? ctx.dest.text(`${path(p.key)}/config.xml`, true) : Promise.resolve(null),
      ]);
    } catch (e) {
      const item: DiffItem = { ...base, status: p.dest ? "different" : "missing", changes: [], syncable: false, note: `config.xml 을 읽지 못함: ${(e as Error).message}` };
      return { item, payload };
    }
    payload.originXml = originXml;
    const o = normalizeConfig(originXml);
    const d = destXml === null ? undefined : normalizeConfig(destXml);
    payload.planned = { o, d };
    const changes: Change[] = [];
    const notes = [short];
    let syncable = true;
    if (p.dest && p.dest.cls !== cls) {
      syncable = false;
      notes[0] = `유형이 다름: ${short} ↔ ${p.dest.cls.slice(p.dest.cls.lastIndexOf(".") + 1)} (대상에서 지우고 다시 동기화하거나 수동 처리)`;
    }
    if (d !== undefined) {
      const diff = firstDiff(o, d);
      if (diff) changes.push({ field: `config.xml ${diff.line}행`, from: maskSecretLine(diff.from), to: maskSecretLine(diff.to) });
    } else if (p.dest) {
      syncable = false;
      notes.push("대상 config.xml 을 읽지 못함(권한 확인)");
    }
    if (!extra({ name: p.key, originXml, destXml, notes })) syncable = false;
    const item: DiffItem = { ...base, status: statusOf({ origin: p.origin, dest: p.dest }, changes), changes, syncable, note: notes.join(" · ") };
    return { item, payload, snap: { origin: { config: o }, dest: d === undefined ? undefined : { config: d } } };
  });
}

function planNodes(ctx: ToolCtx, sets: { origin: ComputerSet; dest: ComputerSet }, creds: Set<string> | null, only?: ReadonlySet<string>) {
  const names = (s: ComputerSet) => (s.computer ?? []).filter((c) => c._class !== BUILT_IN).map((c) => ({ name: c.displayName, cls: c._class }));
  return planConfigs(ctx, "node", { origin: names(sets.origin), dest: names(sets.dest) }, only, ({ originXml, destXml, notes }) => {
    let ok = true;
    const root = rootElement(originXml);
    if (destXml !== null && rootElement(destXml) !== root) {
      ok = false;
      notes.push(`노드 유형이 다름: ${root} ↔ ${rootElement(destXml)}`);
    }
    if (destXml === null && root !== DUMB_SLAVE_ROOT) {
      ok = false;
      notes.push(`클라우드·플러그인 노드(${root}): 만들지 않음(대상 클라우드 설정으로)`);
    }
    const refs = credentialRefs(originXml);
    if (refs.length) {
      if (!creds) notes.push(`참조 자격증명 ID: ${refs.join(", ")} (대상 자격증명을 읽지 못해 확인 못 함)`);
      else {
        const lacking = refs.filter((id) => !creds.has(id));
        if (lacking.length) notes.push(`대상에 없는 자격증명 ID: ${lacking.join(", ")} (대상에서 직접 등록)`);
      }
    }
    return ok;
  });
}

/**
 * 노드 만들기. 새 Jenkins는 POST /computer/createItem 에 config.xml 을 받는다.
 * 이를 지원하지 않는 옛 Jenkins(2.346 등)는 기본 고정 에이전트를 만든 뒤 config.xml 로 덮어쓴다. 덮어쓰기가 실패하면 방금 만든 노드를 지운다
 */
async function createNode(http: ToolHttp, name: string, xml: string) {
  let xmlError: unknown;
  try {
    await http.request("POST", `/computer/createItem?name=${segment(name)}`, { body: xml, headers: XML });
  } catch (e) {
    if (e instanceof ToolError && (e.status === 401 || e.status === 403 || e.status === 0 || e.status >= 500)) throw e;
    xmlError = e;
  }
  if ((await http.text(`${nodePath(name)}/config.xml`, true)) !== null) return;
  const json = JSON.stringify({
    name,
    nodeDescription: "",
    numExecutors: "1",
    remoteFS: "/tmp",
    labelString: "",
    mode: "NORMAL",
    type: "hudson.slaves.DumbSlave",
    retentionStrategy: { "stapler-class": "hudson.slaves.RetentionStrategy$Always" },
    nodeProperties: { "stapler-class-bag": "true" },
    launcher: { "stapler-class": "hudson.slaves.JNLPLauncher" },
  });
  const form = new URLSearchParams({ name, type: "hudson.slaves.DumbSlave", json }).toString();
  try {
    await postAccepting3xx(http, `/computer/doCreateItem?name=${segment(name)}&type=hudson.slaves.DumbSlave`, {
      body: form,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
  } catch (e) {
    throw new Error(`노드를 만들지 못함: ${(e as Error).message}${xmlError ? ` (XML 생성: ${(xmlError as Error).message})` : ""}`);
  }
  if ((await http.text(`${nodePath(name)}/config.xml`, true)) === null) throw new Error("노드 생성 요청 뒤에도 대상에 노드가 없음");
  try {
    await http.request("POST", `${nodePath(name)}/config.xml`, { body: xml, headers: XML });
  } catch (e) {
    await postAccepting3xx(http, `${nodePath(name)}/doDelete`, { body: "", headers: {} }).catch(() => undefined);
    throw new Error(`기본 노드를 만든 뒤 설정을 쓰지 못해 그 노드를 지움: ${(e as Error).message}`);
  }
}

// ── 뷰 ────────────────────────────────────────────────────

/** 기본 뷰(All). 모든 job을 보여 주는 고정 뷰라 맞추지 않는다 */
const ALL_VIEW = "hudson.model.AllView";
const VIEW_TREE = enc("views[name]");

async function listViews(http: ToolHttp) {
  const res = await http.json<{ views?: { _class: string; name: string }[] }>(`/api/json?tree=${VIEW_TREE}`);
  return (res.views ?? []).filter((v) => v._class !== ALL_VIEW).map((v) => ({ name: v.name, cls: v._class }));
}

// ── 공통 쓰기 ──────────────────────────────────────────────

async function applyConfig(ctx: ToolCtx, entry: Entry<ExtraPayload>): Promise<string> {
  const p = entry.payload as Extract<ExtraPayload, { kind: "node" | "view" }>;
  const path = p.kind === "node" ? nodePath(p.name) : viewPath(p.name);
  const { item } = entry;
  // 비교와 쓰기 사이에 바뀐 항목은 쓰지 않는다(job과 같은 규칙)
  const [originNow, current] = await Promise.all([ctx.origin.text(`${path}/config.xml`, true), ctx.dest.text(`${path}/config.xml`, true)]);
  if (originNow === null || normalizeConfig(originNow) !== p.planned?.o) throw new Error("비교 이후 원본이 바뀌어 쓰지 않음(다시 비교 후 실행)");
  if (item.status === "missing" && current !== null) throw new Error("비교 이후 대상에 생겨 쓰지 않음(다시 비교 후 실행)");
  if (item.status === "different" && (current === null || normalizeConfig(current) !== p.planned?.d)) {
    throw new Error("비교 이후 대상이 바뀌었거나 사라져 쓰지 않음(다시 비교 후 실행)");
  }
  let action: string;
  if (current === null) {
    if (p.kind === "node") await createNode(ctx.dest, p.name, p.originXml);
    else await ctx.dest.request("POST", `/createView?name=${segment(p.name)}`, { body: p.originXml, headers: XML });
    action = "생성";
  } else {
    await ctx.dest.request("POST", `${path}/config.xml`, { body: p.originXml, headers: XML });
    action = "설정 갱신";
  }
  const written = await ctx.dest.text(`${path}/config.xml`, true);
  if (written !== null) entry.after = { origin: { config: p.planned.o }, dest: { config: normalizeConfig(written) } };
  return action;
}

/** 플러그인·노드·뷰 항목 하나를 쓴다. 401·403 처리와 중지·시간 예산은 호출자(jenkins.ts)가 맡는다 */
export function applyExtra(ctx: ToolCtx, entry: Entry<ExtraPayload>): Promise<string> {
  reportRun(0, `${entry.item.scope} · ${entry.item.title}`, entry.item.key);
  if (entry.payload.kind === "plugin") return applyPlugin(ctx, entry);
  if (entry.payload.kind === "node" || entry.payload.kind === "view") return applyConfig(ctx, entry);
  throw new Error("안내 항목은 쓰지 않음");
}

// ── 비교 ──────────────────────────────────────────────────

const info = (key: string, title: string, note: string, changes: Change[] = [], status: DiffItem["status"] = "different"): Entry<ExtraPayload> => ({
  item: { key: EXTRA_PREFIX.info + key, scope: "점검", scopeRel: "manage", title, type: "점검", status, changes, syncable: false, note },
  payload: { kind: "info" },
});

/** 실행 중 빌드(실행기 + Pipeline one-off 실행기) */
const running = (s: ComputerSet) => ({
  busy: s.busyExecutors ?? 0,
  pipelines: (s.computer ?? []).reduce((n, c) => n + (c.oneOffExecutors ?? []).filter((x) => x.currentExecutable).length, 0),
});

/**
 * 플러그인 → 노드 → 뷰 순서로 비교한다(쓰기 순서와 실행 상한 순서도 이 순서. job은 jenkins.ts가 노드와 뷰 사이에 넣는다).
 * only(선택 동기화)가 있으면 그 접두어가 있는 종류만 읽고 안내 항목은 만들지 않는다.
 * 전체 비교에서 한 종류의 목록을 못 읽으면 job 비교를 막지 않도록 안내 항목으로 보여준다
 */
export async function planExtras(ctx: ToolCtx, only?: ReadonlySet<string>): Promise<{ plugins: Entry<ExtraPayload>[]; nodes: Entry<ExtraPayload>[]; views: Entry<ExtraPayload>[]; info: Entry<ExtraPayload>[] }> {
  const want = (k: ExtraKind) => !only || [...only].some((x) => x.startsWith(EXTRA_PREFIX[k]));
  const notes: Entry<ExtraPayload>[] = [];
  const guard = async <T>(label: string, key: string, fn: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await fn();
    } catch (e) {
      if (only) throw e;
      notes.push(info(key, `${label} 비교`, `${label} 목록을 읽지 못함: ${(e as Error).message}`));
      return [];
    }
  };
  const read: { sets?: { origin: ComputerSet; dest: ComputerSet } } = {};
  const [plugins, nodes, views] = await Promise.all([
    want("plugin") ? guard("플러그인", "plugins", () => planPlugins(ctx, only)) : [],
    want("node") || !only
      ? guard("노드", "nodes", async () => {
          const [origin, dest, creds] = await Promise.all([computers(ctx.origin), computers(ctx.dest), credentialIdsOf(ctx.dest)]);
          read.sets = { origin, dest };
          return want("node") ? planNodes(ctx, read.sets, creds, only) : [];
        })
      : [],
    want("view")
      ? guard("뷰", "views", async () => {
          const [origin, dest] = await Promise.all([listViews(ctx.origin), listViews(ctx.dest)]);
          return planConfigs(ctx, "view", { origin, dest }, only, () => true);
        })
      : [],
  ]);
  // 컷오버 점검(정보용): 양쪽 실행 중 빌드와 대상 재시작 필요 여부
  const s = read.sets;
  if (!only && s) {
    const { origin, dest } = ctx.sides();
    const o = running(s.origin);
    const d = running(s.dest);
    const restart = (await updateCenter(ctx.dest).catch(() => null))?.restartRequiredForCompletion === true;
    const fmt = (r: { busy: number; pipelines: number }) => `${r.busy}${r.pipelines ? ` (Pipeline ${r.pipelines})` : ""}`;
    const idle = o.busy + o.pipelines + d.busy + d.pipelines === 0;
    const text = [`실행 중 빌드 ${origin} ${fmt(o)} · ${dest} ${fmt(d)}`, restart ? "대상 재시작 필요(플러그인 설치 반영)" : ""].filter(Boolean).join(" · ");
    notes.push(
      info("cutover", "컷오버 점검", `컷오버 점검: ${text} (정보용, 동기화 대상 아님)`, idle && !restart ? [] : [{ field: "실행 중 빌드", from: fmt(o), to: fmt(d) }], idle && !restart ? "same" : "different"),
    );
  }
  return { plugins, nodes, views, info: notes };
}
