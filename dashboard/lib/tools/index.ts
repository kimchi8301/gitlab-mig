import { getBaseline, setBaselines, type Baseline } from "../baseline";
import { conflictReason, hashSnap, type Snap } from "../conflict";
import { loadConfig, type Config } from "../config";
import { UserError, type Entry } from "../context";
import { appendHistory } from "../history";
import { serialized } from "../kinds";
import { syncStatus, type SyncPhase } from "../status";
import { TOOLS, type DiffItem, type Direction, type HistoryEntry, type Tool } from "../types";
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

function snapshot(ctx: ToolCtx, e: Entry<unknown>): Baseline | undefined {
  if (!e.snap?.dest) return undefined;
  const { origin, dest } = ctx.sides();
  return { [origin]: hashSnap(e.snap.origin), [dest]: hashSnap(e.snap.dest) };
}

const sameSnap = (a: Snap | undefined, b: Snap | undefined) => !!a && !!b && JSON.stringify(a) === JSON.stringify(b);

export const NO_BASELINE = "기준선 없음";

async function plan(ctx: ToolCtx, only?: ReadonlySet<string>) {
  const entries = await MODULES[ctx.tool].plan(ctx, only);
  const { origin, dest } = ctx.sides();
  const fresh: [string, Baseline][] = [];
  for (const e of entries) {
    const key = baselineKey(ctx, e.item.key);
    const base = getBaseline(key, ctx.tool);
    if (e.item.status === "missing") {
      // 맞춘 적이 있는데 대상에 없으면 대상에서 지운 것이다. 다시 만들지 않도록 충돌로 둔다
      if (base?.[dest]) e.item.conflict = "대상에서 삭제됨(마지막 동기화 이후): 동기화하면 다시 생김";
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
  setBaselines(fresh, ctx.tool);
  return entries;
}

/**
 * 양쪽에 다 있는 항목의 지금 상태를 "맞춰진 상태"로 기준선에 남긴다(원격에는 쓰지 않는다).
 * 백업·복원 직후, 차이가 형식(플러그인 직렬화 등)뿐일 때 쓴다. 그 사이 원본에서 바뀐 내용이 있으면 그것도 맞춘 것으로 보게 되므로 차이를 먼저 확인한다.
 */
export async function adoptBaseline(ctx: ToolCtx, keys?: string[]): Promise<{ adopted: number }> {
  const wanted = keys ? new Set(keys) : undefined;
  const updates: [string, Baseline][] = [];
  for (const e of await MODULES[ctx.tool].plan(ctx, wanted)) {
    if (wanted && !wanted.has(e.item.key)) continue;
    const snap = snapshot(ctx, e);
    if (snap) updates.push([baselineKey(ctx, e.item.key), snap]);
  }
  setBaselines(updates, ctx.tool);
  return { adopted: updates.length };
}

export async function runToolDiff(ctx: ToolCtx): Promise<DiffItem[]> {
  return (await plan(ctx)).map((e) => e.item);
}

const writable = (i: DiffItem) => i.syncable && (i.status === "missing" || i.status === "different");

const step = (phase: SyncPhase, items: number) => {
  if (syncStatus.running) Object.assign(syncStatus.running, { phase, items });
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
  syncStatus.queued++;
  return serialized(async () => {
    syncStatus.queued--;
    if (!loadConfig().options.syncEnabled) throw new UserError("대기하는 동안 동기화가 꺼져 실행하지 않았습니다.");
    syncStatus.running = {
      kind: ctx.tool,
      group: ctx.pair.name,
      direction: ctx.direction,
      trigger,
      startedAt: new Date().toISOString(),
      phase: "compare",
      items: 0,
    };
    try {
      const mod = MODULES[ctx.tool];
      const wanted = keys ? new Set(keys) : undefined;
      const chosen = (await plan(ctx, wanted)).filter((e) => writable(e.item) && (wanted ? wanted.has(e.item.key) : !e.item.conflict));
      step("write", chosen.length);
      const results = await mod.apply(ctx, chosen);
      const done = new Set(results.filter((r) => r.ok).map((r) => r.key));
      if (done.size) {
        step("verify", chosen.length);
        // 쓴 항목을 다시 읽어 그 상태를 기준선으로 남긴다. 대상이 다시 직렬화해 글자가 달라도
        // 이 쌍이 그대로인 동안은 맞춰진 상태로 본다(같은 항목을 매 회차 다시 쓰지 않게)
        const after = new ToolCtx(ctx.cfg, ctx.tool, ctx.direction, ctx.pair);
        const updates: [string, Baseline][] = [];
        for (const e of await mod.plan(after, done)) {
          const snap = done.has(e.item.key) ? snapshot(after, e) : undefined;
          if (snap) updates.push([baselineKey(after, e.item.key), snap]);
        }
        setBaselines(updates, ctx.tool);
      }
      return {
        direction: ctx.direction,
        mapping: { source: ctx.pair.name, target: ctx.pair.name },
        kind: ctx.tool,
        total: results.length,
        ok: done.size,
        failed: results.length - done.size,
        skipped: wanted ? Math.max(0, wanted.size - chosen.length) : 0,
        results,
      };
    } finally {
      syncStatus.running = null;
      syncStatus.done[ctx.tool] = (syncStatus.done[ctx.tool] ?? 0) + 1;
    }
  });
}

export async function runToolSync(ctx: ToolCtx, keys?: string[]): Promise<HistoryEntry> {
  return appendHistory(await executeTool(ctx, keys));
}
