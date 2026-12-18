import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// 표식·이력이 실제 data/ 에 쓰이지 않게 임시 폴더를 먼저 지정한 뒤 모듈을 불러온다
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dx-recovery-"));
vi.stubEnv("DX_DATA_DIR", tmp);
const MARK = path.join(tmp, "runs-inflight.json");

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const start = { kind: "repos" as const, group: "dx-demo", direction: "forward" as const, trigger: "auto" as const };

describe("서버 재시작으로 끊긴 실행", () => {
  it("실행하는 동안만 data/에 진행 중 표식을 두고, 끝나면 지운다", async () => {
    const { runInLane } = await import("@/lib/lanes");
    let seen: unknown[] = [];
    await runInLane("gitlab", "gitlab", { ...start, mapping: { source: "dx-demo", target: "aws/dx-demo" } }, async () => {
      seen = JSON.parse(fs.readFileSync(MARK, "utf8"));
      return { ok: 1, failed: 0 };
    });
    expect(seen).toMatchObject([{ kind: "repos", group: "dx-demo", trigger: "auto", mapping: { source: "dx-demo", target: "aws/dx-demo" } }]);
    expect(fs.existsSync(MARK)).toBe(false);
    expect(fs.readdirSync(tmp).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("기동 때 남은 표식을 '중단(서버 재시작)' 실패 이력과 상단 최근 실행으로 옮기고 지운다", async () => {
    const { recoverInterruptedRuns } = await import("@/lib/lanes");
    const { readHistory, INTERRUPTED } = await import("@/lib/history");
    const { laneHeadline, syncStatus } = await import("@/lib/status");
    const startedAt = "2026-12-19T01:02:03.000Z";
    fs.writeFileSync(
      MARK,
      JSON.stringify([{ id: "old-1", lane: "gitlab", ...start, startedAt, mapping: { source: "dx-demo", target: "aws/dx-demo" } }]),
    );
    recoverInterruptedRuns();
    const [h] = readHistory(1);
    expect(h).toMatchObject({ kind: "repos", trigger: "auto", direction: "forward", mapping: { target: "aws/dx-demo" }, ok: 0, failed: 1 });
    expect(h.results[0]).toMatchObject({ ok: false, action: INTERRUPTED });
    expect(h.results[0].message).toContain(startedAt);
    expect(fs.existsSync(MARK)).toBe(false);
    expect(laneHeadline(syncStatus.recent?.gitlab)?.run).toMatchObject({ kind: "repos", result: "interrupted", startedAt });
    // 다시 불러도 이력을 두 번 남기지 않는다
    recoverInterruptedRuns();
    expect(readHistory().filter((x) => x.results[0]?.action === INTERRUPTED).length).toBe(1);
  });

  it("이 프로세스에서 아직 돌고 있는 실행은 중단으로 옮기지 않는다", async () => {
    const { runInLane, recoverInterruptedRuns } = await import("@/lib/lanes");
    const { readHistory, INTERRUPTED } = await import("@/lib/history");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const live = runInLane("gitlab", "gitlab", start, () => held);
    await new Promise((r) => setTimeout(r, 10));
    const before = readHistory().filter((x) => x.results[0]?.action === INTERRUPTED).length;
    recoverInterruptedRuns();
    expect(readHistory().filter((x) => x.results[0]?.action === INTERRUPTED).length).toBe(before);
    expect(fs.existsSync(MARK)).toBe(true);
    release();
    await live;
    expect(fs.existsSync(MARK)).toBe(false);
  });
});

describe("자동 회차가 오래 묶임", () => {
  it("한도(분)를 넘게 끝나지 않으면 지난 분을 돌려준다", async () => {
    const { autoOverdueMinutes, AUTO_OVERDUE_MINUTES } = await import("@/lib/status");
    const now = Date.parse("2026-12-19T12:00:00Z");
    const ago = (min: number) => new Date(now - min * 60_000).toISOString();
    expect(autoOverdueMinutes({ autoRunning: true, autoSince: ago(AUTO_OVERDUE_MINUTES + 5) }, now)).toBe(AUTO_OVERDUE_MINUTES + 5);
    expect(autoOverdueMinutes({ autoRunning: true, autoSince: ago(5) }, now)).toBeUndefined();
    expect(autoOverdueMinutes({ autoRunning: false, autoSince: ago(500) }, now)).toBeUndefined();
  });

  it("스케줄러가 도는 회차의 시작 시각을 상태에 둔다", async () => {
    const { saveConfig } = await import("@/lib/config");
    saveConfig({ source: { url: "http://127.0.0.1:1", token: "t" }, target: { url: "http://127.0.0.1:2", token: "t" }, groupMappings: [] });
    const { rearmSchedules } = await import("@/lib/scheduler");
    const { syncStatus } = await import("@/lib/status");
    const since = Date.now() - 90 * 60_000;
    const running = ((globalThis as { __dxAutoRunning3?: Record<string, number> }).__dxAutoRunning3 ??= {});
    running.gitlab = since;
    rearmSchedules();
    expect(syncStatus.lanes.gitlab).toMatchObject({ autoRunning: true, autoSince: new Date(since).toISOString() });
    delete running.gitlab;
    rearmSchedules();
    expect(syncStatus.lanes.gitlab).toMatchObject({ autoRunning: false, autoSince: null });
  });
});
