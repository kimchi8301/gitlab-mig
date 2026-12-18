import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config";
import { writeScope } from "./status";
import type { GroupMapping, HistoryEntry } from "./types";

const FILE = path.join(DATA_DIR, "history.jsonl");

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

export function appendHistory(entry: Omit<HistoryEntry, "id" | "at">): HistoryEntry {
  const full: HistoryEntry = { id: crypto.randomUUID(), at: new Date().toISOString(), ...entry };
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
