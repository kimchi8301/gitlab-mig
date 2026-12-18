import { handle, parseTarget } from "@/lib/api";
import { UserError } from "@/lib/context";
import { runSync } from "@/lib/kinds";
import { runSyncAll } from "@/lib/kinds/all";
import { runToolSync } from "@/lib/tools";

export const dynamic = "force-dynamic";
export const maxDuration = 900;

export const POST = handle(async (req) => {
  const body = (await req.json()) as { kind?: unknown; mapping?: unknown; direction?: unknown; pair?: unknown; keys?: unknown; auto?: unknown };
  const t = parseTarget(body);
  if (body.keys !== undefined && !(Array.isArray(body.keys) && body.keys.every((k) => typeof k === "string"))) {
    throw new UserError("keys는 문자열 배열이어야 합니다.");
  }
  const keys = body.keys as string[] | undefined;
  // auto: 사람이 고르지 않은 요청(push-relay). 자동 동기화처럼 충돌 항목과 강제 push를 건너뛴다
  if (body.auto !== undefined && typeof body.auto !== "boolean") throw new UserError("auto는 true 또는 false 여야 합니다.");
  if (body.auto) {
    if (!t.ctx) throw new UserError("auto는 그룹 매핑 번호를 지정한 GitLab 동기화에서만 쓸 수 있습니다.");
    return runSync(t.ctx, t.kind, keys, "auto");
  }
  if (t.tool) return runToolSync(t.tool, keys);
  return t.all ? runSyncAll(t.all, t.direction, t.kind, keys) : runSync(t.ctx, t.kind, keys);
});
