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

const FILE = path.join(DATA_DIR, "baseline.json");

let cache: Record<string, Baseline> | undefined;

function load(): Record<string, Baseline> {
  if (!cache) {
    cache = fs.existsSync(FILE) ? (JSON.parse(fs.readFileSync(FILE, "utf8")) as Record<string, Baseline>) : {};
  }
  return cache;
}

export function getBaseline(key: string): Baseline | undefined {
  return load()[key];
}

/** 바뀐 것이 있을 때만 파일에 쓴다 */
export function setBaselines(entries: [string, Baseline][]) {
  const all = load();
  let dirty = false;
  for (const [key, value] of entries) {
    if (JSON.stringify(all[key]) === JSON.stringify(value)) continue;
    all[key] = value;
    dirty = true;
  }
  if (!dirty) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(all), { mode: 0o600 });
}
