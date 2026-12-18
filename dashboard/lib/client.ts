"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { viewLastWrite } from "./status";
import type { AnyKind, DiffItem, Direction, GroupMapping, Side, Summary } from "./types";

export type DiffResponse = {
  kind: AnyKind;
  direction: Direction;
  /** Jenkins·Nexus 응답: 연결 쌍 이름 */
  pair?: string;
  /** 서버가 이 비교를 시작한 시각(ISO). basis가 없는 옛 저장 결과에서만 마지막 동기화 시각과 비교한다 */
  comparedAt?: string;
  /** 이 비교의 쓰기 범위(GitLab 매핑, 전체 그룹 모드는 "*", 도구는 연결 이름) */
  scope?: GroupMapping;
  /** 비교를 시작할 때 이 범위의 마지막 동기화 시각(없으면 ""). /api/status의 지금 값과 다르면 낡은 결과다 */
  basis?: string;
  /** 도구: 전체 동기화 한 번에 쓰는 최대 건수(나머지는 다음 실행) */
  maxPerRun?: number;
  /** 동일 항목이 많아 items에서 뺐으면 true (건수는 summary.same) */
  sameOmitted?: boolean;
  /** 차이 항목이 많아 items에서 잘라낸 건수(도구) */
  truncated?: number;
  /** 전체 그룹 모드면 root는 빈 문자열이고 항목의 scopeRel에 루트 포함 경로가 들어 있다 */
  origin: { side: Side; url: string; root: string };
  dest: { side: Side; url: string; root: string };
  /** 전체 그룹 모드 응답 */
  all?: boolean;
  /** 전체 그룹 모드에서 비교한 원본 최상위 그룹(사용자처럼 인스턴스 전체 종류는 빈 배열) */
  groups?: string[];
  summary: Summary;
  items: DiffItem[];
};

// 비교 요청은 수 초~수십 분이 걸린다. 개요 화면처럼 여러 개를 한꺼번에 보내면 브라우저의 호스트당 연결 수(6개)를
// 다 써서 스위치·동기화 버튼의 요청이 뒤로 밀리므로, 비교는 동시에 두 개까지만 보낸다.
// 자리는 구역(GitLab·Jenkins·Nexus)마다 따로 둬, 오래 걸리는 Nexus 비교가 GitLab 비교를 줄 세우지 않게 한다(합계 최대 4개).
const MAX_PARALLEL_DIFFS = { gitlab: 2, jenkins: 1, nexus: 1 } as const;
type SlotLane = keyof typeof MAX_PARALLEL_DIFFS;
const slots: Record<SlotLane, { active: number; waiting: (() => void)[] }> = {
  gitlab: { active: 0, waiting: [] },
  jenkins: { active: 0, waiting: [] },
  nexus: { active: 0, waiting: [] },
};

const laneOfUrl = (url: string): SlotLane => {
  const kind = new URLSearchParams(url.split("?")[1] ?? "").get("kind");
  return kind === "jenkins" || kind === "nexus" ? kind : "gitlab";
};

async function diffSlot<T>(lane: SlotLane, fn: () => Promise<T>): Promise<T> {
  const s = slots[lane];
  if (s.active >= MAX_PARALLEL_DIFFS[lane]) await new Promise<void>((resolve) => s.waiting.push(() => resolve()));
  s.active++;
  try {
    return await fn();
  } finally {
    s.active--;
    s.waiting.shift()?.();
  }
}

/** keep: 보내고 나면 signal로 끊지 않는다(차례를 기다리는 중일 때만 취소) */
type Init = { method: string; body?: unknown; signal?: AbortSignal; keep?: boolean };

export function api<T>(url: string, init?: Init): Promise<T> {
  const sent = init?.keep ? { ...init, signal: undefined } : init;
  if (!url.startsWith("/api/diff")) return request<T>(url, sent);
  return diffSlot(laneOfUrl(url), () => {
    // 차례를 기다리는 동안 화면이 바뀌어 필요 없어진 요청은 보내지 않는다
    init?.signal?.throwIfAborted();
    return request<T>(url, sent);
  });
}

async function request<T>(url: string, init?: Init): Promise<T> {
  const res = await fetch(url, {
    method: init?.method ?? "GET",
    headers: init?.body === undefined ? undefined : { "Content-Type": "application/json" },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
    signal: init?.signal,
  });
  const data = await res.json().catch(() => ({ error: `응답을 읽지 못했습니다 (HTTP ${res.status})` }));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  // 연결·매핑을 바꾸면 같은 주소라도 다른 대상을 가리키므로 저장한 비교 결과를 버린다
  if (init?.method === "PUT") clearSavedResults();
  return data as T;
}

// 비교 결과(GitLab·도구 비교, 토큰 현황)는 마지막 응답을 브라우저에 저장해 두고, 화면을 다시 열거나 새로고침해도 그대로 보여준다.
// 다시 가져오는 것은 reload(다시 비교 버튼, 동기화 완료 후)나 refresh 값이 바뀔 때뿐이다.
// 저장한 결과로 동기화를 눌러도 서버가 실행 시점에 다시 비교해 쓸 항목을 정하므로 옛 결과대로 쓰지 않는다.
const STORE_PREFIX = "dx:result:";
/** 저장한 결과가 바뀌면 알린다(다른 탭 제목의 건수 등이 따라 바뀌게) */
const SAVED_EVENT = "dx:saved";
type Saved = { at: string; data: unknown };
const saved = new Map<string, Saved>();
const cacheKey = (url: string) => (url.startsWith("/api/diff") || url.startsWith("/api/tokens") ? url : null);

function readSaved(ck: string): Saved | undefined {
  if (!saved.has(ck)) {
    try {
      const raw = localStorage.getItem(STORE_PREFIX + ck);
      if (raw) saved.set(ck, JSON.parse(raw) as Saved);
    } catch {
      // 깨진 값은 없는 것으로 본다
    }
  }
  return saved.get(ck);
}

/**
 * at은 요청을 보낸 시각이다. 화면을 떠나도 끝까지 받는 요청(keep)이 늦게 끝나 더 최근 결과(예: 동기화 뒤 비교)를
 * 덮어쓰지 않게, 저장된 것보다 먼저 보낸 요청의 결과는 버리고 저장된 최근 결과를 돌려준다.
 */
function writeSaved(ck: string, data: unknown, at: string): Saved {
  const prev = readSaved(ck);
  if (prev && prev.at > at) return prev;
  const v = { at, data };
  saved.set(ck, v);
  window.dispatchEvent(new Event(SAVED_EVENT));
  try {
    localStorage.setItem(STORE_PREFIX + ck, JSON.stringify(v));
  } catch {
    // 저장 용량을 넘으면 이 탭의 메모리에만 둔다
  }
  return v;
}

export function clearSavedResults() {
  saved.clear();
  window.dispatchEvent(new Event(SAVED_EVENT));
  for (const k of Object.keys(localStorage)) if (k.startsWith(STORE_PREFIX)) localStorage.removeItem(k);
}

/**
 * 보여 주는 비교 결과 뒤에 이 화면 범위의 동기화가 있었는지. lastWrite는 /api/status의 범위별 마지막 동기화 시각이다(아직 못 읽었으면 undefined).
 * 서버가 준 basis(비교 시작 때의 값)와 지금 값이 다르면 낡은 것으로 본다(시계와 무관).
 * basis가 없는 옛 저장 결과만 비교 시작 시각(없으면 받은 시각, 브라우저 시계)이 마지막 동기화보다 먼저인지로 잰다
 */
export function isStaleDiff(data: DiffResponse | undefined, savedAt: string | undefined, lastWrite: Record<string, string> | undefined) {
  if (!data || !lastWrite) return false;
  const current = viewLastWrite(lastWrite, data.kind, data.scope);
  if (data.scope && data.basis !== undefined) return (current ?? "") !== data.basis;
  const at = data.comparedAt ?? savedAt;
  return !!current && !!at && at < current;
}

/**
 * 고른 키 중 대상에서 지우거나 되감는 항목 수(확인창 경고용). 강제 push를 켠 저장소 ref만 해당한다(lib/kinds/repos.ts):
 * 대상 전용 브랜치·태그(원본 쪽 커밋 "없음")는 삭제, "대상이 앞섬" 브랜치는 원본 커밋으로 되감기
 */
export function destructiveCounts(items: DiffItem[], keys: Iterable<string>): { remove: number; rewind: number } {
  const want = new Set(keys);
  let remove = 0;
  let rewind = 0;
  for (const i of items) {
    if (i.status !== "extra" || !want.has(i.key)) continue;
    if (i.changes.some((c) => c.from === "없음")) remove++;
    else rewind++;
  }
  return { remove, rewind };
}

/** 저장해 둔 비교 결과(없으면 undefined). 비교를 새로 보내지 않고, 저장 결과가 바뀌면 다시 그린다 */
export function useSavedResult<T>(url: string | null): T | undefined {
  const subscribe = useCallback((cb: () => void) => {
    window.addEventListener(SAVED_EVENT, cb);
    return () => window.removeEventListener(SAVED_EVENT, cb);
  }, []);
  return useSyncExternalStore(
    subscribe,
    () => (url ? (readSaved(url)?.data as T | undefined) : undefined),
    () => undefined,
  );
}

/**
 * url이 바뀌면 저장한 결과가 있으면 그것을, 없으면 가져온다. reload를 부르거나 refresh 값이 바뀌면 다시 가져온다.
 * url이 null이면 쉬는 상태. savedAt은 보여주는 결과를 받은 시각이다.
 */
export function useApi<T>(url: string | null, method: "GET" | "POST" = "GET", refresh = 0) {
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ key: string; data?: T; error?: string; at?: string }>({ key: "" });
  const key = url ? `${url}#${tick}:${refresh}` : "";
  // 마지막으로 처리한 다시 가져오기 요청. 같은 값이면 저장한 결과를 쓴다(개발 모드의 이중 실행에도 다시 가져오지 않게)
  const handled = useRef(`${tick}:${refresh}`);

  useEffect(() => {
    if (!url) return;
    const ck = method === "GET" ? cacheKey(url) : null;
    const forced = handled.current !== `${tick}:${refresh}`;
    handled.current = `${tick}:${refresh}`;
    const kept = ck && !forced ? readSaved(ck) : undefined;
    if (kept) {
      setState({ key, data: kept.data as T, at: kept.at });
      return;
    }
    let alive = true;
    // 주소가 바뀌거나 화면을 떠나면 차례를 기다리던 비교는 보내지 않는다.
    // 이미 보낸 비교·토큰 조회는 끝까지 받아 저장한다(메뉴를 옮겼다 돌아와도 다시 비교하지 않게. 서버는 같은 비교를 하나로 묶는다)
    const abort = new AbortController();
    const sentAt = new Date().toISOString();
    api<T>(url, { method, signal: abort.signal, keep: !!ck }).then(
      (data) => {
        const v = ck ? writeSaved(ck, data, sentAt) : { at: sentAt, data };
        if (alive) setState({ key, data: v.data as T, at: v.at });
      },
      (e: Error) => alive && setState({ key, error: e.message }),
    );
    return () => {
      alive = false;
      abort.abort();
    };
  }, [url, method, key, tick, refresh]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  const loading = !!url && state.key !== key;
  // 다시 가져오는 동안에는 같은 주소의 이전 데이터를 유지해 화면이 깜빡이지 않게 한다
  const same = !!url && state.key.startsWith(`${url}#`) && state.data !== undefined;
  return {
    data: same ? state.data : undefined,
    savedAt: same ? state.at : undefined,
    error: loading ? undefined : state.error,
    loading,
    reload,
  };
}
