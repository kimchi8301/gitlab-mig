import { handle, parseTarget } from "@/lib/api";
import { UserError } from "@/lib/context";
import { runSync } from "@/lib/kinds";
import { runSyncAll } from "@/lib/kinds/all";
import { runToolSync } from "@/lib/tools";

export const dynamic = "force-dynamic";
export const maxDuration = 900;

export const POST = handle(async (req) => {
  // source·target: GitLab 매핑의 경로. 주면 번호가 가리키는 매핑과 같은지 확인한다(parseTarget)
  const body = (await req.json()) as {
    kind?: unknown;
    mapping?: unknown;
    direction?: unknown;
    pair?: unknown;
    source?: unknown;
    target?: unknown;
    keys?: unknown;
    auto?: unknown;
    full?: unknown;
  };
  const t = parseTarget(body);
  if (body.keys !== undefined && !(Array.isArray(body.keys) && body.keys.every((k) => typeof k === "string"))) {
    throw new UserError("keys는 문자열 배열이어야 합니다.");
  }
  const keys = body.keys as string[] | undefined;
  // auto: 사람이 고르지 않은 요청(push-relay). 자동 동기화처럼 충돌 항목과 강제 push를 건너뛴다
  if (body.auto !== undefined && typeof body.auto !== "boolean") throw new UserError("auto는 true 또는 false 여야 합니다.");
  if (body.auto) {
    if (!t.ctx) throw new UserError("auto는 그룹 매핑 번호를 지정한 GitLab 동기화에서만 쓸 수 있습니다.");
    // 자동 동기화와 같은 규칙: source → target 방향만
    if (t.direction !== "forward") throw new UserError("auto는 forward(source → target) 방향에서만 쓸 수 있습니다.");
    return runSync(t.ctx, t.kind, keys, "auto");
  }
  // full: 화면의 전체 동기화. 화면에 보인 항목을 keys로 보내도 고른 것이 아니므로 충돌 항목은 쓰지 않는다(이력은 수동 그대로)
  if (body.full !== undefined && typeof body.full !== "boolean") throw new UserError("full은 true 또는 false 여야 합니다.");
  const full = body.full === true;
  // 도구의 전체 동기화는 keys 없이 보내 서버가 충돌 아닌 항목을 고른다
  if (t.tool) return runToolSync(t.tool, full ? undefined : keys);
  return t.all ? runSyncAll(t.all, t.direction, t.kind, keys, full) : runSync(t.ctx, t.kind, keys, "manual", full);
});
