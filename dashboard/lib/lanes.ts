import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { pushRecent, syncStatus, type FinishedRun, type Lane, type RunInfo } from "./status";
import { dlog } from "./debug-log";
import { clearInflight, markInflight, recoverInterrupted } from "./history";
import type { GroupMapping } from "./types";

/**
 * 구역별 실행기. 규칙
 * - 같은 키(같은 쓰기 대상)는 한 번에 하나만: GitLab은 구역 전체가 키 하나(git 캐시·그룹 생성 순서 공유),
 *   Jenkins·Nexus는 "도구|대상 서버 URL"이라 연결 쌍이 같은 서버에 쓰면 차례로 돈다
 * - 구역마다 동시에 도는 실행 수 한도(LANE_LIMITS). 다른 구역과는 서로 기다리지 않는다
 * 개발 서버에서 모듈이 다시 로드되어도 유지되도록 상태는 globalThis에 둔다.
 */

const envInt = (name: string, fallback: number, min = 1, max = 8) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

/** 구역별 동시 실행 한도. Jenkins는 연결 쌍이 여러 개(환경별)라 2개까지, Nexus는 파일 전송이 무거워 1개 */
export const LANE_LIMITS: Record<Lane, number> = {
  gitlab: 1,
  jenkins: envInt("DX_JENKINS_PARALLEL", 2),
  nexus: envInt("DX_NEXUS_PARALLEL", 1),
};

type LaneState = { tails: Map<string, Promise<unknown>>; active: Record<Lane, number>; waiters: Record<Lane, (() => void)[]> };
const g = globalThis as typeof globalThis & { __dxLanes?: LaneState };
const state: LaneState = (g.__dxLanes ??= {
  tails: new Map(),
  active: { gitlab: 0, jenkins: 0, nexus: 0 },
  waiters: { gitlab: [], jenkins: [], nexus: [] },
});

// 자리를 돌려줄 때 기다리는 쪽이 있으면 세는 값을 줄이지 않고 그대로 넘긴다(깨어나기 전에 다른 호출이 끼어들어 한도를 넘지 않게)
async function acquire(lane: Lane) {
  if (state.active[lane] >= LANE_LIMITS[lane]) {
    await new Promise<void>((resolve) => state.waiters[lane].push(() => resolve()));
    return;
  }
  state.active[lane]++;
}

function release(lane: Lane) {
  const next = state.waiters[lane].shift();
  if (next) next();
  else state.active[lane]--;
}

/** 실행 문맥: 그 실행 안의 어느 코드에서든 중단 여부와 시간 예산을 확인할 수 있게 한다(lib/context.ts eachEntry, repos) */
type RunScope = { gen: number; deadline?: number; run?: RunInfo };
const als = ((g as { __dxRunAls?: AsyncLocalStorage<RunScope> }).__dxRunAls ??= new AsyncLocalStorage<RunScope>());

/** 이 실행이 시작된 뒤 동기화 스위치를 껐으면 true. 실행 밖에서는 start(호출자가 잡은 세대)와 비교한다 */
export function isStopped(start?: number): boolean {
  const scope = als.getStore();
  return stopGeneration() !== (scope ? scope.gen : (start ?? stopGeneration()));
}

/** 실행에 정한 시간 예산을 넘겼으면 true(남은 항목은 다음 실행으로) */
export function overBudget(): boolean {
  const d = als.getStore()?.deadline;
  return d !== undefined && Date.now() > d;
}

/** 지금 실행의 시간 예산을 정한다(분). 0이면 제한 없음 */
export function setBudget(minutes: number) {
  const scope = als.getStore();
  if (scope) scope.deadline = minutes > 0 ? Date.now() + minutes * 60_000 : undefined;
}

/** mapping: 서버 재시작으로 끊겼을 때 남길 이력의 매핑(없으면 group을 양쪽 이름으로 쓴다: 도구 연결 쌍) */
export type RunStart = Pick<RunInfo, "kind" | "group" | "direction" | "trigger"> & { mapping?: GroupMapping };

/**
 * key 차례와 구역 자리를 기다렸다가 fn을 실행한다. 실행 중에는 상태(runs)에 보이고, 단계는 run 객체로 바꾼다.
 * ready는 차례가 온 직후에 불러 그 사이 바뀐 조건(스위치 꺼짐 등)을 확인한다. 예외를 던지면 실행하지 않는다.
 */
export function runInLane<T>(lane: Lane, key: string, { mapping, ...start }: RunStart, fn: (run: RunInfo) => Promise<T>, ready?: () => void): Promise<T> {
  const ls = syncStatus.lanes[lane];
  ls.queued++;
  let counted = true;
  const dequeue = () => {
    if (counted) ls.queued--;
    counted = false;
  };
  const body = async () => {
    await acquire(lane);
    let run: RunInfo | undefined;
    let outcome: Record<string, unknown> = {};
    let result: FinishedRun["result"] = "failed";
    try {
      dequeue();
      ready?.();
      run = { ...start, id: randomUUID(), lane, startedAt: new Date().toISOString(), phase: "compare", items: 0, progress: 0 };
      syncStatus.runs.push(run);
      // 끝나기 전에 서버가 꺼지면 다음 기동 때 "중단(서버 재시작)" 이력을 남기도록 data/에 표식을 둔다
      markInflight({ ...start, id: run.id, lane, startedAt: run.startedAt, mapping: mapping ?? { source: start.group, target: start.group } });
      dlog("run.start", { id: run.id, lane, kind: start.kind, group: start.group, direction: start.direction, trigger: start.trigger });
      // 비교 단계 도중 스위치를 꺼도 쓰기 단계에서 멈추도록, 중단 세대는 실행 시작 시점 값으로 잡는다
      const scope: RunScope = { gen: stopGeneration(), run };
      const r = run;
      const out = await als.run(scope, () => fn(r));
      // 이력 항목이면 성공·실패 건수와 실패 사유 앞부분을 로그에 남긴다
      const h = out as { ok?: number; failed?: number; skipped?: number; stopped?: number; conflicts?: number; results?: { ok: boolean; title: string; message?: string }[] };
      if (typeof h?.ok === "number") {
        outcome = { ok: h.ok, failed: h.failed, skipped: h.skipped, conflicts: h.conflicts, failures: h.results?.filter((x) => !x.ok).slice(0, 20).map((x) => `${x.title}: ${x.message ?? ""}`) };
      }
      result = h?.failed ? "failed" : h?.stopped ? "stopped" : "ok";
      return out;
    } catch (e) {
      if (run) dlog("run.error", { id: run.id, kind: start.kind, error: (e as Error).message });
      throw e;
    } finally {
      dequeue();
      if (run) {
        clearInflight(run.id);
        dlog("run.end", { id: run.id, kind: start.kind, ms: Date.now() - Date.parse(run.startedAt), items: run.items, ...outcome });
        syncStatus.runs = syncStatus.runs.filter((r) => r !== run);
        syncStatus.done[start.kind] = (syncStatus.done[start.kind] ?? 0) + 1;
        const recent = (syncStatus.recent ??= {});
        recent[lane] = pushRecent(recent[lane], {
          ...start,
          result,
          ok: outcome.ok as number | undefined,
          failed: outcome.failed as number | undefined,
          conflicts: (outcome.conflicts as number | undefined) || undefined,
          endedAt: new Date().toISOString(),
        });
      }
      release(lane);
    }
  };
  const prev = state.tails.get(key) ?? Promise.resolve();
  const p = prev.then(body, body);
  const tail = p.catch(() => undefined);
  state.tails.set(key, tail);
  // 마지막 실행이 끝나면 키를 지워 맵이 계속 커지지 않게 한다
  void tail.then(() => {
    if (state.tails.get(key) === tail) state.tails.delete(key);
  });
  return p;
}

/**
 * 서버 기동 때 한 번 부른다(lib/scheduler.ts startScheduler). 지난 프로세스에서 끝나지 못한 실행을 "중단(서버 재시작)" 이력으로 남기고
 * 구역별 최근 실행에도 넣어 상단에 보이게 한다
 */
export function recoverInterruptedRuns() {
  const recent = (syncStatus.recent ??= {});
  const endedAt = new Date().toISOString();
  for (const r of recoverInterrupted()) {
    const { lane, kind, group, direction, trigger, startedAt } = r;
    recent[lane] = pushRecent(recent[lane], { kind, group, direction, trigger, startedAt, result: "interrupted", endedAt });
    dlog("run.interrupted", { id: r.id, lane, kind, group, startedAt });
  }
}

/** 스위치를 끈 횟수. 쓰는 중인 반복문이 이 값이 바뀌면 남은 항목을 멈춘다(lib/context.ts eachEntry) */
const stops = ((g as { __dxStopGen?: { n: number; ac?: AbortController } }).__dxStopGen ??= { n: 0 });
export const stopGeneration = () => stops.n;
export function requestStop() {
  stops.n++;
  // 실행 중인 HTTP 요청(도구 파일 전송 등)도 끊는다
  stops.ac?.abort(new Error("동기화 스위치를 꺼 중지함"));
  stops.ac = new AbortController();
}

/** 실행 안이면 스위치를 끌 때 abort 되는 신호(그 실행이 시작된 뒤 이미 껐으면 abort 된 신호). 실행 밖(비교 화면 요청)이면 undefined */
export function runStopSignal(): AbortSignal | undefined {
  const scope = als.getStore();
  if (!scope) return undefined;
  if (scope.gen !== stops.n) return AbortSignal.abort(new Error("동기화 스위치를 꺼 중지함"));
  return (stops.ac ??= new AbortController()).signal;
}

/** 지금 도는 실행의 처리 건수를 올리고 하는 일을 표시한다(실행 밖이면 아무것도 하지 않음) */
export function reportRun(advance: number, detail?: string, current?: string) {
  const run = als.getStore()?.run;
  if (!run) return;
  run.progress += advance;
  if (detail !== run.detail) dlog("run.step", { id: run.id, progress: run.progress, items: run.items, detail });
  run.detail = detail;
  run.current = current;
  run.transfer = undefined;
}

/**
 * 지금 실행의 전송 진행 표시를 바꾸는 함수를 돌려준다(실행 밖이면 아무것도 하지 않는 함수).
 * 프로세스 출력 이벤트는 실행 문맥 밖에서 오므로, 부르는 시점의 실행을 잡아 둔다.
 */
export function progressReporter(): (text?: string) => void {
  const run = als.getStore()?.run;
  return (text) => {
    if (run) run.transfer = text;
  };
}

/** 실행 단계 표시를 바꾼다 */
export function setPhase(run: RunInfo, phase: RunInfo["phase"], items: number) {
  Object.assign(run, { phase, items, progress: 0, detail: undefined, transfer: undefined, current: undefined });
  dlog("run.phase", { id: run.id, phase, items });
}

/**
 * 같은 키의 비교 요청이 이미 돌고 있으면 그 결과를 함께 쓴다(여러 탭·자동 실행이 같은 비교를 겹쳐 보내 원격에 부하를 주지 않게).
 * 결과를 따로 보관하지는 않는다. 끝나면 다음 요청은 새로 비교한다.
 */
const flights = ((g as { __dxFlights?: Map<string, Promise<unknown>> }).__dxFlights ??= new Map());

export function singleFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = flights.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const p = fn().finally(() => flights.delete(key));
  flights.set(key, p);
  return p;
}
