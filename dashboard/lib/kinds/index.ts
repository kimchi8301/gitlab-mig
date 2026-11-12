import { UserError, type Ctx, type Entry, type KindModule } from "../context";
import { isActionable } from "../diff-core";
import { appendHistory } from "../history";
import { syncAllowed, SYNC_MODE_LABELS, type DiffItem, type HistoryEntry, type Kind } from "../types";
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

export async function runSync(ctx: Ctx, kind: Kind, keys?: string[]): Promise<HistoryEntry> {
  const mode = ctx.cfg.options.syncMode;
  if (!syncAllowed(mode, ctx.direction)) {
    const wanted = ctx.direction === "forward" ? "source → target" : "target → source";
    throw new UserError(
      `${wanted} 동기화가 허용되지 않았습니다(현재 설정: ${SYNC_MODE_LABELS[mode]}). 설정의 동기화 방향을 바꾼 뒤 실행하세요.`,
    );
  }
  const mod = MODULES[kind];
  const wanted = keys ? new Set(keys) : null;
  const chosen: Entry<unknown>[] = (await mod.plan(ctx)).filter(
    (e) => isActionable(e.item) && (!wanted || wanted.has(e.item.key)),
  );
  const results = await mod.apply(ctx, chosen);
  const ok = results.filter((r) => r.ok).length;
  return appendHistory({
    direction: ctx.direction,
    mapping: ctx.mapping,
    kind,
    total: results.length,
    ok,
    failed: results.length - ok,
    results,
  });
}
