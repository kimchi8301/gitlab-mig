import { ALL_MAPPING, INSTANCE_KINDS } from "./all-groups";
import { loadConfig } from "./config";
import { Ctx, readyConfig } from "./context";
import { appendHistory } from "./history";
import { execute } from "./kinds";
import { topLevelMappings } from "./kinds/all";
import { armSchedule, restartSchedule, syncStatus } from "./status";
import { executeTool, makeToolCtx } from "./tools";
import { SYNC_ORDER, type Direction, type GroupMapping } from "./types";

const TICK_MS = 30_000;

/**
 * 자동 실행은 source → target 으로만 한다. 화면에서 비교 방향을 바꾸는 것만으로
 * 원본(source)에 쓰는 일이 없게 하기 위해서다. 역방향은 사람이 버튼으로 실행한다.
 */
const AUTO_DIRECTION: Direction = "forward";

let running = false;

/** 자동 동기화 범위에 따라 돌 매핑 목록. 전체 그룹이면 source 최상위 그룹을 같은 경로끼리 짝짓는다 */
async function autoMappings(): Promise<{ mappings: GroupMapping[]; all: boolean }> {
  const cfg = loadConfig();
  if (cfg.options.autoScope !== "all") return { mappings: cfg.groupMappings, all: false };
  return { mappings: (await topLevelMappings(readyConfig(), AUTO_DIRECTION, false)).mappings, all: true };
}

async function runAll() {
  const total = { ok: 0, failed: 0 };
  let plan: Awaited<ReturnType<typeof autoMappings>>;
  try {
    plan = await autoMappings();
  } catch (e) {
    total.failed += 1;
    appendHistory({
      direction: AUTO_DIRECTION,
      mapping: ALL_MAPPING,
      kind: SYNC_ORDER[0],
      trigger: "auto",
      total: 1,
      ok: 0,
      failed: 1,
      results: [{ key: "auto", title: "자동 동기화", ok: false, action: "최상위 그룹 조회 실패", message: (e as Error).message }],
    });
    return total;
  }
  const { mappings, all } = plan;
  for (let i = 0; i < mappings.length; i++) {
    // 한 종류가 통째로 실패하면 그 매핑의 나머지는 건너뛴다 (뒤 단계는 앞 단계에 의존한다)
    for (const kind of SYNC_ORDER) {
      // 실행 도중 끄면 다음 종류부터 멈춘다
      const { syncEnabled, intervalMinutes, autoKinds } = loadConfig().options;
      if (!syncEnabled || !intervalMinutes) return total;
      // 고르지 않은 종류는 건너뛴다. 앞 단계가 빠지면 뒤 단계의 해당 항목은 비교에서 막힌 채로 남는다
      if (!autoKinds.includes(kind)) continue;
      // 전체 그룹 범위에서는 인스턴스 전체 종류(사용자)를 첫 그룹에서 한 번만 돌린다
      const instance = all && INSTANCE_KINDS.includes(kind);
      if (instance && i > 0) continue;
      const mapping = instance ? ALL_MAPPING : mappings[i];
      try {
        const ctx = new Ctx(readyConfig(), AUTO_DIRECTION, mapping);
        // 분기된 브랜치·태그를 덮어쓰는 강제 push는 사람이 확인하고 실행할 때만 한다
        ctx.cfg.options.allowForcePush = false;
        const label = all ? (instance ? "전체 그룹" : `전체 ${i + 1}/${mappings.length} · ${mapping.source}`) : undefined;
        const entry = await execute(ctx, kind, undefined, "auto", label);
        total.ok += entry.ok;
        total.failed += entry.failed;
        if (entry.total > 0) appendHistory({ ...entry, trigger: "auto" });
      } catch (e) {
        total.failed += 1;
        appendHistory({
          direction: AUTO_DIRECTION,
          mapping,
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

/** GitLab 다음에 Jenkins·Nexus 연결 쌍을 차례로 돈다. 고른 도구(autoTools)만, source → target 으로만 */
async function runTools() {
  const total = { ok: 0, failed: 0 };
  for (const tool of loadConfig().options.autoTools) {
    for (let i = 0; i < loadConfig()[tool].length; i++) {
      const cfg = loadConfig();
      if (!cfg.options.syncEnabled || !cfg.options.intervalMinutes || !cfg.options.autoTools.includes(tool)) return total;
      const pair = cfg[tool][i];
      try {
        const entry = await executeTool(makeToolCtx(cfg, tool, i, AUTO_DIRECTION), undefined, "auto");
        total.ok += entry.ok;
        total.failed += entry.failed;
        if (entry.total > 0) appendHistory({ ...entry, trigger: "auto" });
      } catch (e) {
        total.failed += 1;
        appendHistory({
          direction: AUTO_DIRECTION,
          mapping: { source: pair.name, target: pair.name },
          kind: tool,
          trigger: "auto",
          total: 1,
          ok: 0,
          failed: 1,
          results: [{ key: "auto", title: "자동 동기화", ok: false, action: "실행 실패", message: (e as Error).message }],
        });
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
    const gitlab = await runAll();
    const tools = await runTools();
    syncStatus.lastAuto = { at: new Date().toISOString(), ok: gitlab.ok + tools.ok, failed: gitlab.failed + tools.failed };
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
