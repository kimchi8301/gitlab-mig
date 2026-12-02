import { getBaseline, setBaselines, type Baseline } from "../baseline";
import { conflictReason, hashSnap } from "../conflict";
import { Ctx, UserError, type Entry, type KindModule } from "../context";
import { appendHistory } from "../history";
import { loadConfig } from "../config";
import { syncStatus, type SyncPhase } from "../status";
import { type DiffItem, type HistoryEntry, type Kind, type Side } from "../types";
import { groups } from "./groups";
import { issues } from "./issues";
import { mrs } from "./mrs";
import { repos } from "./repos";
import { labels, members, milestones, variables } from "./scoped";
import { users } from "./users";

// 종류마다 payload 타입이 달라 레지스트리에서는 unknown으로 다룬다
const MODULES = { repos, groups, users, members, labels, milestones, issues, mrs, variables } as unknown as Record<
  Kind,
  KindModule<unknown>
>;

const sides = (ctx: Ctx): { origin: Side; dest: Side } =>
  ctx.direction === "forward" ? { origin: "source", dest: "target" } : { origin: "target", dest: "source" };

const baselineKey = (ctx: Ctx, kind: Kind, itemKey: string) =>
  `${kind}|${ctx.mapping.source}|${ctx.mapping.target}|${itemKey}`;

function snapshot(ctx: Ctx, entry: Entry<unknown>): Baseline | undefined {
  if (!entry.snap?.dest) return undefined;
  const { origin, dest } = sides(ctx);
  return { [origin]: hashSnap(entry.snap.origin), [dest]: hashSnap(entry.snap.dest) };
}

/** 비교 결과에 충돌 표시를 붙인다. "동일"로 확인된 항목은 그 상태를 기준선으로 남긴다. */
async function plan(ctx: Ctx, kind: Kind): Promise<Entry<unknown>[]> {
  const entries = await MODULES[kind].plan(ctx);
  const { origin, dest } = sides(ctx);
  const fresh: [string, Baseline][] = [];
  for (const e of entries) {
    const snap = snapshot(ctx, e);
    if (!snap) continue;
    const key = baselineKey(ctx, kind, e.item.key);
    const base = getBaseline(key);
    if (e.item.status === "same") {
      // 양쪽이 같아졌으면 기준선을 지금 값으로 맞춘다(옛 기준선이 남으면 이후 한쪽만 바뀌어도 "양쪽에서 수정됨"이 된다)
      fresh.push([key, snap]);
    } else if (e.item.status === "different") {
      const reason = conflictReason(snap[origin]!, snap[dest]!, base?.[origin], base?.[dest], e.stamps);
      if (reason) e.item.conflict = reason;
    }
  }
  setBaselines(fresh);
  return entries;
}

export async function runDiff(ctx: Ctx, kind: Kind): Promise<DiffItem[]> {
  return (await plan(ctx, kind)).map((e) => e.item);
}

// 수동 실행과 자동 실행이 같은 항목을 동시에 쓰지 않도록 한 번에 하나만 돌린다.
// 개발 서버에서 모듈이 다시 로드되어도 유지되도록 globalThis에 둔다.
const lock = globalThis as typeof globalThis & { __dxSyncLock?: Promise<unknown> };

export function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = (lock.__dxSyncLock ?? Promise.resolve()).then(fn, fn);
  lock.__dxSyncLock = run.catch(() => undefined);
  return run;
}

const writable = (i: DiffItem) => i.syncable && (i.status === "missing" || i.status === "different");

/**
 * 동기화를 실행하고 이력에 남길 내용을 돌려준다 (기록은 호출자가 한다).
 * 충돌 항목은 keys로 직접 고른 경우에만 덮어쓴다.
 */
export function execute(ctx: Ctx, kind: Kind, keys?: string[], trigger: "manual" | "auto" = "manual", group?: string) {
  if (!ctx.cfg.options.syncEnabled) {
    throw new UserError("동기화가 꺼져 있습니다. 상단의 동기화 스위치를 켠 뒤 실행하세요.");
  }
  syncStatus.queued++;
  return serialized(async () => {
    syncStatus.queued--;
    // 차례를 기다리는 동안 스위치를 껐으면 쓰지 않는다
    if (!loadConfig().options.syncEnabled) {
      throw new UserError("대기하는 동안 동기화가 꺼져 실행하지 않았습니다.");
    }
    syncStatus.running = {
      kind,
      // 전체 그룹 모드는 "전체 3/21 · 그룹"처럼 진행 위치를 넘긴다
      group: group ?? ctx.mapping.source,
      direction: ctx.direction,
      trigger,
      startedAt: new Date().toISOString(),
      phase: "compare",
      items: 0,
    };
    try {
      return await run(ctx, kind, keys);
    } finally {
      syncStatus.running = null;
      syncStatus.done[kind] = (syncStatus.done[kind] ?? 0) + 1;
    }
  });
}

const step = (phase: SyncPhase, items: number) => {
  if (syncStatus.running) Object.assign(syncStatus.running, { phase, items });
};

async function run(ctx: Ctx, kind: Kind, keys?: string[]) {
  const mod = MODULES[kind];
  const wanted = keys ? new Set(keys) : null;
  const chosen = (await plan(ctx, kind)).filter(
    (e) => writable(e.item) && (wanted ? wanted.has(e.item.key) : !e.item.conflict),
  );
  step("write", chosen.length);
  const results = await mod.apply(ctx, chosen);
  const done = new Set(results.filter((r) => r.ok).map((r) => r.key));
  if (done.size) {
    step("verify", chosen.length);
    // 쓴 뒤 양쪽을 다시 읽어 실제로 맞춰진 상태를 기준선으로 남긴다
    const after = new Ctx(ctx.cfg, ctx.direction, ctx.mapping);
    const updates: [string, Baseline][] = [];
    for (const e of await mod.plan(after)) {
      const snap = done.has(e.item.key) ? snapshot(after, e) : undefined;
      if (snap) updates.push([baselineKey(after, kind, e.item.key), snap]);
    }
    setBaselines(updates);
  }
  const ok = done.size;
  return {
    direction: ctx.direction,
    mapping: ctx.mapping,
    kind,
    total: results.length,
    ok,
    failed: results.length - ok,
    // 고른 뒤 다시 비교해 보니 이미 맞춰졌거나 쓸 수 없게 된 항목 수
    skipped: keys ? Math.max(0, wanted!.size - chosen.length) : 0,
    results,
  };
}

export async function runSync(ctx: Ctx, kind: Kind, keys?: string[]): Promise<HistoryEntry> {
  return appendHistory(await execute(ctx, kind, keys));
}
