import { ALL_MAPPING, INSTANCE_KINDS } from "./all-groups";
import type { AnyKind, Direction, GroupMapping, Kind } from "./types";

/**
 * 실행 구역(lane). GitLab·Jenkins·Nexus는 서로 다른 구역에서 돌아 한쪽의 긴 작업이 다른 쪽을 막지 않는다.
 * 같은 구역 안에서도 쓰는 대상(연결 쌍의 대상 서버)이 다르면 구역 한도까지 동시에 돈다(lib/lanes.ts).
 */
export const LANES = ["gitlab", "jenkins", "nexus"] as const;
export type Lane = (typeof LANES)[number];

export const laneOf = (kind: AnyKind): Lane => (kind === "jenkins" || kind === "nexus" ? kind : "gitlab");

/** compare: 쓸 항목을 고르는 중, write: 대상에 쓰는 중, verify: 쓴 뒤 양쪽을 다시 읽어 기준선을 남기는 중 */
export type SyncPhase = "compare" | "write" | "verify";

export type RunInfo = {
  id: string;
  lane: Lane;
  kind: AnyKind;
  /** GitLab은 그룹(전체 모드는 "전체 3/21 · 그룹"), 도구는 연결 이름 */
  group: string;
  direction: Direction;
  trigger: "manual" | "auto";
  startedAt: string;
  phase: SyncPhase;
  /** 이번 실행에서 쓰는 항목 수 (compare 단계에서는 0) */
  items: number;
  /** write 단계에서 처리한 항목 수 */
  progress: number;
  /** 지금 하는 일(예: "app · git fetch"). 오래 걸리는 단계가 멈춘 것처럼 보이지 않게 한다 */
  detail?: string;
  /** git 전송 진행 표시(예: "Writing objects: 45% (3/6), 270.00 MiB | 7.50 MiB/s"). 출력이 끊기면 "N분째 출력 없음" */
  transfer?: string;
  /** 지금 쓰는 항목 키(도구). 화면이 그 행을 강조한다. GitLab 소스는 detail의 프로젝트로 강조한다 */
  current?: string;
};

export type LaneStatus = {
  /** 앞선 실행이 끝나기를 기다리는 요청 수 */
  queued: number;
  /** 자동 실행이 꺼져 있거나 이 구역이 자동 대상이 아니면 null */
  nextAutoAt: string | null;
  /** 가장 최근에 끝난 자동 회차(도구는 그 연결 쌍 이름) */
  lastAuto: null | { at: string; ok: number; failed: number; secs: number; pair?: string; conflicts?: number };
  /** 자동 실행이 돌고 있으면 true(다음 회차는 끝난 뒤부터 센다) */
  autoRunning: boolean;
  /** 지금 도는 자동 회차 중 가장 먼저 시작한 시각. 회차가 비정상적으로 오래 묶여 있으면 화면이 알린다(autoOverdueMinutes) */
  autoSince?: string | null;
};

/** 지금 무엇이 돌고 있는지, 자동 실행이 언제 도는지. 상단 표시용이며 서버 메모리에만 둔다. */
export type SyncStatus = {
  runs: RunInfo[];
  lanes: Record<Lane, LaneStatus>;
  /** 종류별로 끝난 실행 횟수. 화면은 이 값이 바뀌면 다시 비교한다 */
  done: Partial<Record<AnyKind, number>>;
  /** 진행 중인 비교의 진행률(%). 키는 "종류|매핑|방향"(/api/diff 요청 값). /api/status 응답에만 있다 */
  compares?: Record<string, number>;
  /** 쓰기 범위(writeScope)별 마지막 동기화 시각(ISO, 이력 기준). /api/status 응답에만 있다 */
  lastWrite?: Record<string, string>;
  /**
   * 구역별 최근에 끝난 실행(최근 것이 앞, 종류·그룹·방향마다 마지막 1건, 서버 메모리). 실행한 화면을 떠났어도 결과를 알 수 있게 상단에 보인다.
   * 자동 회차의 뒤 종류가 앞 종류의 실패를 덮지 않게 여러 건을 둔다(laneHeadline)
   */
  recent?: Partial<Record<Lane, FinishedRun[]>>;
  /** 이 서버 프로세스가 뜬 시각. 바뀌었으면 서버가 재시작되어 그 전에 돌던 실행은 사라진 것이다. /api/status 응답에만 있다 */
  serverStartedAt?: string;
};

export type FinishedRun = Pick<RunInfo, "kind" | "group" | "direction" | "trigger"> & {
  /**
   * ok: 실패 없음, failed: 실패 항목이 있거나 실행 자체가 실패, stopped: 스위치를 꺼 남은 항목을 쓰지 않음,
   * interrupted: 끝나기 전에 서버가 재시작됨(다음 기동 때 data/runs-inflight.json 표식으로 알아냄)
   */
  result: "ok" | "failed" | "stopped" | "interrupted";
  ok?: number;
  failed?: number;
  /** 충돌이라 쓰지 않고 건너뛴 항목 수(자동 실행·전체 동기화) */
  conflicts?: number;
  startedAt?: string;
  endedAt: string;
};

/** 구역마다 남기는 최근 실행 수 */
export const RECENT_PER_LANE = 20;

/** 끝난 실행을 구역의 최근 목록 앞에 넣는다. 같은 종류·그룹·방향의 옛 결과는 지운다(다시 돌려 성공하면 옛 실패가 사라지게) */
export function pushRecent(list: FinishedRun[] | undefined, run: FinishedRun): FinishedRun[] {
  const same = (r: FinishedRun) => r.kind === run.kind && r.group === run.group && r.direction === run.direction;
  return [run, ...(list ?? []).filter((r) => !same(r))].slice(0, RECENT_PER_LANE);
}

const isProblem = (r: FinishedRun) => r.result === "failed" || r.result === "interrupted";

/**
 * 상단에 보일 구역의 대표 결과(화면용 순수 함수). 실패·중단(서버 재시작)이 있으면 그중 가장 최근 것을, 없으면 가장 최근 실행을 고른다.
 * others는 대표 말고 남은 실패·중단 건수
 */
export function laneHeadline(list: FinishedRun[] | undefined): { run: FinishedRun; others: number } | undefined {
  if (!list?.length) return undefined;
  const problems = list.filter(isProblem);
  return problems.length ? { run: problems[0], others: problems.length - 1 } : { run: list[0], others: 0 };
}

/** 자동 회차가 이 시간(분)을 넘게 끝나지 않으면 상단에 알린다 */
export const AUTO_OVERDUE_MINUTES = 60;

/** 자동 회차가 너무 오래 묶여 있으면 지난 분, 아니면 undefined (화면용 순수 함수) */
export function autoOverdueMinutes(ls: Pick<LaneStatus, "autoRunning" | "autoSince">, now = Date.now()): number | undefined {
  if (!ls.autoRunning || !ls.autoSince) return undefined;
  const min = Math.floor((now - Date.parse(ls.autoSince)) / 60_000);
  return min >= AUTO_OVERDUE_MINUTES ? min : undefined;
}

/**
 * 서버가 재시작되어(serverStartedAt이 바뀜) 끝을 알리지 못하고 사라진 실행(화면용 순수 함수).
 * prev는 화면이 마지막으로 본 상태다(재시작 전 값을 모르면 없음)
 */
export function lostByRestart(prev: Pick<SyncStatus, "runs" | "serverStartedAt"> | null | undefined, next: SyncStatus): RunInfo[] {
  if (!prev?.serverStartedAt || !next.serverStartedAt || prev.serverStartedAt === next.serverStartedAt) return [];
  return prev.runs;
}

/**
 * 마지막 동기화 시각을 나눠 두는 키. GitLab은 "종류|원본 루트|대상 루트", 도구는 "종류|연결 이름|연결 이름"(이력의 mapping 그대로).
 * mapping이 없으면 그 종류 전체(예: 도구의 기준선 잡기). 방향은 넣지 않는다(어느 방향으로 써도 양쪽 비교 결과가 바뀐다)
 */
export const writeScope = (kind: AnyKind, m?: GroupMapping) => (m ? `${kind}|${m.source}|${m.target}` : kind);

// a와 b가 같은 그룹이거나 한쪽이 다른 쪽의 하위 그룹이면 true
const nested = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/**
 * 한 비교 화면(종류·매핑)의 결과를 바꾸는 쓰기 중 가장 최근 시각(화면용 순수 함수).
 * 전체 그룹 모드·인스턴스 종류(사용자)는 어느 매핑의 쓰기든, 그룹 매핑 화면은 그 매핑·종류 전체·전체 그룹 모드(사용자) 쓰기와
 * source 경로가 상위·하위로 겹치는 매핑의 쓰기를 본다(전체 그룹 모드 쓰기는 최상위 그룹별 "종류|루트|루트"로 남는다, lib/kinds/all.ts).
 * 도구(Jenkins·Nexus)는 연결 이름이라 같은 이름만 본다
 */
export function viewLastWrite(map: Record<string, string> | undefined, kind: AnyKind, mapping?: GroupMapping): string | undefined {
  const any = !mapping || mapping.source === ALL_MAPPING.source || INSTANCE_KINDS.includes(kind as Kind);
  const own = mapping && [writeScope(kind, mapping), writeScope(kind, ALL_MAPPING)];
  const gitlab = laneOf(kind) === "gitlab";
  const overlaps = (k: string) => gitlab && k.startsWith(`${kind}|`) && nested(k.split("|")[1], mapping!.source);
  let last: string | undefined;
  for (const [k, at] of Object.entries(map ?? {})) {
    const hit = k === kind || (any ? k.startsWith(`${kind}|`) : own!.includes(k) || overlaps(k));
    if (hit && (!last || at > last)) last = at;
  }
  return last;
}

/** 구역에 실행 중이거나 기다리는 작업이 있는지 (화면용 순수 함수) */
export const laneBusy = (s: SyncStatus, lane: Lane) => s.runs.some((r) => r.lane === lane) || s.lanes[lane].queued > 0;

const emptyLane = (): LaneStatus => ({ queued: 0, nextAutoAt: null, lastAuto: null, autoRunning: false, autoSince: null });

// 스케줄러(instrumentation)와 route handler가 서로 다른 모듈 인스턴스로 로드되어도 같은 값을 보도록 globalThis에 둔다.
// 이름을 바꿔(v3: recent가 목록) 개발 서버가 옛 모양의 값을 이어 쓰지 않게 한다
const store = globalThis as typeof globalThis & {
  __dxStatus3?: SyncStatus;
  __dxSchedule3?: Record<string, { armed: string; since: number }>;
  __dxServerStartedAt?: string;
};

export const syncStatus = (store.__dxStatus3 ??= {
  runs: [],
  lanes: { gitlab: emptyLane(), jenkins: emptyLane(), nexus: emptyLane() },
  done: {},
  recent: {},
});

/** 서버 프로세스가 뜬 시각(개발 서버가 모듈을 다시 로드해도 유지) */
export const serverStartedAt = (store.__dxServerStartedAt ??= new Date().toISOString());

const schedules = (store.__dxSchedule3 ??= {});

/**
 * 자동 실행 단위(GitLab 구역, Jenkins·Nexus 연결 쌍)의 주기를 세기 시작한 시각과 다음 실행 예정 시각.
 * 켜거나 주기를 바꾼 시점부터 한 주기를 센다 (켜자마자 전체 동기화가 도는 것을 막는다).
 * active가 false면(자동 대상이 아님) 예정 시각은 null.
 */
export function armSchedule(key: string, o: { syncEnabled: boolean; intervalMinutes: number }, active: boolean): { since: number; nextAt: number | null } {
  const s = (schedules[key] ??= { armed: "", since: 0 });
  const state = `${o.syncEnabled}:${o.intervalMinutes}:${active}`;
  if (state !== s.armed) {
    s.armed = state;
    s.since = Date.now();
  }
  return { since: s.since, nextAt: o.syncEnabled && o.intervalMinutes > 0 && active ? s.since + o.intervalMinutes * 60_000 : null };
}

/** 자동 실행이 끝난 시각부터 다음 주기를 센다(실행이 주기보다 길어도 쉬는 시간이 생기게) */
export function restartSchedule(key: string) {
  (schedules[key] ??= { armed: "", since: 0 }).since = Date.now();
}
