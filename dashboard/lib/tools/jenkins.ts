import { eachEntry, STOPPED, type Entry } from "../context";
import { pairByKey, statusOf } from "../diff-core";
import { mapLimit } from "../gitlab";
import { reportRun } from "../lanes";
import type { Change, DiffItem, SyncResult } from "../types";
import type { ToolCtx, ToolModule } from "./context";
import { stopOnAuthError, type ToolHttp } from "./http";
import { applyExtra, planExtras, type ExtraPayload } from "./jenkins-extra";
import { credentialIds, FOLDER_CLASS, firstDiff, jobPrefix, keepDestCredentials, maskSecretLine, normalizeConfig } from "./jenkins-xml";

/**
 * Jenkins job·폴더의 config.xml 비교·동기화.
 * - 폴더는 하위까지 따라가고, 멀티브랜치·조직 폴더는 설정만 맞춘다(하위 job은 Jenkins가 스캔으로 만든다)
 * - 사용자·API 토큰·자격증명 저장소는 옮기지 않는다. 폴더·멀티브랜치의 자격증명 저장소는 비교에서 빼고 쓸 때 대상 것을 유지한다
 * - 대상에만 있는 job은 건드리지 않는다
 * - 플러그인·노드·최상위 뷰와 컷오버 점검 안내는 jenkins-extra.ts. 비교·쓰기 순서는 플러그인 → 노드 → 폴더·job(얕은 깊이부터) → 뷰
 */

type Item = { path: string; cls: string };
/**
 * planned: 비교 때 본 정규화 설정. 쓰기 직전에 다시 읽어 그 사이 바뀌었으면 쓰지 않는다
 * newParents: 비교 때 대상에 없던 상위 폴더 키(쓰면 함께 만든다)
 */
type JobPayload = { path: string; cls: string; originXml: string; planned?: { o: string; d?: string }; newParents?: string[] };
type Payload = JobPayload | ExtraPayload;
const isJob = (e: Entry<Payload>): e is Entry<JobPayload> => !("kind" in e.payload);

const PARALLEL = 6;
// Tomcat 은 질의 문자열의 대괄호를 그대로 받지 않는다(400) → 인코딩해서 보낸다
const TREE = encodeURIComponent("jobs[name]");
const XML = { "Content-Type": "application/xml; charset=utf-8" };

async function listItems(http: ToolHttp, parent = ""): Promise<Item[]> {
  const res = await http.json<{ jobs?: { name: string; _class: string }[] }>(`${jobPrefix(parent)}/api/json?tree=${TREE}`);
  const out: Item[] = [];
  const folders: string[] = [];
  for (const j of res.jobs ?? []) {
    const path = parent ? `${parent}/${j.name}` : j.name;
    out.push({ path, cls: j._class });
    if (j._class === FOLDER_CLASS) folders.push(path);
  }
  for (const children of await mapLimit(folders, PARALLEL, (f) => listItems(http, f))) out.push(...children);
  return out;
}

const keyOf = (path: string) => `job:${path}`;

/**
 * 고른 job과 그 상위 폴더만 읽는다(선택 동기화가 폴더 전체를 재귀로 읽지 않게). 없는 경로는 빠진다
 */
async function listOnly(http: ToolHttp, paths: string[]): Promise<Item[]> {
  const all = new Set<string>();
  for (const p of paths) for (const a of [p, ...ancestors(p)]) all.add(a);
  const found = await mapLimit([...all], PARALLEL, async (path): Promise<Item | null> => {
    const res = await http.request("GET", `${jobPrefix(path)}/api/json?tree=_class`, { allow404: true, headers: { Accept: "application/json" } });
    return res ? { path, cls: ((await res.json()) as { _class: string })._class } : null;
  });
  return found.filter((i): i is Item => !!i);
}
const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const shortClass = (cls: string) => cls.slice(cls.lastIndexOf(".") + 1);

const ancestors = (path: string) => {
  const out: string[] = [];
  for (let p = parentOf(path); p; p = parentOf(p)) out.push(p);
  return out;
};

/**
 * 실행기가 전체·자동 동기화 상한을 앞에서부터 자르므로, 쓰기 순서(플러그인 → 노드 → job → 뷰)대로 돌려준다.
 * 선택 동기화(only)는 고른 키의 종류만 읽는다
 */
async function plan(ctx: ToolCtx, only?: ReadonlySet<string>): Promise<Entry<Payload>[]> {
  const jobsWanted = !only || [...only].some((k) => k.startsWith("job:"));
  const [jobs, extra] = await Promise.all([jobsWanted ? planJobs(ctx, only) : Promise.resolve([]), planExtras(ctx, only)]);
  return [...extra.info, ...extra.plugins, ...extra.nodes, ...jobs, ...extra.views];
}

async function planJobs(ctx: ToolCtx, only?: ReadonlySet<string>): Promise<Entry<JobPayload>[]> {
  const onlyPaths = only ? [...only].filter((k) => k.startsWith("job:")).map((k) => k.slice("job:".length)) : null;
  const list = (http: ToolHttp) => (onlyPaths ? listOnly(http, onlyPaths) : listItems(http));
  const [origin, dest] = await Promise.all([list(ctx.origin), list(ctx.dest)]);
  const originCls = new Map(origin.map((i) => [i.path, i.cls]));
  const destCls = new Map(dest.map((i) => [i.path, i.cls]));
  const pairs = pairByKey(origin, dest, (i) => i.path).filter((p) => !only || only.has(keyOf(p.key)));
  return mapLimit(pairs, PARALLEL, async (p): Promise<Entry<JobPayload>> => {
    const cls = (p.origin ?? p.dest)!.cls;
    // scopeRel은 화면에서 Jenkins 폴더 주소로 여는 데 쓴다
    const base = {
      key: keyOf(p.key),
      scope: parentOf(p.key),
      scopeRel: jobPrefix(parentOf(p.key)).slice(1),
      title: nameOf(p.key) + (cls === FOLDER_CLASS ? "/" : ""),
      type: shortClass(cls),
    };
    const payload: JobPayload = { path: p.key, cls, originXml: "" };
    if (!p.origin) return { item: { ...base, status: "extra", changes: [], syncable: false, note: shortClass(cls) }, payload };
    let originXml: string;
    let destXml: string | null;
    try {
      [originXml, destXml] = await Promise.all([
        ctx.origin.text(`${jobPrefix(p.key)}/config.xml`) as Promise<string>,
        p.dest ? ctx.dest.text(`${jobPrefix(p.key)}/config.xml`, true) : Promise.resolve(null),
      ]);
    } catch (e) {
      // 한 항목을 못 읽었다고 전체 비교를 멈추지 않는다(목록과 읽기 사이에 지워졌거나 권한 없음)
      const item: DiffItem = { ...base, status: p.dest ? "different" : "missing", changes: [], syncable: false, note: `config.xml 을 읽지 못함: ${(e as Error).message}` };
      return { item, payload };
    }
    payload.originXml = originXml;
    const o = normalizeConfig(originXml);
    const d = destXml === null ? undefined : normalizeConfig(destXml);
    payload.planned = { o, d };
    const changes: Change[] = [];
    const notes = [shortClass(cls)];
    let syncable = true;
    if (p.dest && p.dest.cls !== cls) {
      syncable = false;
      notes[0] = `유형이 다름: ${shortClass(cls)} ↔ ${shortClass(p.dest.cls)} (대상에서 지우고 다시 동기화하거나 수동 처리)`;
    }
    // 대상의 상위 항목이 원본과 다른 유형(예: 폴더 자리에 job)이면 그 아래에는 만들 수 없다
    const badParent = ancestors(p.key).find((a) => destCls.has(a) && destCls.get(a) !== originCls.get(a));
    if (badParent) {
      syncable = false;
      notes.push(`대상의 상위 '${badParent}' 유형이 달라 만들 수 없음`);
    }
    if (d !== undefined) {
      const diff = firstDiff(o, d);
      if (diff) changes.push({ field: `config.xml ${diff.line}행`, from: maskSecretLine(diff.from), to: maskSecretLine(diff.to) });
    } else if (p.dest) {
      syncable = false;
      notes.push("대상 config.xml 을 읽지 못함(권한 확인)");
    }
    if (!p.dest) {
      payload.newParents = ancestors(p.key).filter((a) => !destCls.has(a)).map(keyOf);
      if (payload.newParents.length) notes.push("상위 폴더도 함께 만듦");
    }
    // 자격증명은 옮기지 않으므로, 대상에서 따로 등록해야 할 ID를 알려준다
    const lacking = credentialIds(originXml).filter((id) => !credentialIds(destXml ?? "").includes(id));
    if (lacking.length) notes.push(`대상에 없는 폴더 자격증명 ID: ${lacking.join(", ")} (대상에서 직접 등록)`);
    const item: DiffItem = {
      ...base,
      status: statusOf({ origin: p.origin, dest: p.dest }, changes),
      changes,
      syncable,
      note: notes.join(" · "),
    };
    return { item, payload, snap: { origin: { config: o }, dest: d === undefined ? undefined : { config: d } } };
  });
}

/**
 * 대상에 상위 폴더가 없으면 위에서부터 원본 폴더 설정(자격증명 제외)으로 만든다.
 * 비교 때 대상에 없던 폴더(newParents)만 만든다. 비교 때 있던 폴더가 그 사이 지워졌으면 사람이 지운 것일 수 있어 다시 만들지 않고 실패한다.
 * 같은 깊이의 job을 동시에 쓰므로, 같은 폴더를 두 번 만들지 않게 확인·생성 작업(Promise)을 known으로 함께 쓴다
 */
function ensureFolder(ctx: ToolCtx, path: string, known: Map<string, Promise<void>>, newParents: ReadonlySet<string>): Promise<void> {
  if (!path) return Promise.resolve();
  let task = known.get(path);
  if (!task) {
    task = createFolder(ctx, path, known, newParents);
    known.set(path, task);
    // 실패하면 기억하지 않는다(다음 항목이 다시 시도한다)
    task.catch(() => known.get(path) === task && known.delete(path));
  }
  return task;
}

async function createFolder(ctx: ToolCtx, path: string, known: Map<string, Promise<void>>, newParents: ReadonlySet<string>) {
  if (await ctx.dest.request("GET", `${jobPrefix(path)}/api/json?tree=name`, { allow404: true })) return;
  if (!newParents.has(keyOf(path))) throw new Error(`비교 이후 대상에서 상위 폴더 '${path}'가 사라져 쓰지 않음(다시 비교 후 실행)`);
  await ensureFolder(ctx, parentOf(path), known, newParents);
  const xml = (await ctx.origin.text(`${jobPrefix(path)}/config.xml`))!;
  await ctx.dest.request("POST", `${jobPrefix(parentOf(path))}/createItem?name=${encodeURIComponent(nameOf(path))}`, {
    body: keepDestCredentials(xml, undefined),
    headers: XML,
  });
  // 함께 만든 폴더도 기준선을 남긴다(없으면 대상이 다시 직렬화한 형식 차이 때문에 다음 비교부터 "기준선 없음" 충돌로 남는다)
  const written = await ctx.dest.text(`${jobPrefix(path)}/config.xml`, true);
  if (written !== null) ctx.extraAfter.push({ key: keyOf(path), after: { origin: { config: normalizeConfig(xml) }, dest: { config: normalizeConfig(written) } } });
}

/** 같은 깊이 안에서 동시에 쓰는 job 수 */
const WRITE_PARALLEL = 3;

async function apply(ctx: ToolCtx, entries: Entry<Payload>[]) {
  const known = new Map<string, Promise<void>>();
  // 이번 실행에서 쓰지 못한 항목(경로 → 사유). 그 아래 항목이 ensureFolder로 폴더를 만들어 폴더의 쓰기 직전 확인을 우회하지 않게 한다
  const failed = new Map<string, string>();
  const writeJob = async (entry: Entry<JobPayload>) => {
    const { item, payload: p } = entry;
    reportRun(0, item.scope ? `${item.scope} · ${item.title}` : item.title, item.key);
    const badParent = ancestors(p.path).find((a) => failed.has(a));
    if (badParent) throw new Error(`상위 폴더 '${badParent}'를 쓰지 못해 쓰지 않음: ${failed.get(badParent)}`);
    // 비교와 쓰기 사이(차례 대기·앞 항목 처리 시간)에 바뀐 항목은 쓰지 않는다. 다음 비교에서 다시 판단한다
    const [originNow, current] = await Promise.all([
      ctx.origin.text(`${jobPrefix(p.path)}/config.xml`, true),
      ctx.dest.text(`${jobPrefix(p.path)}/config.xml`, true),
    ]);
    if (originNow === null || normalizeConfig(originNow) !== p.planned?.o) throw new Error("비교 이후 원본이 바뀌어 쓰지 않음(다시 비교 후 실행)");
    if (item.status === "missing" && current !== null) throw new Error("비교 이후 대상에 생겨 쓰지 않음(다시 비교 후 실행)");
    if (item.status === "different" && (current === null || normalizeConfig(current) !== p.planned?.d)) {
      throw new Error("비교 이후 대상이 바뀌었거나 사라져 쓰지 않음(다시 비교 후 실행)");
    }
    // 대상의 자격증명 저장소는 유지하고 원본 자격증명 저장소는 보내지 않는다
    const body = keepDestCredentials(p.originXml, current ?? undefined);
    let action: string;
    if (current === null) {
      await ensureFolder(ctx, parentOf(p.path), known, new Set(p.newParents ?? []));
      await ctx.dest.request("POST", `${jobPrefix(parentOf(p.path))}/createItem?name=${encodeURIComponent(nameOf(p.path))}`, {
        body,
        headers: XML,
      });
      known.set(p.path, Promise.resolve());
      action = "생성";
    } else {
      await ctx.dest.request("POST", `${jobPrefix(p.path)}/config.xml`, { body, headers: XML });
      action = "설정 갱신";
    }
    // 쓴 직후 대상을 다시 읽어 기준선으로 남길 값을 만든다(2.580은 받은 설정을 다시 직렬화하므로 쓴 글자와 다르다)
    const written = await ctx.dest.text(`${jobPrefix(p.path)}/config.xml`, true);
    if (written !== null) entry.after = { origin: { config: p.planned.o }, dest: { config: normalizeConfig(written) } };
    return action;
  };
  // 403은 같은 범위(job은 최상위 폴더, 그 밖은 플러그인·노드·뷰 종류별)의 남은 항목만 막는다(401은 실행 전체)
  const write = stopOnAuthError(
    (e: Entry<Payload>) => (isJob(e) ? writeJob(e) : applyExtra(ctx, e as Entry<ExtraPayload>)),
    (e) => (isJob(e) ? e.payload.path.split("/")[0] : `${(e.payload as ExtraPayload).kind}:`),
  );
  const results = new Map<Entry<Payload>, SyncResult[]>();
  const onEach = () => ctx.run && ctx.run.progress++;
  // 플러그인·노드·뷰는 한 건씩 차례로 쓴다(플러그인은 설치 작업 결과를 기다린다)
  const inOrder = async (kind: ExtraPayload["kind"]) => {
    for (const e of entries.filter((x) => !isJob(x) && (x.payload as ExtraPayload).kind === kind)) results.set(e, await eachEntry([e], write, onEach));
  };
  // job 설정이 플러그인 클래스를 쓰므로 플러그인을 먼저, 뷰는 job 이름을 담으므로 job 다음에 쓴다
  await inOrder("plugin");
  await inOrder("node");
  // 폴더를 먼저 만들도록 얕은 깊이부터 차례로 쓰고, 같은 깊이 안에서는 WRITE_PARALLEL개씩 동시에 쓴다.
  // 항목마다 eachEntry를 따로 불러 중지 스위치·시간 예산·실패 처리는 항목 단위로 그대로 둔다. 결과는 입력 순서로 돌려준다
  const jobs = entries.filter(isJob);
  const depth = (e: Entry<JobPayload>) => e.payload.path.split("/").length;
  for (const d of [...new Set(jobs.map(depth))].sort((a, b) => a - b)) {
    const level = jobs.filter((e) => depth(e) === d);
    const done = await mapLimit(level, WRITE_PARALLEL, (e) => eachEntry<Payload>([e], write, onEach));
    level.forEach((e, i) => {
      results.set(e, done[i]);
      // 얕은 깊이부터 쓰므로 하위 항목을 쓰기 전에 상위 실패가 기록된다(중단은 실패가 아니라 세지 않는다)
      for (const r of done[i]) if (!r.ok && r.action !== STOPPED) failed.set(e.payload.path, r.message ?? r.action);
    });
  }
  await inOrder("view");
  return entries.flatMap((e) => results.get(e) ?? []);
}

export const jenkins: ToolModule<Payload> = { plan, apply, createsWith: (p) => ("kind" in p ? [] : (p.newParents ?? [])) };

/** 설정 화면의 연결 테스트 */
export async function testJenkins(http: ToolHttp) {
  const res = (await http.request("GET", "/whoAmI/api/json", { headers: { Accept: "application/json" } }))!;
  const who = (await res.json()) as { name?: string; authenticated?: boolean; anonymous?: boolean };
  const version = res.headers.get("x-jenkins") ?? undefined;
  const warnings: string[] = [];
  if (!who.authenticated || who.anonymous || who.name === "anonymous") warnings.push("익명으로 접속됨: 계정·API 토큰을 확인하세요.");
  return { version, username: who.name, warnings };
}
