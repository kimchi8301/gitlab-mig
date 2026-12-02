import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config";
import type { Snap } from "./conflict";
import type { Side } from "./types";

/**
 * 기준선: 항목을 마지막으로 맞췄을 때(또는 처음 같다고 확인했을 때) 양쪽의 필드 해시.
 * 이후 어느 쪽이 바뀌었는지 가려 덮어쓰기 충돌을 찾는 데 쓴다.
 */
export type Baseline = Partial<Record<Side, Snap>>;

/** 저장소 이름별 파일. GitLab은 baseline.json, 도구는 baseline-<도구>.json(Nexus 파일 수가 많아 따로 둔다) */
export type BaselineStore = "gitlab" | "jenkins" | "nexus";

const fileOf = (store: BaselineStore) => path.join(DATA_DIR, store === "gitlab" ? "baseline.json" : `baseline-${store}.json`);

// 스케줄러(instrumentation)와 route handler가 서로 다른 모듈 인스턴스로 로드되므로, 캐시를 globalThis에 두어
// 한쪽이 쓴 기준선을 다른 쪽이 옛 캐시로 덮어쓰지 않게 한다
const g = globalThis as typeof globalThis & { __dxBaselines?: Partial<Record<BaselineStore, Record<string, Baseline>>> };
const caches = (g.__dxBaselines ??= {});

function load(store: BaselineStore): Record<string, Baseline> {
  let cache = caches[store];
  if (!cache) {
    const file = fileOf(store);
    cache = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Baseline>) : {};
    caches[store] = cache;
  }
  return cache;
}

export function getBaseline(key: string, store: BaselineStore = "gitlab"): Baseline | undefined {
  return load(store)[key];
}

/** 바뀐 것이 있을 때만 파일에 쓴다 */
export function setBaselines(entries: [string, Baseline][], store: BaselineStore = "gitlab") {
  const all = load(store);
  let dirty = false;
  for (const [key, value] of entries) {
    if (JSON.stringify(all[key]) === JSON.stringify(value)) continue;
    all[key] = value;
    dirty = true;
  }
  if (!dirty) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(fileOf(store), JSON.stringify(all), { mode: 0o600 });
}
