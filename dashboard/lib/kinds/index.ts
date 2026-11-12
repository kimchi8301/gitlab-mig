import { UserError, type Ctx, type Entry, type KindModule } from "../context";
import { isActionable } from "../diff-core";
import { appendHistory } from "../history";
import { type DiffItem, type HistoryEntry, type Kind } from "../types";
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

export async function runDiff(ctx: Ctx, kind: Kind): Promise<DiffItem[]> {
  return (await MODULES[kind].plan(ctx)).map((e) => e.item);
}

/** 동기화를 실행하고 이력에 남길 내용을 돌려준다 (기록은 호출자가 한다) */
export async function execute(ctx: Ctx, kind: Kind, keys?: string[]) {
  if (!ctx.cfg.options.syncEnabled) {
    throw new UserError("동기화가 꺼져 있습니다. 상단의 동기화 스위치를 켠 뒤 실행하세요.");
  }
  const mod = MODULES[kind];
  const wanted = keys ? new Set(keys) : null;
  const chosen: Entry<unknown>[] = (await mod.plan(ctx)).filter(
    (e) => isActionable(e.item) && (!wanted || wanted.has(e.item.key)),
  );
  const results = await mod.apply(ctx, chosen);
  const ok = results.filter((r) => r.ok).length;
  return {
    direction: ctx.direction,
    mapping: ctx.mapping,
    kind,
    total: results.length,
    ok,
    failed: results.length - ok,
    results,
  };
}

export async function runSync(ctx: Ctx, kind: Kind, keys?: string[]): Promise<HistoryEntry> {
  return appendHistory(await execute(ctx, kind, keys));
}
