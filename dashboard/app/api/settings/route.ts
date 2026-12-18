import { handle } from "@/lib/api";
import { loadConfig, patchOptions, publicConfig, saveConfig, type ConfigInput } from "@/lib/config";
import { killRunningGit } from "@/lib/git";
import { requestStop } from "@/lib/lanes";
import { rearmSchedules } from "@/lib/scheduler";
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
    const before = loadConfig().options.syncEnabled;
    const cfg = saveConfig(input);
    afterOptionsSaved(before, cfg.options.syncEnabled);
    return publicConfig(cfg);
  } catch (e) {
    throw new UserError((e as Error).message);
  }
});

function afterOptionsSaved(before: boolean, after: boolean) {
  // 끄면 돌고 있는 실행의 남은 항목을 멈춘다(쓰는 중인 항목 하나는 끝낸다)
  if (before && !after) {
    requestStop();
    // 시간 제한 없는 git fetch·LFS 전송도 끊는다(끊긴 프로젝트는 실패로 남고 다음 실행에서 다시 함)
    killRunningGit();
  }
  // 스케줄러는 30초마다 확인하므로, 그 사이 화면에 옛 예정 시각이 남지 않게 여기서 먼저 맞춘다
  rearmSchedules();
}

const OPTION_KEYS = ["syncEnabled", "direction", "intervalMinutes", "allowForcePush", "preserveAuthor", "archiveMrRefs", "autoKinds", "autoScope", "autoTools"];

/** 옵션 일부만 바꾼다 */
export const PATCH = handle(async (req) => {
  const patch = (await req.json()) as Partial<Options>;
  if (!patch || typeof patch !== "object" || Object.keys(patch).some((k) => !OPTION_KEYS.includes(k))) {
    throw new UserError(`바꿀 수 있는 옵션: ${OPTION_KEYS.join(", ")}`);
  }
  try {
    const before = loadConfig().options.syncEnabled;
    const cfg = patchOptions(patch);
    afterOptionsSaved(before, cfg.options.syncEnabled);
    return publicConfig(cfg);
  } catch (e) {
    throw new UserError((e as Error).message);
  }
});
