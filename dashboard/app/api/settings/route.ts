import { handle } from "@/lib/api";
import { loadConfig, publicConfig, saveConfig, type ConfigInput } from "@/lib/config";
import { UserError } from "@/lib/context";

export const dynamic = "force-dynamic";

export const GET = handle(async () => publicConfig(loadConfig()));

export const PUT = handle(async (req) => {
  const input = (await req.json()) as ConfigInput;
  if (!input?.source || !input?.target || !Array.isArray(input.groupMappings) || !input.options) {
    throw new UserError("설정 형식이 올바르지 않습니다.");
  }
  try {
    return publicConfig(saveConfig(input));
  } catch (e) {
    throw new UserError((e as Error).message);
  }
});
