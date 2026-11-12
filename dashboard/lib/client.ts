"use client";

import { useCallback, useEffect, useState } from "react";
import type { DiffItem, Direction, Kind, Side, Summary } from "./types";

export type DiffResponse = {
  kind: Kind;
  direction: Direction;
  origin: { side: Side; url: string; root: string };
  dest: { side: Side; url: string; root: string };
  summary: Summary;
  items: DiffItem[];
};

export async function api<T>(url: string, init?: { method: string; body?: unknown }): Promise<T> {
  const res = await fetch(url, {
    method: init?.method ?? "GET",
    headers: init?.body === undefined ? undefined : { "Content-Type": "application/json" },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({ error: `응답을 읽지 못했습니다 (HTTP ${res.status})` }));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data as T;
}

/** url이 바뀌거나 reload를 부르면 다시 가져온다. url이 null이면 쉬는 상태. */
export function useApi<T>(url: string | null, method: "GET" | "POST" = "GET") {
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>({ key: "" });
  const key = url ? `${url}#${tick}` : "";

  useEffect(() => {
    if (!url) return;
    let alive = true;
    api<T>(url, { method }).then(
      (data) => alive && setState({ key, data }),
      (e: Error) => alive && setState({ key, error: e.message }),
    );
    return () => {
      alive = false;
    };
  }, [url, method, key]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  const loading = !!url && state.key !== key;
  return {
    // 다시 불러오는 동안에는 이전 데이터를 유지해 화면이 깜빡이지 않게 한다
    data: url && state.key.startsWith(`${url}#`) ? state.data : undefined,
    error: loading ? undefined : state.error,
    loading,
    reload,
  };
}
