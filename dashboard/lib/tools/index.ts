import { createHash } from "node:crypto";
import { getBaseline, setBaselines, type Baseline } from "../baseline";
import { conflictReason, hashSnap, type Snap } from "../conflict";
import { loadConfig, type Config } from "../config";
import { STOPPED, UserError, type Entry } from "../context";
import { appendHistory, markWrite } from "../history";
import { isStopped, runInLane, setBudget, setPhase } from "../lanes";
import { syncStatus } from "../status";
import { TOOLS, type DiffItem, type Direction, type HistoryEntry, type SyncResult, type Tool } from "../types";
import { ToolCtx, type ToolModule } from "./context";
import { jenkins } from "./jenkins";
import { nexus } from "./nexus";

/**
 * Jenkins·Nexus 실행기. GitLab 종류(kinds/index.ts)와 같은 규칙을 따른다.
 * - 서버 전체에서 한 번에 하나만 실행(GitLab 동기화와 같은 잠금)
 * - syncEnabled 가 꺼져 있으면 쓰지 않음, 충돌 항목은 keys 로 직접 고른 경우에만 덮어씀
 * - 기준선 키: 도구|쌍 이름|항목 키 (저장 파일은 도구별 baseline-<도구>.json)
 * - 기준선 쌍 규칙: 마지막으로 맞춘 뒤(또는 기준선을 잡은 뒤) 양쪽 값이 그대로면 형식이 달라도 맞춰진 상태로 본다.
 *   Jenkins 2.580 은 받은 config.xml 을 다시 직렬화해 저장하므로 원본과 글자가 같아질 수 없다.
 * - 기준선이 없는 "다름"은 어느 쪽이 바뀐 것인지 알 수 없어 충돌로 둔다(자동·전체 동기화에서 빠짐).
 *   이관 직후 형식 차이뿐이면 "현재 상태를 기준선으로"(adoptBaseline)로 잡는다.
 */
const MODULES = { jenkins, nexus } as unknown as Record<Tool, ToolModule<unknown>>;

export function isTool(v: unknown): v is Tool {
  return TOOLS.includes(v as Tool);
}

/** expectName을 주면 번호가 가리키는 연결 이름이 같은지 확인한다(다른 탭에서 연결 순서를 바꾼 직후 엉뚱한 환경에 쓰지 않게) */
export function makeToolCtx(cfg: Config, tool: Tool, pairIndex: number, direction: Direction, expectName?: string): ToolCtx {
  const pair = cfg[tool][pairIndex];
  if (!pair) throw new UserError(`${tool} 연결이 없습니다. 설정 화면에서 추가하세요.`);
  if (expectName !== undefined && pair.name !== expectName) {
    throw new UserError(`연결 목록이 바뀌었습니다(${pairIndex}번은 '${pair.name}'). 화면을 새로 고친 뒤 다시 실행하세요.`);
  }
  return new ToolCtx(cfg, tool, direction, pair);
}

const baselineKey = (ctx: ToolCtx, key: string) => `${ctx.tool}|${ctx.pair.name}|${key}`;

/**
 * 기준선에 남길 값. Jenkins 설정은 해시로 줄이고, Nexus 체크섬은 이미 해시라 그대로 둔다
 * (수십만 건을 다시 해시하는 동안 이벤트 루프가 수 초씩 멈춰 다른 구역 요청이 밀리지 않게)
 */
const toSnap = (tool: Tool, fields: Record<string, unknown>): Snap =>
  tool === "nexus" ? Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v ?? "")])) : hashSnap(fields);

function snapshot(ctx: ToolCtx, e: Entry<unknown>): Baseline | undefined {
  if (!e.snap?.dest) return undefined;
  const { origin, dest } = ctx.sides();
  return { [origin]: toSnap(ctx.tool, e.snap.origin), [dest]: toSnap(ctx.tool, e.snap.dest) };
}

const sameSnap = (a: Snap | undefined, b: Snap | undefined) => {
  if (!a || !b) return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

/** 큰 목록을 처리하는 동안 다른 요청(다른 구역·상태 폴링)이 끼어들 틈을 준다 */
const YIELD_EVERY = 2000;
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));

export const NO_BASELINE = "기준선 없음";

/** 쓰면 함께 다시 만들게 되는 "대상에서 삭제됨" 상위 항목 키. 그 상위를 keys 로 함께 고른 경우에만 쓴다 */
const deletedParents = new WeakMap<Entry<unknown>, string[]>();

async function plan(ctx: ToolCtx, only?: ReadonlySet<string>) {
  const observedAt = Date.now();
  const mod = MODULES[ctx.tool];
  const entries = await mod.plan(ctx, only);
  const { origin, dest } = ctx.sides();
  const fresh: [string, Baseline][] = [];
  let n = 0;
  for (const e of entries) {
    if (++n % YIELD_EVERY === 0) await yieldLoop();
    const key = baselineKey(ctx, e.item.key);
    const base = getBaseline(key, ctx.tool);
    if (e.item.status === "missing") {
      // 맞춘 적이 있는데 대상에 없으면 대상에서 지운 것이다. 다시 만들지 않도록 충돌로 둔다
      if (base?.[dest]) e.item.conflict = "대상에서 삭제됨(마지막 동기화 이후): 동기화하면 다시 생김";
      // 대상에서 지운 상위 폴더 아래의 새 항목도 쓰면 그 폴더를 다시 만들게 되므로 같은 충돌로 둔다
      const parents = (mod.createsWith?.(e.payload) ?? []).filter((k) => getBaseline(baselineKey(ctx, k), ctx.tool)?.[dest]);
      if (parents.length) {
        deletedParents.set(e, parents);
        e.item.conflict ??= `상위 '${parents[0].replace(/^job:/, "")}'이(가) 대상에서 삭제됨(마지막 동기화 이후): 동기화하면 다시 생김(그 폴더를 함께 골라야 씀)`;
      }
      continue;
    }
    const snap = snapshot(ctx, e);
    if (!snap) continue;
    if (e.item.status === "same") {
      fresh.push([key, snap]);
    } else if (e.item.status === "different") {
      if (sameSnap(base?.[origin], snap[origin]) && sameSnap(base?.[dest], snap[dest])) {
        Object.assign(e.item, { status: "same", changes: [], note: [e.item.note, "형식 차이만(마지막 동기화 상태 그대로)"].filter(Boolean).join(" · ") });
      } else if (!base) {
        e.item.conflict = `${NO_BASELINE}: 어느 쪽이 바뀌었는지 알 수 없음. 확인 후 직접 선택하거나, 이관 직후 형식 차이뿐이면 "현재 상태를 기준선으로" 실행`;
      } else {
        const reason = conflictReason(snap[origin]!, snap[dest]!, base[origin], base[dest]);
        if (reason) e.item.conflict = reason;
      }
    }
  }
  setBaselines(fresh, ctx.tool, observedAt);
  return entries;
}

const laneKey = (ctx: ToolCtx) => `${ctx.tool}|${ctx.dest.url}`;

/**
 * 양쪽에 다 있는 항목의 지금 상태를 "맞춰진 상태"로 기준선에 남긴다(원격에는 쓰지 않는다).
 * 백업·복원 직후, 차이가 형식(플러그인 직렬화 등)뿐일 때 쓴다. 그 사이 원본에서 바뀐 내용이 있으면 그것도 맞춘 것으로 보게 되므로 차이를 먼저 확인한다.
 * 같은 대상에 쓰는 동기화와 겹치지 않게 같은 차례(구역 키) 안에서 돈다.
 */
export function adoptBaseline(ctx: ToolCtx, keys?: string[]): Promise<{ adopted: number }> {
  return runInLane(ctx.tool, laneKey(ctx), { kind: ctx.tool, group: ctx.pair.name, direction: ctx.direction, trigger: "manual" }, async () => {
    const observedAt = Date.now();
    const wanted = keys ? new Set(keys) : undefined;
    const updates: [string, Baseline][] = [];
    for (const e of await MODULES[ctx.tool].plan(ctx, wanted)) {
      if (wanted && !wanted.has(e.item.key)) continue;
      const snap = snapshot(ctx, e);
      if (snap) updates.push([baselineKey(ctx, e.item.key), snap]);
    }
    setBaselines(updates, ctx.tool, observedAt);
    // 화면에 저장된 옛 비교(기준선 없음 충돌)가 남지 않게 다시 비교하라고 알린다(다른 탭·새로고침 포함)
    markWrite(ctx.tool);
    return { adopted: updates.length };
  });
}

/**
 * Nexus 전체 동기화 직후의 비교 결과: 실행 시작 때 읽은 목록에 이번에 쓴 결과(성공 = 동일)를 반영한 것.
 * 동기화가 끝나면 화면이 바로 다시 비교하는데, 수십만 건 목록(3.18은 페이지당 10건, 측면당 약 16분)을 또 읽지 않게 한다.
 * 실행이 끝난 뒤 같은 도구의 다른 실행이 없었고(완료 횟수 그대로) AFTER_SYNC_TTL_MS 안인 첫 비교 요청 한 번에만 쓴다.
 * 그다음 비교(다시 비교 버튼 등)는 목록을 새로 읽는다. 쓰기 직전 재확인·기준선은 이와 관계없이 그대로다.
 */
const AFTER_SYNC_TTL_MS = 2 * 60_000;
/** at: 넘길 결과를 만든 시각(만료 판단), listedAt: 그 결과의 목록을 실제로 읽은 시각(화면의 비교 시각) */
type AfterSync = { done: number; at: number; listedAt: string; items: DiffItem[] };
const ga = globalThis as typeof globalThis & { __dxToolAfterSync?: Map<string, AfterSync> };
const afterSync = (ga.__dxToolAfterSync ??= new Map());
/**
 * 연결 설정(주소·계정·토큰·저장소 목록·docker 레지스트리 주소)이 바뀌면 다른 키가 되어 옛 결과를 쓰지 않는다(설정 저장 직후 첫 비교 포함).
 * 토큰 원문이 키(메모리의 Map 키)에 남지 않게 설정 전체를 해시한 지문을 쓴다
 */
const viewKey = (ctx: ToolCtx) => {
  const { source, target, repositories, dockerRegistries, proxyCopies } = ctx.pair;
  const print = createHash("sha256").update(JSON.stringify([source, target, repositories, dockerRegistries ?? [], proxyCopies ?? []])).digest("hex");
  return `${ctx.tool}|${ctx.pair.name}|${ctx.direction}|${print}`;
};

function keepAfterSync(ctx: ToolCtx, planned: Entry<unknown>[], ok: ReadonlySet<string>, listedAt: string) {
  const key = viewKey(ctx);
  const items = planned.map((e): DiffItem => (ok.has(e.item.key) ? { ...e.item, status: "same", changes: [], conflict: undefined, note: undefined } : e.item));
  // 이 실행이 끝날 때 완료 횟수가 하나 오른다(lib/lanes.ts). 그 값 그대로일 때만 쓴다
  const saved: AfterSync = { done: (syncStatus.done[ctx.tool] ?? 0) + 1, at: Date.now(), listedAt, items };
  afterSync.set(key, saved);
  // 아무도 비교하지 않으면 큰 목록을 붙잡고 있지 않게 지운다
  setTimeout(() => afterSync.get(key) === saved && afterSync.delete(key), AFTER_SYNC_TTL_MS).unref?.();
}

/** 비교 결과와 그 목록을 읽은 시각(at). 동기화 직후 넘겨받은 결과는 실행이 목록을 읽은 시각이다 */
export async function runToolDiff(ctx: ToolCtx): Promise<{ at: string; items: DiffItem[] }> {
  const key = viewKey(ctx);
  const saved = afterSync.get(key);
  if (saved) {
    afterSync.delete(key);
    if (saved.done === (syncStatus.done[ctx.tool] ?? 0) && Date.now() - saved.at < AFTER_SYNC_TTL_MS) return { at: saved.listedAt, items: saved.items };
  }
  const at = new Date().toISOString();
  return { at, items: (await plan(ctx)).map((e) => e.item) };
}

const writable = (i: DiffItem) => i.syncable && (i.status === "missing" || i.status === "different");

const envInt = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

/**
 * 실행 한 번의 쓰기 상한(전체·자동 동기화). 건수와 시간 중 먼저 닿는 쪽에서 멈추고, 나머지는 다음 실행(자동이면 다음 주기)에 이어서 한다.
 * 고른 항목(keys) 실행에는 건수 상한을 적용하지 않는다(시간 예산은 적용).
 * Nexus는 실행마다 목록 전체를 다시 읽으므로(3.18은 페이지당 10건) 건수를 크게, 시간으로 끊는다.
 */
export const MAX_ITEMS_PER_RUN: Record<Tool, number> = {
  jenkins: envInt("DX_JENKINS_MAX_ITEMS", 300),
  nexus: envInt("DX_NEXUS_MAX_ITEMS", 20000),
};
export const MAX_MINUTES_PER_RUN: Record<Tool, number> = {
  jenkins: envInt("DX_JENKINS_MAX_MINUTES", 20),
  nexus: envInt("DX_NEXUS_MAX_MINUTES", 30),
};

/** 동기화를 실행하고 이력에 남길 내용을 돌려준다(기록은 호출자가 한다) */
export function executeTool(ctx: ToolCtx, keys?: string[], trigger: "manual" | "auto" = "manual") {
  if (!ctx.cfg.options.syncEnabled) {
    throw new UserError("동기화가 꺼져 있습니다. 상단의 동기화 스위치를 켠 뒤 실행하세요.");
  }
  // 온프레미스(source)는 읽기 전용이 원칙이라, 역방향은 사람이 고른 항목만 쓴다
  if (ctx.direction === "reverse" && !keys?.length) {
    throw new UserError("역방향(온프레미스에 쓰기)은 항목을 직접 골라 선택 동기화로만 실행합니다.");
  }
  // 같은 대상 서버에 쓰는 실행만 차례로 돈다. 다른 구역(GitLab·다른 도구)과 다른 대상 서버의 연결 쌍은 기다리지 않는다
  return runInLane(
    ctx.tool,
    laneKey(ctx),
    { kind: ctx.tool, group: ctx.pair.name, direction: ctx.direction, trigger },
    async (run) => {
      ctx.run = run;
      const mod = MODULES[ctx.tool];
      const wanted = keys ? new Set(keys) : undefined;
      const summary = { direction: ctx.direction, mapping: { source: ctx.pair.name, target: ctx.pair.name }, kind: ctx.tool };
      let planned: Entry<unknown>[];
      const listedAt = new Date().toISOString();
      try {
        planned = await plan(ctx, wanted);
      } catch (e) {
        // 비교 도중 스위치를 꺼 목록 읽기가 끊겼으면 오류가 아니라 쓴 것 없는 중단으로 끝낸다
        if (!isStopped()) throw e;
        return { ...summary, total: 0, ok: 0, failed: 0, skipped: 0, stopped: 1, results: [{ key: "compare", title: "비교", ok: false, action: STOPPED, message: "비교 도중 동기화 스위치를 꺼 중지함" }] };
      }
      // 고른 항목이라도 "대상에서 삭제됨" 상위를 함께 고르지 않았으면 쓰지 않는다(상위를 다시 만들게 되므로)
      const parentsChosen = (e: Entry<unknown>) => (deletedParents.get(e) ?? []).every((k) => wanted!.has(k));
      const all = planned.filter((e) => writable(e.item) && (wanted ? wanted.has(e.item.key) && parentsChosen(e) : !e.item.conflict));
      const limit = wanted ? all.length : MAX_ITEMS_PER_RUN[ctx.tool];
      // 상한으로 잘린 뒤 쓰지 않는 항목에 기대는 항목(메타데이터)은 다음 실행으로 미룬다.
      // 선택 동기화의 planned 에는 고른 메타데이터 디렉터리(와 하위)의 고르지 않은 항목도 들어 있다(Nexus plan)
      const capped = all.slice(0, limit);
      const chosen = mod.hold ? mod.hold(capped, planned) : capped;
      // 선택 동기화에서 미룬 항목은 다음 실행이 없으므로 사유를 결과에 남긴다(건수 집계에는 넣지 않는다)
      const chosenSet = new Set(chosen);
      const held: SyncResult[] = wanted
        ? capped
            .filter((e) => !chosenSet.has(e))
            .map((e) => ({
              key: e.item.key,
              title: `${e.item.scope ? e.item.scope + " · " : ""}${e.item.title}`,
              ok: false,
              action: "건너뜀",
              message: "같은 디렉터리(하위 버전 포함)에 대상에 아직 없는 내용 파일이 있어 메타데이터를 미룸: 그 파일을 함께 고르거나 먼저 동기화",
            }))
        : [];
      setPhase(run, "write", chosen.length);
      setBudget(MAX_MINUTES_PER_RUN[ctx.tool]);
      const results = await mod.apply(ctx, chosen);
      const chosenKeys = new Set(chosen.map((e) => e.item.key));
      const ok = new Set(results.filter((r) => r.ok).map((r) => r.key));
      const stopped = results.filter((r) => r.action === STOPPED).length;
      // 확인: 모듈이 항목마다 쓴 직후 다시 읽은 상태(after)를 기준선으로 남긴다. 목록 전체를 다시 읽지 않는다.
      // 대상이 다시 직렬화해 글자가 달라도 이 쌍이 그대로인 동안은 맞춰진 상태로 본다(같은 항목을 매 회차 다시 쓰지 않게)
      setPhase(run, "verify", chosen.length);
      const updates: [string, Baseline][] = [];
      const { origin, dest } = ctx.sides();
      const afters = [...chosen.filter((e) => ok.has(e.item.key) && e.after).map((e) => ({ key: e.item.key, after: e.after! })), ...ctx.extraAfter];
      for (const { key, after } of afters) {
        updates.push([baselineKey(ctx, key), { [origin]: toSnap(ctx.tool, after.origin), [dest]: toSnap(ctx.tool, after.dest) }]);
      }
      setBaselines(updates, ctx.tool, run.startedAt ? Date.parse(run.startedAt) : Date.now());
      // 전체 목록으로 비교한 실행(Nexus 전체·자동 동기화)만 직후 비교에 결과를 넘긴다. 선택 동기화는 고른 항목만 읽었다
      // 성공이 없는 실행은 넘기지 않는다(다시 비교가 실행 시작 때 읽은 낡은 목록을 받지 않게)
      if (!wanted && ctx.tool === "nexus" && ok.size > 0) keepAfterSync(ctx, planned, ok, listedAt);
      return {
        direction: ctx.direction,
        mapping: { source: ctx.pair.name, target: ctx.pair.name },
        kind: ctx.tool,
        total: results.length,
        ok: ok.size,
        failed: results.filter((r) => !r.ok && r.action !== STOPPED).length,
        stopped: stopped || undefined,
        // 선택 동기화: 고른 것 중 쓰지 않은 항목(충돌·쓸 수 없음·미룬 메타데이터 포함). 자동으로 이어 쓰는 다음 실행이 없으므로 remaining 에 넣지 않는다
        skipped: wanted ? Math.max(0, wanted.size - chosen.length) : 0,
        // 건수 상한·시간 예산·스위치 끄기로 이번에 쓰지 못하고 다음 실행으로 넘긴 항목(전체·자동은 미룬 메타데이터 포함)
        // 모듈이 덧붙인 결과(Nexus 메타데이터 재빌드 태스크)는 고른 항목이 아니므로 세지 않는다
        remaining: (wanted ? chosen.length : all.length) - (results.filter((r) => chosenKeys.has(r.key)).length - stopped),
        results: [...results, ...held],
      };
    },
    () => {
      if (!loadConfig().options.syncEnabled) throw new UserError("대기하는 동안 동기화가 꺼져 실행하지 않았습니다.");
    },
  );
}

export async function runToolSync(ctx: ToolCtx, keys?: string[]): Promise<HistoryEntry> {
  return appendHistory(await executeTool(ctx, keys));
}
