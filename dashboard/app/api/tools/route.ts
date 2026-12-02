import { handle } from "@/lib/api";
import { publicConfig, saveToolPairs, type ToolPairInput } from "@/lib/config";
import { UserError } from "@/lib/context";
import { isTool } from "@/lib/tools";

export const dynamic = "force-dynamic";

/** Jenkins·Nexus 연결 쌍 목록을 바꾼다. 비운 토큰은 같은 이름의 기존 값을 유지한다 */
export const PUT = handle(async (req) => {
  const body = (await req.json()) as { tool?: unknown; pairs?: ToolPairInput[] };
  if (!isTool(body?.tool)) throw new UserError("tool은 jenkins 또는 nexus");
  try {
    return publicConfig(saveToolPairs(body.tool, body.pairs ?? []));
  } catch (e) {
    throw new UserError((e as Error).message);
  }
});
