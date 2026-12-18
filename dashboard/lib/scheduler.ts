import { ALL_MAPPING, INSTANCE_KINDS } from "./all-groups";
import { loadConfig, type Config } from "./config";
import { Ctx, readyConfig, type ScopeShare } from "./context";
import { appendHistory } from "./history";
import { execute } from "./kinds";
import { recoverInterruptedRuns } from "./lanes";
import { topLevelMappings } from "./kinds/all";
import { armSchedule, LANES, restartSchedule, syncStatus, type Lane } from "./status";
import { executeTool, makeToolCtx } from "./tools";
import { SYNC_ORDER, type Direction, type GroupMapping, type Tool } from "./types";

const TICK_MS = 30_000;

/**
 * 자동 실행은 source → target 으로만 한다. 화면에서 비교 방향을 바꾸는 것만으로
 * 원본(source)에 쓰는 일이 없게 하기 위해서다. 역방향은 사람이 버튼으로 실행한다.
 */
const AUTO_DIRECTION: Direction = "forward";

// 구역마다 따로 돈다: 긴 Jenkins·Nexus 회차가 GitLab 회차를 미루지 않는다(서로의 다음 실행 시각도 따로 센다)
// 값은 회차를 시작한 시각(ms). 돌지 않으면 없음
const g = globalThis as typeof globalThis & { __dxAutoRunning3?: Record<string, number> };
const running = (g.__dxAutoRunning3 ??= {});

/** 자동 동기화 범위에 따라 돌 매핑 목록. 전체 그룹이면 source 최상위 그룹을 같은 경로끼리 짝짓는다 */
async function autoMappings(): Promise<{ mappings: GroupMapping[]; all: boolean }> {
  const cfg = loadConfig();
  if (cfg.options.autoScope !== "all") return { mappings: cfg.groupMappings, all: false };
  return { mappings: (await topLevelMappings(readyConfig(), AUTO_DIRECTION, false)).mappings, all: true };
}

async function runGitLab() {
  const total = { ok: 0, failed: 0, conflicts: 0 };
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
    // 한 매핑의 종류들은 그룹·프로젝트 목록을 함께 쓴다(groups·repos를 쓰면 실행기가 비워 다시 읽는다)
    const share: ScopeShare = {};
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
        if (!instance) ctx.share = share;
        // 분기된 브랜치·태그를 덮어쓰는 강제 push는 사람이 확인하고 실행할 때만 한다
        ctx.cfg.options.allowForcePush = false;
        const label = all ? (instance ? "전체 그룹" : `전체 ${i + 1}/${mappings.length} · ${mapping.source}`) : undefined;
        const entry = await execute(ctx, kind, undefined, "auto", label);
        total.ok += entry.ok;
        total.failed += entry.failed;
        total.conflicts += entry.conflicts;
        // 충돌로 건너뛴 항목만 있어도 이력에 남긴다(쓴 것이 없어도 "완료"로만 보이지 않게)
        if (entry.total > 0 || entry.conflicts) appendHistory({ ...entry, trigger: "auto" });
      } catch (e) {
        // 차례를 기다리거나 도는 동안 스위치를 껐으면 실패로 세지 않고 멈춘다
        if (!loadConfig().options.syncEnabled) return total;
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

/** 연결 쌍 하나를 자동으로 돈다(source → target) */
async function runToolPair(tool: Tool, pairName: string) {
  const total = { ok: 0, failed: 0 };
  const cfg = loadConfig();
  const i = cfg[tool].findIndex((p) => p.name === pairName);
  if (i < 0) return total;
  try {
    const entry = await executeTool(makeToolCtx(cfg, tool, i, AUTO_DIRECTION, pairName), undefined, "auto");
    total.ok += entry.ok;
    total.failed += entry.failed;
    if (entry.total > 0) appendHistory({ ...entry, trigger: "auto" });
  } catch (e) {
    // 회차 도중 스위치를 껐으면 실패로 세지 않는다
    if (!loadConfig().options.syncEnabled) return total;
    total.failed += 1;
    appendHistory({
      direction: AUTO_DIRECTION,
      mapping: { source: pairName, target: pairName },
      kind: tool,
      trigger: "auto",
      total: 1,
      ok: 0,
      failed: 1,
      results: [{ key: "auto", title: "자동 동기화", ok: false, action: "실행 실패", message: (e as Error).message }],
    });
  }
  return total;
}

/** 이 구역을 자동으로 돌릴지 */
function laneActive(lane: Lane, cfg: Config) {
  const o = cfg.options;
  if (lane === "gitlab") return o.autoKinds.length > 0 && (o.autoScope === "all" || cfg.groupMappings.length > 0);
  return o.autoTools.includes(lane) && cfg[lane].length > 0;
}

/**
 * 자동 실행 단위. GitLab은 구역 하나, Jenkins·Nexus는 연결 쌍 하나씩이다.
 * 쌍마다 따로 세므로 오래 걸리는 prod 쌍이 dev·stg 쌍의 다음 회차를 미루지 않는다.
 */
function unitsOf(lane: Lane, cfg: Config): { key: string; pair?: string }[] {
  if (lane === "gitlab") return [{ key: "gitlab" }];
  return cfg[lane].map((p) => ({ key: `${lane}|${p.name}`, pair: p.name }));
}

/** 구역의 화면 표시(다음 자동 실행 = 쌍들 중 가장 이른 시각, 실행 중 여부)를 맞춘다 */
function refreshLaneStatus(lane: Lane, cfg: Config) {
  const active = laneActive(lane, cfg);
  const times = unitsOf(lane, cfg)
    .filter((u) => !running[u.key])
    .map((u) => armSchedule(u.key, cfg.options, active).nextAt)
    .filter((t): t is number => t !== null);
  syncStatus.lanes[lane].nextAutoAt = times.length ? new Date(Math.min(...times)).toISOString() : null;
  const since = unitsOf(lane, cfg)
    .map((u) => running[u.key])
    .filter((t) => !!t);
  syncStatus.lanes[lane].autoRunning = since.length > 0;
  // 회차가 비정상적으로 오래 묶여 있으면 화면이 알리도록 가장 먼저 시작한 회차의 시각을 둔다
  syncStatus.lanes[lane].autoSince = since.length ? new Date(Math.min(...since)).toISOString() : null;
}

async function runUnit(lane: Lane, unit: { key: string; pair?: string }) {
  const started = Date.now();
  running[unit.key] = started;
  refreshLaneStatus(lane, loadConfig());
  try {
    const total = lane === "gitlab" ? await runGitLab() : await runToolPair(lane, unit.pair!);
    syncStatus.lanes[lane].lastAuto = { at: new Date().toISOString(), ...total, secs: Math.round((Date.now() - started) / 1000), pair: unit.pair };
  } finally {
    delete running[unit.key];
    // 회차가 끝난 시각부터 다음 주기를 센다(회차가 주기보다 길어도 원격 서버가 쉬는 시간을 갖게)
    restartSchedule(unit.key);
    refreshLaneStatus(lane, loadConfig());
  }
}

function tickLane(lane: Lane) {
  const cfg = loadConfig();
  const { syncEnabled, intervalMinutes } = cfg.options;
  const active = laneActive(lane, cfg);
  for (const unit of unitsOf(lane, cfg)) {
    if (running[unit.key]) continue;
    const { since } = armSchedule(unit.key, cfg.options, active);
    if (!syncEnabled || !intervalMinutes || !active || Date.now() - since < intervalMinutes * 60_000) continue;
    // 기다리지 않는다: 같은 구역의 다른 쌍·다른 구역이 다음 확인에서 바로 시작할 수 있게
    runUnit(lane, unit).catch((e) => console.error(`[자동 동기화:${unit.key}] 실패:`, (e as Error).message));
  }
  refreshLaneStatus(lane, cfg);
}

/** 설정을 바꾼 직후 화면의 다음 실행 시각을 맞춘다(스케줄러는 30초마다 확인) */
export function rearmSchedules() {
  const cfg = loadConfig();
  for (const lane of LANES) refreshLaneStatus(lane, cfg);
}

function tick() {
  for (const lane of LANES) {
    try {
      tickLane(lane);
    } catch (e) {
      // 설정 파일을 읽지 못하는 등의 오류로 타이머가 조용히 죽지 않게 한다
      console.error(`[자동 동기화:${lane}] 확인 실패:`, (e as Error).message);
    }
  }
}

/** 서버 기동 때 한 번 호출한다. 설정은 매 확인마다 다시 읽으므로 주기를 바꿔도 재시작이 필요 없다. */
export function startScheduler() {
  // 지난 프로세스에서 끝나지 못한 실행을 "중단(서버 재시작)" 이력으로 남긴다(실행 중 표식, data/runs-inflight.json)
  try {
    recoverInterruptedRuns();
  } catch (e) {
    console.error("[실행 표식] 중단된 실행을 이력에 남기지 못했습니다:", (e as Error).message);
  }
  setInterval(tick, TICK_MS);
}
