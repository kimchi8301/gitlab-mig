import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config";
import type { HistoryEntry } from "./types";

const FILE = path.join(DATA_DIR, "history.jsonl");

export function appendHistory(entry: Omit<HistoryEntry, "id" | "at">): HistoryEntry {
  const full: HistoryEntry = { id: crypto.randomUUID(), at: new Date().toISOString(), ...entry };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.appendFileSync(FILE, JSON.stringify(full) + "\n");
  return full;
}

export function readHistory(limit = 200): HistoryEntry[] {
  if (!fs.existsSync(FILE)) return [];
  const lines = fs.readFileSync(FILE, "utf8").split("\n").filter(Boolean);
  return lines
    .slice(-limit)
    .reverse()
    .map((l) => JSON.parse(l) as HistoryEntry);
}
