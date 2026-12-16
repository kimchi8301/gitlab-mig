import { AsyncLocalStorage } from "node:async_hooks";

/**
 * 비교 진행률. mapLimit가 나눠 도는 단위(프로젝트·항목 등)를 세어 0~1로 쌓는다.
 * 중첩된 mapLimit는 바깥 항목 하나의 몫을 다시 나눠 가지므로, 단계 수를 미리 몰라도 끝까지 줄지 않고 늘어난다.
 * 목록을 처음 읽는 동안처럼 mapLimit 밖의 시간은 세지 않는다.
 */
type Tracker = { done: number };
type Slot = { tracker: Tracker; share: number; allocated: number; added: number };

const als = new AsyncLocalStorage<Slot>();

// route handler끼리 모듈 인스턴스가 달라도 같은 값을 보도록 globalThis에 둔다
const g = globalThis as typeof globalThis & { __dxCompareProgress?: Map<string, Tracker> };
const running = (g.__dxCompareProgress ??= new Map());

/** 화면이 같은 키(종류|매핑|방향)로 진행률을 찾을 수 있게 등록하고 비교를 돈다 */
export async function withProgress<T>(viewKey: string, fn: () => Promise<T>): Promise<T> {
  const tracker: Tracker = { done: 0 };
  running.set(viewKey, tracker);
  try {
    return await als.run({ tracker, share: 1, allocated: 0, added: 0 }, fn);
  } finally {
    if (running.get(viewKey) === tracker) running.delete(viewKey);
  }
}

/** 진행 중인 비교의 진행률(%, 0~99) */
export function compareProgress(): Record<string, number> {
  return Object.fromEntries([...running].map(([k, t]) => [k, Math.min(99, Math.floor(t.done * 100))]));
}

/**
 * mapLimit 항목 하나를 진행률에 넣어 돈다. 진행률을 세는 중이 아니면 그냥 돈다.
 * count는 이번 mapLimit의 항목 수로, 부모 몫 중 아직 나눠주지 않은 만큼을 똑같이 나눈다.
 */
export function progressScope(count: number): (<R>(fn: () => Promise<R>) => Promise<R>) | null {
  const parent = als.getStore();
  if (!parent || count === 0) return null;
  const each = (parent.share - parent.allocated) / count;
  parent.allocated = parent.share;
  return async (fn) => {
    const slot: Slot = { tracker: parent.tracker, share: each, allocated: 0, added: 0 };
    const r = await als.run(slot, fn);
    // 하위 단계가 이미 더한 만큼을 빼고 나머지 몫을 채운다
    parent.tracker.done += each - slot.added;
    parent.added += each;
    return r;
  };
}
