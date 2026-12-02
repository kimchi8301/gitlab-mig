"use client";

import { useCallback, useEffect, useState } from "react";
import type { AnyKind, DiffItem, Direction, Side, Summary } from "./types";

export type DiffResponse = {
  kind: AnyKind;
  direction: Direction;
  /** Jenkins·Nexus 응답: 연결 쌍 이름 */
  pair?: string;
  /** 동일 항목이 많아 items에서 뺐으면 true (건수는 summary.same) */
  sameOmitted?: boolean;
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

// 비교 요청은 수 초~수십 초가 걸린다. 개요 화면처럼 여러 개를 한꺼번에 보내면 브라우저의 호스트당 연결 수(6개)를
// 다 써서 스위치·동기화 버튼의 요청이 뒤로 밀리므로, 비교는 동시에 두 개까지만 보낸다.
const MAX_PARALLEL_DIFFS = 2;
let activeDiffs = 0;
const waitingDiffs: (() => void)[] = [];

async function diffSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeDiffs >= MAX_PARALLEL_DIFFS) await new Promise<void>((resolve) => waitingDiffs.push(resolve));
  activeDiffs++;
  try {
    return await fn();
  } finally {
    activeDiffs--;
    waitingDiffs.shift()?.();
  }
}

type Init = { method: string; body?: unknown; signal?: AbortSignal };

export function api<T>(url: string, init?: Init): Promise<T> {
  if (!url.startsWith("/api/diff")) return request<T>(url, init);
  return diffSlot(() => {
    // 차례를 기다리는 동안 화면이 바뀌어 필요 없어진 요청은 보내지 않는다
    init?.signal?.throwIfAborted();
    return request<T>(url, init);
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
  return data as T;
}

// 비교 결과는 마지막 응답을 기억해 두었다가 화면에 다시 들어오면 먼저 보여주고 뒤에서 다시 비교한다.
// 다시 비교하는 동안은 loading이라 동기화 버튼이 잠기므로 옛 결과로 쓰지 않는다.
// 개요의 회차 표시(r)는 키에서 빼 각 화면과 결과를 공유한다.
const diffCache = new Map<string, unknown>();
const cacheKey = (url: string) => (url.startsWith("/api/diff") ? url.replace(/&r=\d+/, "") : null);

/** url이 바뀌거나 reload를 부르면 다시 가져온다. url이 null이면 쉬는 상태. */
export function useApi<T>(url: string | null, method: "GET" | "POST" = "GET") {
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>({ key: "" });
  const key = url ? `${url}#${tick}` : "";

  useEffect(() => {
    if (!url) return;
    let alive = true;
    // 주소가 바뀌거나 화면을 떠나면 진행 중인 요청을 끊어 연결과 비교 슬롯을 비운다
    const abort = new AbortController();
    api<T>(url, { method, signal: abort.signal }).then(
      (data) => {
        const ck = method === "GET" && cacheKey(url);
        if (ck) diffCache.set(ck, data);
        if (alive) setState({ key, data });
      },
      (e: Error) => alive && setState({ key, error: e.message }),
    );
    return () => {
      alive = false;
      abort.abort();
    };
  }, [url, method, key]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  const loading = !!url && state.key !== key;
  return {
    // 다시 불러오는 동안에는 이전 데이터를 유지해 화면이 깜빡이지 않게 한다
    data: !url
      ? undefined
      : state.key.startsWith(`${url}#`) && state.data !== undefined
        ? state.data
        : method === "GET" && cacheKey(url)
          ? (diffCache.get(cacheKey(url)!) as T | undefined)
          : undefined,
    error: loading ? undefined : state.error,
    loading,
    reload,
  };
}
