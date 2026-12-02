import { handle } from "@/lib/api";
import { loadConfig, patchOptions, publicConfig, saveConfig, type ConfigInput } from "@/lib/config";
import { armSchedule } from "@/lib/status";
import type { Options } from "@/lib/types";
import { UserError } from "@/lib/context";

export const dynamic = "force-dynamic";

export const GET = handle(async () => publicConfig(loadConfig()));

export const PUT = handle(async (req) => {
  const input = (await req.json()) as ConfigInput;
  if (!input?.source || !input?.target || !Array.isArray(input.groupMappings)) {
    throw new UserError("설정 형식이 올바르지 않습니다.");
  }
  try {
    return publicConfig(saveConfig(input));
  } catch (e) {
    throw new UserError((e as Error).message);
  }
});

const OPTION_KEYS = ["syncEnabled", "direction", "intervalMinutes", "allowForcePush", "preserveAuthor", "autoKinds", "autoScope", "autoTools"];

/** 옵션 일부만 바꾼다 */
export const PATCH = handle(async (req) => {
  const patch = (await req.json()) as Partial<Options>;
  if (!patch || typeof patch !== "object" || Object.keys(patch).some((k) => !OPTION_KEYS.includes(k))) {
    throw new UserError(`바꿀 수 있는 옵션: ${OPTION_KEYS.join(", ")}`);
  }
  try {
    const cfg = patchOptions(patch);
    // 스케줄러는 30초마다 확인하므로, 그 사이 화면에 옛 예정 시각이 남지 않게 여기서 먼저 맞춘다
    armSchedule(cfg.options);
    return publicConfig(cfg);
  } catch (e) {
    throw new UserError((e as Error).message);
  }
});
