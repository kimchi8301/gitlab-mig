"use client";

import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import { useApi } from "@/lib/client";
import type { Direction, PublicConfig } from "@/lib/types";

type AppState = {
  config?: PublicConfig;
  configError?: string;
  reloadConfig(): void;
  mappingIndex: number;
  setMappingIndex(i: number): void;
  direction: Direction;
  setDirection(d: Direction): void;
};

const Ctx = createContext<AppState | null>(null);
const EVENT = "dx-storage";

/** 브라우저에 남기는 화면 선택값(매핑·방향). 서버 렌더링 때는 기본값을 쓴다. */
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

export function AppStateProvider({ children }: { children: ReactNode }) {
  const { data: config, error: configError, reload } = useApi<PublicConfig>("/api/settings");
  const [mapping, setMapping] = useStored("dx.mapping", "0");
  const [direction, setDirection] = useStored("dx.direction", "forward");
  const count = config?.groupMappings.length ?? 0;
  const index = Number(mapping);

  return (
    <Ctx.Provider
      value={{
        config,
        configError,
        reloadConfig: reload,
        // 매핑을 지워 범위를 벗어나면 첫 번째로 되돌린다
        mappingIndex: index < count ? index : 0,
        setMappingIndex: (i) => setMapping(String(i)),
        direction: direction === "reverse" ? "reverse" : "forward",
        setDirection,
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
