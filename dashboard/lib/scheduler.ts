import { loadConfig } from "./config";
import { makeCtx } from "./context";
import { appendHistory } from "./history";
import { execute } from "./kinds";
import { armSchedule, restartSchedule, syncStatus } from "./status";
import type { Direction, Kind } from "./types";

/** 앞 단계가 끝나야 뒤 단계가 되는 순서 (README의 권장 동기화 순서와 같다) */
const ORDER: Kind[] = ["users", "groups", "repos", "members", "labels", "milestones", "issues", "mrs", "variables"];
const TICK_MS = 30_000;

/**
 * 자동 실행은 source → target 으로만 한다. 화면에서 비교 방향을 바꾸는 것만으로
 * 원본(source)에 쓰는 일이 없게 하기 위해서다. 역방향은 사람이 버튼으로 실행한다.
 */
const AUTO_DIRECTION: Direction = "forward";

let running = false;

async function runAll() {
  const mappings = loadConfig().groupMappings;
  const total = { ok: 0, failed: 0 };
  for (let i = 0; i < mappings.length; i++) {
    // 한 종류가 통째로 실패하면 그 매핑의 나머지는 건너뛴다 (뒤 단계는 앞 단계에 의존한다)
    for (const kind of ORDER) {
      // 실행 도중 끄면 다음 종류부터 멈춘다
      const { syncEnabled, intervalMinutes } = loadConfig().options;
      if (!syncEnabled || !intervalMinutes) return total;
      try {
        const ctx = makeCtx(i, AUTO_DIRECTION);
        // 분기된 브랜치·태그를 덮어쓰는 강제 push는 사람이 확인하고 실행할 때만 한다
        ctx.cfg.options.allowForcePush = false;
        const entry = await execute(ctx, kind, undefined, "auto");
        total.ok += entry.ok;
        total.failed += entry.failed;
        if (entry.total > 0) appendHistory({ ...entry, trigger: "auto" });
      } catch (e) {
        total.failed += 1;
        appendHistory({
          direction: AUTO_DIRECTION,
          mapping: mappings[i],
          kind,
          trigger: "auto",
          total: 1,
          ok: 0,
          failed: 1,
          results: [{ key: "auto", title: "자동 동기화", ok: false, action: "실행 실패", message: (e as Error).message }],
        });
        break;
      }
    }
  }
  return total;
}

async function tick() {
  if (running) return;
  const { syncEnabled, intervalMinutes } = loadConfig().options;
  const since = armSchedule({ syncEnabled, intervalMinutes });
  if (!syncEnabled || !intervalMinutes || Date.now() - since < intervalMinutes * 60_000) return;
  running = true;
  try {
    const total = await runAll();
    syncStatus.lastAuto = { at: new Date().toISOString(), ...total };
  } finally {
    running = false;
    restartSchedule();
    armSchedule(loadConfig().options);
  }
}

/** 서버 기동 때 한 번 호출한다. 설정은 매 확인마다 다시 읽으므로 주기를 바꿔도 재시작이 필요 없다. */
export function startScheduler() {
  setInterval(() => {
    // 설정 파일을 읽지 못하는 등의 오류로 타이머가 조용히 죽지 않게 한다
    tick().catch((e) => console.error("[자동 동기화] 확인 실패:", (e as Error).message));
  }, TICK_MS);
}
