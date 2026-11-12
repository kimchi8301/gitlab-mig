import { handle, parseTarget } from "@/lib/api";
import { UserError } from "@/lib/context";
import { runSync } from "@/lib/kinds";

export const dynamic = "force-dynamic";
export const maxDuration = 900;

export const POST = handle(async (req) => {
  const body = (await req.json()) as { kind?: unknown; mapping?: unknown; direction?: unknown; keys?: unknown };
  const { kind, ctx } = parseTarget(body);
  if (body.keys !== undefined && !(Array.isArray(body.keys) && body.keys.every((k) => typeof k === "string"))) {
    throw new UserError("keys는 문자열 배열이어야 합니다.");
  }
  return runSync(ctx, kind, body.keys as string[] | undefined);
});
