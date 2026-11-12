import { loadConfig } from "./config";
import { makeCtx } from "./context";
import { appendHistory } from "./history";
import { execute } from "./kinds";
import type { Kind } from "./types";

/** 앞 단계가 끝나야 뒤 단계가 되는 순서 (README의 권장 동기화 순서와 같다) */
const ORDER: Kind[] = ["users", "groups", "repos", "members", "labels", "milestones", "issues", "mrs", "variables"];
const TICK_MS = 30_000;

let running = false;
let lastRunAt = Date.now();

async function runAll() {
  const mappings = loadConfig().groupMappings;
  for (let i = 0; i < mappings.length; i++) {
    for (const kind of ORDER) {
      // 실행 도중 끄거나 방향을 바꾸면 다음 종류부터 반영한다
      const { syncEnabled, intervalMinutes, direction } = loadConfig().options;
      if (!syncEnabled || !intervalMinutes) return;
      try {
        const entry = await execute(makeCtx(i, direction), kind);
        if (entry.total > 0) appendHistory({ ...entry, trigger: "auto" });
      } catch (e) {
        const message = (e as Error).message;
        appendHistory({
          direction,
          mapping: mappings[i],
          kind,
          trigger: "auto",
          total: 1,
          ok: 0,
          failed: 1,
          results: [{ key: "auto", title: "자동 동기화", ok: false, action: "실행 실패", message }],
        });
      }
    }
  }
}

async function tick() {
  const { syncEnabled, intervalMinutes } = loadConfig().options;
  if (running || !syncEnabled || !intervalMinutes) return;
  if (Date.now() - lastRunAt < intervalMinutes * 60_000) return;
  running = true;
  try {
    await runAll();
  } finally {
    running = false;
    lastRunAt = Date.now();
  }
}

/** 서버 기동 때 한 번 호출한다. 설정은 매 확인마다 다시 읽으므로 주기를 바꿔도 재시작이 필요 없다. */
export function startScheduler() {
  setInterval(() => void tick(), TICK_MS);
}
