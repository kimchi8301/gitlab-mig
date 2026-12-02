import type { AnyKind, Direction } from "./types";

/** compare: 쓸 항목을 고르는 중, write: 대상에 쓰는 중, verify: 쓴 뒤 양쪽을 다시 읽어 기준선을 남기는 중 */
export type SyncPhase = "compare" | "write" | "verify";

/** 지금 무엇이 돌고 있는지, 자동 실행이 언제 도는지. 상단 표시용이며 서버 메모리에만 둔다. */
export type SyncStatus = {
  running: null | {
    kind: AnyKind;
    group: string;
    direction: Direction;
    trigger: "manual" | "auto";
    startedAt: string;
    phase: SyncPhase;
    /** 이번 실행에서 쓰는 항목 수 (compare 단계에서는 0) */
    items: number;
  };
  /** 앞선 실행이 끝나기를 기다리는 요청 수 */
  queued: number;
  /** 종류별로 끝난 실행 횟수. 화면은 이 값이 바뀌면 다시 비교한다 */
  done: Partial<Record<AnyKind, number>>;
  /** 자동 실행이 꺼져 있으면 null */
  nextAutoAt: string | null;
  lastAuto: null | { at: string; ok: number; failed: number };
};

// 스케줄러(instrumentation)와 route handler가 서로 다른 모듈 인스턴스로 로드되어도 같은 값을 보도록 globalThis에 둔다
const store = globalThis as typeof globalThis & {
  __dxStatus?: SyncStatus;
  __dxSchedule?: { armed: string; since: number };
};

export const syncStatus = (store.__dxStatus ??= { running: null, queued: 0, done: {}, nextAutoAt: null, lastAuto: null });

const schedule = (store.__dxSchedule ??= { armed: "", since: 0 });

/**
 * 자동 실행 주기를 세기 시작한 시각을 돌려주고, 다음 실행 예정 시각을 맞춘다.
 * 켜거나 주기를 바꾼 시점부터 한 주기를 센다 (켜자마자 전체 동기화가 도는 것을 막는다).
 * 설정을 저장하는 route와 스케줄러가 같은 값을 쓰도록 여기서 관리한다.
 */
export function armSchedule(o: { syncEnabled: boolean; intervalMinutes: number }): number {
  const state = `${o.syncEnabled}:${o.intervalMinutes}`;
  if (state !== schedule.armed) {
    schedule.armed = state;
    schedule.since = Date.now();
  }
  syncStatus.nextAutoAt =
    o.syncEnabled && o.intervalMinutes > 0 ? new Date(schedule.since + o.intervalMinutes * 60_000).toISOString() : null;
  return schedule.since;
}

/** 자동 실행이 끝난 시각부터 다음 주기를 센다 */
export function restartSchedule() {
  schedule.since = Date.now();
}
