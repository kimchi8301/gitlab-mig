import { handle, parseTarget } from "@/lib/api";
import { summarize } from "@/lib/diff-core";
import { runDiff } from "@/lib/kinds";
import { runDiffAll } from "@/lib/kinds/all";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const sp = req.nextUrl.searchParams;
  const t = parseTarget({
    kind: sp.get("kind"),
    mapping: sp.get("mapping") ?? 0,
    direction: sp.get("direction") ?? "forward",
  });
  if (t.all) {
    // 루트가 그룹마다 달라 root는 비우고, 항목의 scopeRel에 루트 포함 경로를 담는다
    const { items, groups } = await runDiffAll(t.all, t.direction, t.kind);
    const side = (s: "source" | "target") => ({ side: s, url: t.all[s].url, root: "" });
    const [origin, dest] = t.direction === "forward" ? [side("source"), side("target")] : [side("target"), side("source")];
    return { kind: t.kind, direction: t.direction, all: true, groups, origin, dest, summary: summarize(items), items };
  }
  const { ctx } = t;
  const items = await runDiff(ctx, t.kind);
  return {
    kind: t.kind,
    direction: ctx.direction,
    origin: { side: ctx.origin.side, url: ctx.origin.url, root: ctx.originRoot },
    dest: { side: ctx.dest.side, url: ctx.dest.url, root: ctx.destRoot },
    summary: summarize(items),
    items,
  };
});
