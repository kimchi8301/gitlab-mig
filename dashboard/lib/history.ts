import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config";
import { writeScope, type RunInfo } from "./status";
import type { GroupMapping, HistoryEntry } from "./types";

const FILE = path.join(DATA_DIR, "history.jsonl");
const INFLIGHT_FILE = path.join(DATA_DIR, "runs-inflight.json");

/** 이력 항목. conflicts: 충돌이라 쓰지 않고 건너뛴 항목 수(자동 실행·전체 동기화, 없으면 0) */
export type RunEntry = HistoryEntry & { conflicts?: number };

/** 서버 재시작으로 끝나지 못한 실행의 이력 결과 action */
export const INTERRUPTED = "중단(서버 재시작)";

/** 이력 한 줄에 남기는 결과 수: 성공 앞 200건, 실패 앞 1000건(이관 직후 수십만 건 동기화가 한 줄 수십 MB가 되지 않게) */
const MAX_OK_RESULTS = 200;
const MAX_FAILED_RESULTS = 1000;
/** 읽을 때 파일 끝에서 이만큼만 읽는다(파일이 커져도 이력 화면이 전체를 읽지 않게) */
const TAIL_BYTES = 4 * 1024 * 1024;

/**
 * 쓰기 범위(writeScope: 종류·매핑 또는 연결)별 마지막 동기화 시각(ISO). 비교 응답은 시작할 때 이 값(basis)을 함께 주고,
 * 화면은 지금 값이 basis와 다르면 다시 비교한다(실행이 끝날 때 화면이 열려 있지 않았거나 서버를 다시 시작해도 옛 건수가 남지 않게).
 * 처음 부를 때 이력 파일에서 읽는다. 성공 0건 실행은 비교 결과를 바꾸지 않으므로 올리지 않는다
 */
const g = globalThis as typeof globalThis & { __dxLastWrite?: Record<string, string> };
export function lastWrites(): Record<string, string> {
  if (!g.__dxLastWrite) {
    g.__dxLastWrite = {};
    // 다른 구역 이력이 많아도 종류마다 마지막 기록을 찾도록 넉넉히 읽는다(파일 끝 4MB 안)
    for (const h of readHistory(20000)) if (h.ok > 0) g.__dxLastWrite[writeScope(h.kind, h.mapping)] ??= h.at;
  }
  return g.__dxLastWrite;
}

/** 이력 없이 비교 결과가 바뀌는 작업(기준선 잡기)도 화면이 다시 비교하게 시각을 올린다. mapping이 없으면 그 종류의 모든 화면 */
export function markWrite(kind: HistoryEntry["kind"], mapping?: GroupMapping) {
  lastWrites()[writeScope(kind, mapping)] = new Date().toISOString();
}

export function appendHistory(entry: Omit<RunEntry, "id" | "at">): RunEntry {
  const full: RunEntry = { id: crypto.randomUUID(), at: new Date().toISOString(), ...entry };
  if (full.ok > 0) lastWrites()[writeScope(full.kind, full.mapping)] = full.at;
  const okResults = entry.results.filter((r) => r.ok);
  const badResults = entry.results.filter((r) => !r.ok);
  const omitted = Math.max(0, okResults.length - MAX_OK_RESULTS) + Math.max(0, badResults.length - MAX_FAILED_RESULTS);
  const stored = omitted
    ? { ...full, results: [...badResults.slice(0, MAX_FAILED_RESULTS), ...okResults.slice(0, MAX_OK_RESULTS)], omittedResults: omitted }
    : full;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.appendFileSync(FILE, JSON.stringify(stored) + "\n");
  return full;
}

/** 실행 중 표식 한 건(data/runs-inflight.json). 실행이 끝나면 지우므로, 기동 때 남아 있으면 그 실행은 서버 재시작으로 끊긴 것이다 */
export type InflightRun = Pick<RunInfo, "id" | "lane" | "kind" | "group" | "direction" | "trigger" | "startedAt"> & { mapping: GroupMapping };

const inflight = ((g as { __dxInflight?: Record<string, InflightRun> }).__dxInflight ??= {});

// 쓰는 도중 꺼져도 잘린 파일이 남지 않게 임시 파일에 쓴 뒤 바꿔 끼운다. 표식을 못 써도 동기화 자체는 계속한다
function saveInflight() {
  try {
    const runs = Object.values(inflight);
    if (!runs.length) {
      fs.rmSync(INFLIGHT_FILE, { force: true });
      return;
    }
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${INFLIGHT_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(runs));
    fs.renameSync(tmp, INFLIGHT_FILE);
  } catch (e) {
    console.error(`[실행 표식] ${INFLIGHT_FILE} 을 쓰지 못했습니다: ${(e as Error).message}`);
  }
}

export function markInflight(run: InflightRun) {
  inflight[run.id] = run;
  saveInflight();
}

export function clearInflight(id: string) {
  delete inflight[id];
  saveInflight();
}

/**
 * 서버 기동 때 한 번 부른다. 지난 프로세스가 남긴 실행 중 표식을 "중단(서버 재시작)" 이력(실패 1건)으로 옮기고 지운다.
 * 이 프로세스가 지금 돌리는 실행(메모리에 있는 표식)은 건드리지 않는다(개발 서버가 기동 코드를 다시 불러도 안전하게)
 */
export function recoverInterrupted(): InflightRun[] {
  if (!fs.existsSync(INFLIGHT_FILE)) return [];
  let runs: InflightRun[] = [];
  try {
    runs = JSON.parse(fs.readFileSync(INFLIGHT_FILE, "utf8")) as InflightRun[];
  } catch (e) {
    console.error(`[실행 표식] ${INFLIGHT_FILE} 을 읽지 못해 버립니다: ${(e as Error).message}`);
  }
  const lost = runs.filter((r) => !inflight[r.id]);
  for (const r of lost) {
    appendHistory({
      direction: r.direction,
      mapping: r.mapping,
      kind: r.kind,
      ...(r.trigger === "auto" && { trigger: "auto" as const }),
      total: 1,
      ok: 0,
      failed: 1,
      results: [
        {
          key: "interrupted",
          title: r.group,
          ok: false,
          action: INTERRUPTED,
          message: `${r.startedAt} 시작 후 끝나기 전에 서버가 재시작됨. 일부 항목은 이미 썼을 수 있으니 다시 비교한 뒤 필요하면 다시 실행하세요`,
        },
      ],
    });
  }
  saveInflight();
  return lost;
}

export function readHistory(limit = 200): HistoryEntry[] {
  if (!fs.existsSync(FILE)) return [];
  const size = fs.statSync(FILE).size;
  const start = Math.max(0, size - TAIL_BYTES);
  const fd = fs.openSync(FILE, "r");
  let text: string;
  try {
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    text = buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  // 중간부터 읽었으면 첫 줄은 잘렸을 수 있어 버린다
  const lines = text.split("\n").slice(start > 0 ? 1 : 0).filter(Boolean);
  const out: HistoryEntry[] = [];
  for (const l of lines.slice(-limit).reverse()) {
    try {
      out.push(JSON.parse(l) as HistoryEntry);
    } catch {
      // 쓰는 도중 꺼져 잘린 줄은 건너뛴다(한 줄 때문에 이력 전체가 안 보이지 않게)
    }
  }
  return out;
}
