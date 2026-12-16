import { handle, parseTarget } from "@/lib/api";
import { summarize } from "@/lib/diff-core";
import { runDiff } from "@/lib/kinds";
import { runDiffAll } from "@/lib/kinds/all";
import { singleFlight } from "@/lib/lanes";
import { withProgress } from "@/lib/progress";
import { syncStatus } from "@/lib/status";
import { runToolDiff } from "@/lib/tools";

/** 동일 항목이 이보다 많으면 응답에서 빼고 건수만 준다(Nexus 파일 수십만 건 대비) */
const MAX_SAME_ITEMS = 3000;
/** 도구 비교 응답에 담는 차이 항목 상한. 넘으면 앞에서부터 이만큼만 주고 건수는 summary로 준다(이관 직후 수십만 건 대비) */
const MAX_DIFF_ITEMS = 2000;

/**
 * 같은 비교가 이미 돌고 있으면 그 결과를 함께 쓴다(여러 탭·화면이 같은 비교를 겹쳐 보내 원격 서버에 부하를 주지 않게).
 * 키에 그 종류의 완료 횟수를 넣어, 동기화가 끝난 뒤의 요청은 동기화 전 비교 결과를 받지 않게 한다.
 */
const flightKey = (kind: string, scope: string, direction: string) => `diff|${kind}|${scope}|${direction}|${syncStatus.done[kind as keyof typeof syncStatus.done] ?? 0}`;

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const sp = req.nextUrl.searchParams;
  // 화면이 /api/status에서 진행률을 찾는 키(요청 주소의 값 그대로)
  const view = `${sp.get("kind")}|${sp.get("mapping") ?? 0}|${sp.get("direction") ?? "forward"}`;
  const t = parseTarget({
    kind: sp.get("kind"),
    mapping: sp.get("mapping") ?? 0,
    direction: sp.get("direction") ?? "forward",
  });
  if (t.tool) {
    const ctx = t.tool;
    const all = await singleFlight(flightKey(t.kind, `${ctx.pair.name}|${ctx.origin.url}|${ctx.dest.url}`, ctx.direction), () => withProgress(view, () => runToolDiff(ctx)));
    const summary = summarize(all);
    const sameOmitted = summary.same > MAX_SAME_ITEMS;
    const shown = sameOmitted ? all.filter((i) => i.status !== "same") : all;
    return {
      kind: t.kind,
      direction: ctx.direction,
      pair: ctx.pair.name,
      origin: { side: ctx.origin.side, url: ctx.origin.url, root: "" },
      dest: { side: ctx.dest.side, url: ctx.dest.url, root: "" },
      summary,
      sameOmitted,
      // 상한을 넘으면 잘라서 주고 뺀 건수를 알린다. 전체 동기화는 서버가 다시 비교해 고르므로 영향이 없다
      truncated: Math.max(0, shown.length - MAX_DIFF_ITEMS),
      items: shown.slice(0, MAX_DIFF_ITEMS),
    };
  }
  if (t.all) {
    // 루트가 그룹마다 달라 root는 비우고, 항목의 scopeRel에 루트 포함 경로를 담는다
    const { items, groups } = await singleFlight(flightKey(t.kind, `all|${t.all.source.url}|${t.all.target.url}`, t.direction), () => withProgress(view, () => runDiffAll(t.all, t.direction, t.kind)));
    const side = (s: "source" | "target") => ({ side: s, url: t.all[s].url, root: "" });
    const [origin, dest] = t.direction === "forward" ? [side("source"), side("target")] : [side("target"), side("source")];
    return { kind: t.kind, direction: t.direction, all: true, groups, origin, dest, summary: summarize(items), items };
  }
  const { ctx } = t;
  const items = await singleFlight(flightKey(t.kind, `${ctx.mapping.source}|${ctx.mapping.target}|${ctx.origin.url}|${ctx.dest.url}`, ctx.direction), () => withProgress(view, () => runDiff(ctx, t.kind)));
  return {
    kind: t.kind,
    direction: ctx.direction,
    origin: { side: ctx.origin.side, url: ctx.origin.url, root: ctx.originRoot },
    dest: { side: ctx.dest.side, url: ctx.dest.url, root: ctx.destRoot },
    summary: summarize(items),
    items,
  };
});
