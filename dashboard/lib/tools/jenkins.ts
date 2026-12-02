import { eachEntry, type Entry } from "../context";
import { pairByKey, statusOf } from "../diff-core";
import { mapLimit } from "../gitlab";
import type { Change, DiffItem } from "../types";
import type { ToolCtx, ToolModule } from "./context";
import type { ToolHttp } from "./http";
import { credentialIds, FOLDER_CLASS, firstDiff, jobPrefix, keepDestCredentials, maskSecretLine, normalizeConfig } from "./jenkins-xml";

/**
 * Jenkins job·폴더의 config.xml 비교·동기화.
 * - 폴더는 하위까지 따라가고, 멀티브랜치·조직 폴더는 설정만 맞춘다(하위 job은 Jenkins가 스캔으로 만든다)
 * - 사용자·API 토큰·자격증명 저장소는 옮기지 않는다. 폴더·멀티브랜치의 자격증명 저장소는 비교에서 빼고 쓸 때 대상 것을 유지한다
 * - 대상에만 있는 job은 건드리지 않는다
 */

type Item = { path: string; cls: string };
type Payload = { path: string; cls: string; originXml: string };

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
const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const shortClass = (cls: string) => cls.slice(cls.lastIndexOf(".") + 1);

const ancestors = (path: string) => {
  const out: string[] = [];
  for (let p = parentOf(path); p; p = parentOf(p)) out.push(p);
  return out;
};

async function plan(ctx: ToolCtx, only?: ReadonlySet<string>): Promise<Entry<Payload>[]> {
  const [origin, dest] = await Promise.all([listItems(ctx.origin), listItems(ctx.dest)]);
  const originCls = new Map(origin.map((i) => [i.path, i.cls]));
  const destCls = new Map(dest.map((i) => [i.path, i.cls]));
  const pairs = pairByKey(origin, dest, (i) => i.path).filter((p) => !only || only.has(keyOf(p.key)));
  return mapLimit(pairs, PARALLEL, async (p): Promise<Entry<Payload>> => {
    const cls = (p.origin ?? p.dest)!.cls;
    // scopeRel은 화면에서 Jenkins 폴더 주소로 여는 데 쓴다
    const base = {
      key: keyOf(p.key),
      scope: parentOf(p.key),
      scopeRel: jobPrefix(parentOf(p.key)).slice(1),
      title: nameOf(p.key) + (cls === FOLDER_CLASS ? "/" : ""),
    };
    const payload: Payload = { path: p.key, cls, originXml: "" };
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
    if (!p.dest && ancestors(p.key).some((a) => !destCls.has(a))) notes.push("상위 폴더도 함께 만듦");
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

/** 대상에 상위 폴더가 없으면 위에서부터 원본 폴더 설정(자격증명 제외)으로 만든다 */
async function ensureFolder(ctx: ToolCtx, path: string, known: Set<string>) {
  if (!path || known.has(path)) return;
  if (await ctx.dest.request("GET", `${jobPrefix(path)}/api/json?tree=name`, { allow404: true })) {
    known.add(path);
    return;
  }
  await ensureFolder(ctx, parentOf(path), known);
  const xml = (await ctx.origin.text(`${jobPrefix(path)}/config.xml`))!;
  await ctx.dest.request("POST", `${jobPrefix(parentOf(path))}/createItem?name=${encodeURIComponent(nameOf(path))}`, {
    body: keepDestCredentials(xml, undefined),
    headers: XML,
  });
  known.add(path);
}

async function apply(ctx: ToolCtx, entries: Entry<Payload>[]) {
  // 폴더를 먼저 만들도록 얕은 경로부터 쓴다
  const sorted = [...entries].sort((a, b) => a.payload.path.split("/").length - b.payload.path.split("/").length);
  const known = new Set<string>();
  return eachEntry(sorted, async ({ item, payload: p }) => {
    // 실행 직전 대상 설정을 다시 읽어 그 사이 생긴 자격증명도 유지한다. 원본 자격증명 저장소는 보내지 않는다
    const current = await ctx.dest.text(`${jobPrefix(p.path)}/config.xml`, true);
    const body = keepDestCredentials(p.originXml, current ?? undefined);
    if (current === null) {
      await ensureFolder(ctx, parentOf(p.path), known);
      await ctx.dest.request("POST", `${jobPrefix(parentOf(p.path))}/createItem?name=${encodeURIComponent(nameOf(p.path))}`, {
        body,
        headers: XML,
      });
      known.add(p.path);
      return item.status === "missing" ? "생성" : "다시 생성";
    }
    await ctx.dest.request("POST", `${jobPrefix(p.path)}/config.xml`, { body, headers: XML });
    return "설정 갱신";
  });
}

export const jenkins: ToolModule<Payload> = { plan, apply };

/** 설정 화면의 연결 테스트 */
export async function testJenkins(http: ToolHttp) {
  const res = (await http.request("GET", "/whoAmI/api/json", { headers: { Accept: "application/json" } }))!;
  const who = (await res.json()) as { name?: string; authenticated?: boolean; anonymous?: boolean };
  const version = res.headers.get("x-jenkins") ?? undefined;
  const warnings: string[] = [];
  if (!who.authenticated || who.anonymous || who.name === "anonymous") warnings.push("익명으로 접속됨: 계정·API 토큰을 확인하세요.");
  return { version, username: who.name, warnings };
}
