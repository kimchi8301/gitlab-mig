"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { toast } from "sonner";
import { api, useApi } from "@/lib/client";
import { laneBusy, LANES, laneOf, lostByRestart, type RunInfo, type SyncStatus } from "@/lib/status";
import { KINDS, type AnyKind, type Direction, type Options, type PublicConfig } from "@/lib/types";

export type MappingChoice = number | "all";

type AppState = {
  config?: PublicConfig;
  configError?: string;
  reloadConfig(): void;
  /** 설정한 그룹 매핑 번호, 또는 "all"(원본 최상위 그룹 전체) */
  mappingIndex: MappingChoice;
  setMappingIndex(i: MappingChoice): void;
  direction: Direction;
  setDirection(d: Direction): void;
  /** 상단 바에서 바꾸는 옵션(켬/끔·방향·주기)을 바로 저장한다 */
  updateOptions(patch: Partial<Options>): Promise<boolean>;
  /** 3초마다 읽는 서버 실행 상태. 아직 읽지 못했으면 null */
  status: SyncStatus | null;
  /** 실행 상태를 읽지 못하고 있으면 true (서버 중지·재시작 등) */
  statusError: boolean;
  /** 실행을 시작하거나 끝낸 직후, 다음 폴링을 기다리지 않고 상태를 바로 다시 읽는다 */
  refreshStatus(): void;
  /** 서버가 재시작되어 끝을 알리지 못하고 사라진 실행(화면이 마지막으로 본 실행 중 목록). 닫으면 비운다 */
  interrupted: RunInfo[];
  dismissInterrupted(): void;
};

const Ctx = createContext<AppState | null>(null);
const EVENT = "dx-storage";

/** 브라우저에 남기는 화면 선택값(매핑). 서버 렌더링 때는 기본값을 쓴다. */
function useStored(key: string, fallback: string): [string, (v: string) => void] {
  const value = useSyncExternalStore(
    (onChange) => {
      window.addEventListener(EVENT, onChange);
      window.addEventListener("storage", onChange);
      return () => {
        window.removeEventListener(EVENT, onChange);
        window.removeEventListener("storage", onChange);
      };
    },
    () => window.localStorage.getItem(key) ?? fallback,
    () => fallback,
  );
  const set = (v: string) => {
    window.localStorage.setItem(key, v);
    window.dispatchEvent(new Event(EVENT));
  };
  return [value, set];
}

const STATUS_POLL_MS = 3000;
/** 이 탭이 마지막으로 본 실행 목록과 서버 시작 시각. 새로고침해도 서버 재시작을 알아차리게 탭 저장소에 둔다 */
const SEEN_KEY = "dx.seenRuns";
type Seen = Pick<SyncStatus, "runs" | "serverStartedAt">;

function readSeen(): Seen | null {
  try {
    return JSON.parse(window.sessionStorage.getItem(SEEN_KEY) ?? "null") as Seen | null;
  } catch {
    return null;
  }
}
/** 실행 중에는 단계가 빨리 바뀌므로 더 자주 읽는다 */
const STATUS_POLL_BUSY_MS = 1000;

// 스위치를 끈 뒤에도 이미 시작된 실행은 끝까지 돌기 때문에 켬/끔과 관계없이 항상 읽는다
function useSyncStatus() {
  const [state, setState] = useState<{ status: SyncStatus | null; error: boolean }>({ status: null, error: false });
  const [interrupted, setInterrupted] = useState<RunInfo[]>([]);
  const [nudge, setNudge] = useState(0);
  const busy = !!state.status && LANES.some((l) => laneBusy(state.status!, l));
  // 마지막으로 반영한 응답. 같은 응답이면 상태를 바꾸지 않아 화면(비교 표 등)을 다시 그리지 않는다
  const lastText = useRef("");
  useEffect(() => {
    let alive = true;
    const load = () =>
      api<SyncStatus>("/api/status").then(
        (status) => {
          if (!alive) return;
          const text = JSON.stringify(status);
          if (text === lastText.current) return;
          lastText.current = text;
          // 서버 시작 시각이 바뀌었으면 그 전에 보던 실행은 끝을 알리지 못하고 사라졌다(서버 재시작)
          const lost = lostByRestart(readSeen(), status);
          if (lost.length) setInterrupted(lost);
          try {
            window.sessionStorage.setItem(SEEN_KEY, JSON.stringify({ runs: status.runs, serverStartedAt: status.serverStartedAt } satisfies Seen));
          } catch {
            // 저장하지 못하면 재시작 안내만 못 한다
          }
          setState({ status, error: false });
        },
        // 실패하면 마지막 값을 "대기 중"으로 보여주지 않도록 비운다
        () => {
          if (!alive) return;
          lastText.current = "";
          setState((s) => (s.error && !s.status ? s : { status: null, error: true }));
        },
      );
    load();
    const timer = setInterval(load, busy ? STATUS_POLL_BUSY_MS : STATUS_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [busy, nudge]);
  const refresh = useCallback(() => setNudge((n) => n + 1), []);
  const dismissInterrupted = useCallback(() => setInterrupted([]), []);
  return { ...state, refresh, interrupted, dismissInterrupted };
}

export function AppStateProvider({ children }: { children: ReactNode }) {
  const { data: config, error: configError, reload } = useApi<PublicConfig>("/api/settings");
  const [mapping, setMapping] = useStored("dx.mapping", "0");
  const count = config?.groupMappings.length ?? 0;
  // 매핑을 지워 범위를 벗어나면 첫 번째로, 매핑이 없으면 전체 그룹으로 되돌린다
  const index: MappingChoice =
    mapping === "all" ? "all" : Number(mapping) < count ? Number(mapping) : count > 0 ? 0 : "all";
  const { status, error: statusError, refresh: refreshStatus, interrupted, dismissInterrupted } = useSyncStatus();

  const updateOptions = async (patch: Partial<Options>) => {
    if (!config) return false;
    try {
      await api<PublicConfig>("/api/settings", { method: "PATCH", body: patch });
      reload();
      return true;
    } catch (e) {
      toast.error(`저장하지 못했습니다: ${(e as Error).message}`);
      return false;
    }
  };

  return (
    <Ctx.Provider
      value={{
        config,
        configError,
        reloadConfig: reload,
        mappingIndex: index,
        setMappingIndex: (i) => setMapping(String(i)),
        direction: config?.options.direction ?? "forward",
        setDirection: (d) => void updateOptions({ direction: d }),
        updateOptions,
        status,
        statusError,
        refreshStatus,
        interrupted,
        dismissInterrupted,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useAppState() {
  const v = useContext(Ctx);
  if (!v) throw new Error("AppStateProvider 밖에서 useAppState를 호출했습니다.");
  return v;
}

/**
 * 서버에서 동기화 실행이 끝날 때마다 fn을 부른다 (다른 탭·자동 실행 포함).
 * kind를 주면 그 종류가 끝났을 때만, whenIdle이면 남은 실행이 모두 끝난 뒤에 한 번만 부른다.
 */
export function useOnSyncDone(fn: () => void, opts: { kind?: AnyKind; whenIdle?: boolean; group?: string } = {}) {
  const { status } = useAppState();
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  });
  const count = !status
    ? undefined
    : opts.kind
      ? (status.done[opts.kind] ?? 0)
      : // GitLab 화면(개요)은 GitLab 종류가 끝났을 때만 다시 비교한다. Jenkins·Nexus 실행으로 GitLab 전체를 다시 읽지 않게
        KINDS.reduce((a, k) => a + (status.done[k] ?? 0), 0);
  // 기다리는 범위는 그 종류의 구역뿐이다(Jenkins 실행 중이라고 GitLab 개요 갱신을 미루지 않는다). 종류가 없으면 GitLab
  // group(도구의 연결 이름)을 주면 그 연결의 실행만 기다린다(prod 쌍이 오래 돌아도 dev 표는 바로 갱신)
  const waiting =
    !!opts.whenIdle &&
    !!status &&
    (opts.group !== undefined
      ? status.runs.some((r) => r.lane === laneOf(opts.kind!) && r.group === opts.group)
      : laneBusy(status, laneOf(opts.kind ?? "repos")));
  const seen = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (count === undefined) return;
    // 처음 본 값은 실행 중이어도 기억한다(실행 도중 연 화면이 그 실행이 끝났을 때 다시 비교하게)
    if (seen.current === undefined) {
      seen.current = count;
      return;
    }
    if (waiting) return;
    if (seen.current !== count) latest.current();
    seen.current = count;
  }, [count, waiting]);
}
