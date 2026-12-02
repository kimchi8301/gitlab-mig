import { handle, parseTarget } from "@/lib/api";
import { UserError } from "@/lib/context";
import { runSync } from "@/lib/kinds";
import { runSyncAll } from "@/lib/kinds/all";
import { runToolSync } from "@/lib/tools";

export const dynamic = "force-dynamic";
export const maxDuration = 900;

export const POST = handle(async (req) => {
  const body = (await req.json()) as { kind?: unknown; mapping?: unknown; direction?: unknown; pair?: unknown; keys?: unknown };
  const t = parseTarget(body);
  if (body.keys !== undefined && !(Array.isArray(body.keys) && body.keys.every((k) => typeof k === "string"))) {
    throw new UserError("keys는 문자열 배열이어야 합니다.");
  }
  const keys = body.keys as string[] | undefined;
  if (t.tool) return runToolSync(t.tool, keys);
  return t.all ? runSyncAll(t.all, t.direction, t.kind, keys) : runSync(t.ctx, t.kind, keys);
});
