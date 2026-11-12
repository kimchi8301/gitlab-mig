"use client";

import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import { toast } from "sonner";
import { api, useApi } from "@/lib/client";
import type { Direction, Options, PublicConfig } from "@/lib/types";

type AppState = {
  config?: PublicConfig;
  configError?: string;
  reloadConfig(): void;
  mappingIndex: number;
  setMappingIndex(i: number): void;
  direction: Direction;
  setDirection(d: Direction): void;
  /** 상단 바에서 바꾸는 옵션(켬/끔·방향·주기)을 바로 저장한다 */
  updateOptions(patch: Partial<Options>): Promise<void>;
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

export function AppStateProvider({ children }: { children: ReactNode }) {
  const { data: config, error: configError, reload } = useApi<PublicConfig>("/api/settings");
  const [mapping, setMapping] = useStored("dx.mapping", "0");
  const count = config?.groupMappings.length ?? 0;
  const index = Number(mapping);

  const updateOptions = async (patch: Partial<Options>) => {
    if (!config) return;
    try {
      await api<PublicConfig>("/api/settings", {
        method: "PUT",
        body: {
          source: { url: config.source.url },
          target: { url: config.target.url },
          groupMappings: config.groupMappings,
          options: { ...config.options, ...patch },
        },
      });
      reload();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  return (
    <Ctx.Provider
      value={{
        config,
        configError,
        reloadConfig: reload,
        // 매핑을 지워 범위를 벗어나면 첫 번째로 되돌린다
        mappingIndex: index < count ? index : 0,
        setMappingIndex: (i) => setMapping(String(i)),
        direction: config?.options.direction ?? "forward",
        setDirection: (d) => void updateOptions({ direction: d }),
        updateOptions,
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
