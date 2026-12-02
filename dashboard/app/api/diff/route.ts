import { handle, parseTarget } from "@/lib/api";
import { summarize } from "@/lib/diff-core";
import { runDiff } from "@/lib/kinds";
import { runDiffAll } from "@/lib/kinds/all";
import { runToolDiff } from "@/lib/tools";

/** 동일 항목이 이보다 많으면 응답에서 빼고 건수만 준다(Nexus 파일 수십만 건 대비) */
const MAX_SAME_ITEMS = 3000;

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const sp = req.nextUrl.searchParams;
  const t = parseTarget({
    kind: sp.get("kind"),
    mapping: sp.get("mapping") ?? 0,
    direction: sp.get("direction") ?? "forward",
  });
  if (t.tool) {
    const ctx = t.tool;
    const all = await runToolDiff(ctx);
    const summary = summarize(all);
    const sameOmitted = summary.same > MAX_SAME_ITEMS;
    return {
      kind: t.kind,
      direction: ctx.direction,
      pair: ctx.pair.name,
      origin: { side: ctx.origin.side, url: ctx.origin.url, root: "" },
      dest: { side: ctx.dest.side, url: ctx.dest.url, root: "" },
      summary,
      sameOmitted,
      items: sameOmitted ? all.filter((i) => i.status !== "same") : all,
    };
  }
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
