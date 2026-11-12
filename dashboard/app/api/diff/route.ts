import { handle, parseTarget } from "@/lib/api";
import { summarize } from "@/lib/diff-core";
import { runDiff } from "@/lib/kinds";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const sp = req.nextUrl.searchParams;
  const { kind, ctx } = parseTarget({
    kind: sp.get("kind"),
    mapping: sp.get("mapping") ?? 0,
    direction: sp.get("direction") ?? "forward",
  });
  const items = await runDiff(ctx, kind);
  return {
    kind,
    direction: ctx.direction,
    origin: { side: ctx.origin.side, url: ctx.origin.url, root: ctx.originRoot },
    dest: { side: ctx.dest.side, url: ctx.dest.url, root: ctx.destRoot },
    summary: summarize(items),
    items,
  };
});
