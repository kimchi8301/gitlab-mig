import fs from "node:fs";
import path from "node:path";
import { ALL_MAPPING, INSTANCE_KINDS } from "./all-groups";
import { DATA_DIR } from "./config";
import type { Snap } from "./conflict";
import type { Kind, Side } from "./types";

/**
 * GitLab 종류의 기준선 키. 매핑(source|target)으로 묶어 방향과 무관하게 같은 키를 쓴다.
 * 인스턴스 단위 종류(사용자)는 매핑과 무관하게 고정 키 하나만 쓴다(매핑마다 따로 두면 다른 매핑 화면에서 거짓 충돌이 난다)
 */
export const baselineKey = (mapping: { source: string; target: string }, kind: Kind, itemKey: string) => {
  const m = INSTANCE_KINDS.includes(kind) ? ALL_MAPPING : mapping;
  return `${kind}|${m.source}|${m.target}|${itemKey}`;
};

/**
 * 예전에는 인스턴스 단위 종류도 매핑별 키로 남겼다. 그중 가장 최근 관측을 고정 키로 옮겨
 * 고친 뒤 첫 비교에서 기준선이 없어 대상 쪽 수정을 놓치지(충돌 판정 누락) 않게 한다
 */
function adoptLegacyInstanceKeys(data: Record<string, Baseline>) {
  for (const [key, value] of Object.entries(data)) {
    const [kind, source, target] = key.split("|", 3);
    if (!INSTANCE_KINDS.includes(kind as Kind) || (source === ALL_MAPPING.source && target === ALL_MAPPING.target)) continue;
    const fixed = baselineKey(ALL_MAPPING, kind as Kind, key.slice(kind.length + source.length + target.length + 3));
    if ((data[fixed]?.at ?? -1) < (value.at ?? 0)) data[fixed] = value;
    delete data[key];
  }
}

/**
 * 기준선: 항목을 마지막으로 맞췄을 때(또는 처음 같다고 확인했을 때) 양쪽의 필드 해시.
 * 이후 어느 쪽이 바뀌었는지 가려 덮어쓰기 충돌을 찾는 데 쓴다.
 * at: 이 기준선을 만든 관측(비교·쓰기 확인)이 시작된 시각(ms). 더 늦게 끝난 옛 관측이 새 기준선을 덮지 않게 한다.
 */
export type Baseline = Partial<Record<Side, Snap>> & { at?: number };

/** 저장소 이름별 파일. GitLab은 baseline.json, 도구는 baseline-<도구>.json(Nexus 파일 수가 많아 따로 둔다) */
export type BaselineStore = "gitlab" | "jenkins" | "nexus";

const fileOf = (store: BaselineStore) => path.join(DATA_DIR, store === "gitlab" ? "baseline.json" : `baseline-${store}.json`);

// 스케줄러(instrumentation)와 route handler가 서로 다른 모듈 인스턴스로 로드되므로, 캐시를 globalThis에 두어
// 한쪽이 쓴 기준선을 다른 쪽이 옛 캐시로 덮어쓰지 않게 한다
type StoreState = { data: Record<string, Baseline>; timer?: ReturnType<typeof setTimeout>; writing?: Promise<void>; dirty: boolean };
const g = globalThis as typeof globalThis & { __dxBaselines2?: Partial<Record<BaselineStore, StoreState>> };
const stores = (g.__dxBaselines2 ??= {});

function load(store: BaselineStore): StoreState {
  let st = stores[store];
  if (!st) {
    const file = fileOf(store);
    let data: Record<string, Baseline> = {};
    if (fs.existsSync(file)) {
      try {
        data = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Baseline>;
      } catch (e) {
        // 잘린 파일로 그 도구의 비교가 모두 멈추지 않게, 옆에 보관하고 빈 기준선으로 시작한다(기준선 없는 다름은 충돌로 안전하게 남는다)
        const keep = `${file}.broken-${Date.now()}`;
        fs.renameSync(file, keep);
        console.error(`[기준선] ${file} 을 읽지 못해 ${keep} 로 옮기고 새로 시작합니다: ${(e as Error).message}`);
      }
    }
    if (store === "gitlab") adoptLegacyInstanceKeys(data);
    st = { data, dirty: false };
    stores[store] = st;
  }
  return st;
}

export function getBaseline(key: string, store: BaselineStore = "gitlab"): Baseline | undefined {
  return load(store).data[key];
}

const WRITE_DELAY_MS = 1000;

/**
 * 파일 쓰기는 모아서 1초 뒤 비동기로, 임시 파일에 쓴 뒤 이름을 바꿔(원자적) 한다.
 * 큰 기준선(Nexus 수십만 건)을 쓰는 동안 다른 구역의 요청 처리가 멈추지 않게 하고, 쓰는 도중 꺼져도 파일이 깨지지 않게 한다.
 */
function scheduleWrite(store: BaselineStore, st: StoreState) {
  st.dirty = true;
  if (st.timer) return;
  st.timer = setTimeout(() => {
    st.timer = undefined;
    st.writing = (st.writing ?? Promise.resolve()).then(async () => {
      if (!st.dirty) return;
      st.dirty = false;
      const file = fileOf(store);
      const tmp = `${file}.tmp-${process.pid}`;
      try {
        await fs.promises.mkdir(DATA_DIR, { recursive: true });
        await fs.promises.writeFile(tmp, JSON.stringify(st.data), { mode: 0o600 });
        await fs.promises.rename(tmp, file);
      } catch (e) {
        console.error(`[기준선] ${file} 쓰기 실패(다시 시도): ${(e as Error).message}`);
        scheduleWrite(store, st);
      }
    });
  }, WRITE_DELAY_MS);
}

// 쓰기를 1초 미루는 사이 서버가 끝나도 기준선이 사라지지 않게, 끝날 때 남은 것을 바로 쓴다
const exitHook = g as { __dxBaselineExitHook?: boolean };
if (!exitHook.__dxBaselineExitHook) {
  exitHook.__dxBaselineExitHook = true;
  const flush = () => {
    for (const [store, st] of Object.entries(stores) as [BaselineStore, StoreState][]) {
      if (!st.dirty && !st.timer) continue;
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(fileOf(store), JSON.stringify(st.data), { mode: 0o600 });
        st.dirty = false;
      } catch (e) {
        console.error(`[기준선] 종료 전 쓰기 실패: ${(e as Error).message}`);
      }
    }
  };
  process.once("beforeExit", flush);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      flush();
      // 서버(Next)가 자기 종료 처리를 걸어 두었으면 그쪽에 맡기고, 아무도 없으면 기본 동작처럼 끝낸다
      if (process.listenerCount(sig) === 0) process.exit(130);
    });
  }
}

// 키 순서(정방향 {source,target} / 역방향 {target,source})와 at 을 무시하고 값만 비교한다
const sameSide = (x: Snap | undefined, y: Snap | undefined) => {
  if (!x || !y) return x === y;
  const kx = Object.keys(x);
  return kx.length === Object.keys(y).length && kx.every((k) => x[k] === y[k]);
};
const sameValue = (a: Baseline | undefined, b: Baseline) => !!a && sameSide(a.source, b.source) && sameSide(a.target, b.target);

/**
 * 기준선을 기록한다. observedAt(관측을 시작한 시각)이 이미 있는 기준선보다 이르면 덮어쓰지 않는다
 * (15분 걸린 비교가 그 사이 동기화가 남긴 새 기준선을 옛 관측으로 되돌리지 않게).
 */
export function setBaselines(entries: [string, Baseline][], store: BaselineStore = "gitlab", observedAt = Date.now()) {
  const st = load(store);
  let dirty = false;
  for (const [key, value] of entries) {
    const prev = st.data[key];
    if (prev?.at && prev.at > observedAt) continue;
    if (prev && sameValue(prev, value)) continue;
    st.data[key] = { ...value, at: observedAt };
    dirty = true;
  }
  if (dirty) scheduleWrite(store, st);
}
