import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

// 기준선·이력 파일이 실제 data/ 에 쓰이지 않게 임시 폴더를 먼저 지정한 뒤 모듈을 불러온다
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dx-lanes-"));
process.env.DX_DATA_DIR = tmp;

let lanes: typeof import("../lib/lanes");
let host: typeof import("../lib/host-limit");
let baseline: typeof import("../lib/baseline");
let history: typeof import("../lib/history");
let status: typeof import("../lib/status");

beforeAll(async () => {
  lanes = await import("../lib/lanes");
  host = await import("../lib/host-limit");
  baseline = await import("../lib/baseline");
  history = await import("../lib/history");
  status = await import("../lib/status");
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const start = { kind: "jenkins" as const, group: "dev", direction: "forward" as const, trigger: "manual" as const };

describe("구역별 실행기", () => {
  it("긴 Jenkins 실행이 GitLab·Nexus 실행을 막지 않는다", async () => {
    const order: string[] = [];
    const long = lanes.runInLane("jenkins", "jenkins|t1", start, async () => {
      await sleep(150);
      order.push("jenkins");
    });
    const gl = lanes.runInLane("gitlab", "gitlab", { ...start, kind: "repos" }, async () => {
      order.push("gitlab");
    });
    const nx = lanes.runInLane("nexus", "nexus|t", { ...start, kind: "nexus" }, async () => {
      order.push("nexus");
    });
    await Promise.all([long, gl, nx]);
    expect(order.indexOf("gitlab")).toBeLessThan(order.indexOf("jenkins"));
    expect(order.indexOf("nexus")).toBeLessThan(order.indexOf("jenkins"));
  });

  it("같은 대상(키)은 차례로, 다른 대상은 구역 한도까지 함께 돈다", async () => {
    let active = 0;
    let peak = 0;
    const job = () => async () => {
      active++;
      peak = Math.max(peak, active);
      await sleep(40);
      active--;
    };
    // 같은 키 3개: 동시에 1개
    await Promise.all([0, 1, 2].map(() => lanes.runInLane("jenkins", "jenkins|same", start, job())));
    expect(peak).toBe(1);
    // 다른 키 4개: Jenkins 한도(기본 2)까지
    peak = 0;
    await Promise.all([0, 1, 2, 3].map((i) => lanes.runInLane("jenkins", `jenkins|t${i}`, start, job())));
    expect(peak).toBe(lanes.LANE_LIMITS.jenkins);
  });

  it("실행 중 상태와 대기 건수를 구역별로 보여주고, 끝나면 비운다", async () => {
    const a = lanes.runInLane("nexus", "nexus|x", { ...start, kind: "nexus" }, async () => {
      await sleep(60);
    });
    const b = lanes.runInLane("nexus", "nexus|x", { ...start, kind: "nexus" }, async () => undefined);
    await sleep(20);
    const seen = { runs: status.syncStatus.runs.filter((r) => r.lane === "nexus").length, queued: status.syncStatus.lanes.nexus.queued };
    await Promise.all([a, b]);
    expect(seen).toEqual({ runs: 1, queued: 1 });
    expect(status.syncStatus.runs.length).toBe(0);
    expect(status.syncStatus.lanes.nexus.queued).toBe(0);
  });

  it("차례가 온 뒤 조건 확인(ready)이 실패하면 실행하지 않고 대기 건수도 남기지 않는다", async () => {
    let ran = false;
    await expect(
      lanes.runInLane("gitlab", "gitlab", { ...start, kind: "repos" }, async () => {
        ran = true;
      }, () => {
        throw new Error("꺼짐");
      }),
    ).rejects.toThrow("꺼짐");
    expect(ran).toBe(false);
    expect(status.syncStatus.lanes.gitlab.queued).toBe(0);
  });

  it("비교 단계 도중 스위치를 꺼도 쓰기 단계에서 남은 항목을 멈춘다", async () => {
    const { eachEntry } = await import("../lib/context");
    const entries = [1, 2, 3].map((i) => ({ item: { key: `k${i}`, scope: "", title: `t${i}`, status: "missing" as const, changes: [], syncable: true }, payload: i }));
    const written: number[] = [];
    const results = await lanes.runInLane("nexus", "nexus|stop", { ...start, kind: "nexus" }, async () => {
      // 비교(쓰기 전) 도중에 끈다
      lanes.requestStop();
      return eachEntry(entries, async (e) => {
        written.push(e.payload);
        return "x";
      });
    });
    expect(written).toEqual([]);
    expect(results.every((r) => r.action === "중단")).toBe(true);
  });

  it("시간 예산을 넘기면 남은 항목은 결과 없이 두고 멈춘다", async () => {
    const { eachEntry } = await import("../lib/context");
    const entries = [1, 2, 3].map((i) => ({ item: { key: `b${i}`, scope: "", title: `t${i}`, status: "missing" as const, changes: [], syncable: true }, payload: i }));
    const results = await lanes.runInLane("jenkins", "jenkins|budget", start, async () => {
      lanes.setBudget(0.0005); // 30ms
      return eachEntry(entries, async () => {
        await sleep(40);
        return "x";
      });
    });
    expect(results.length).toBe(1);
  });

  it("자리를 넘길 때 끼어들어 한도를 넘지 않는다(즉시 끝나는 작업)", async () => {
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        lanes.runInLane("jenkins", `jenkins|q${i}`, start, async () => {
          active++;
          peak = Math.max(peak, active);
          await Promise.resolve();
          active--;
        }),
      ),
    );
    expect(peak).toBeLessThanOrEqual(lanes.LANE_LIMITS.jenkins);
  });

  it("같은 비교는 한 번만 실행해 결과를 나눠 쓴다", async () => {
    let calls = 0;
    const fn = async () => {
      calls++;
      await sleep(30);
      return 42;
    };
    const [a, b] = await Promise.all([lanes.singleFlight("k", fn), lanes.singleFlight("k", fn)]);
    expect([a, b, calls]).toEqual([42, 42, 1]);
    await lanes.singleFlight("k", fn);
    expect(calls).toBe(2);
  });
});

describe("호스트별 요청 문", () => {
  it("같은 호스트는 동시 요청 상한을 넘지 않고, 다른 호스트는 따로 센다", async () => {
    let active = 0;
    let peak = 0;
    const call = () =>
      host.hostGate("http://onprem.example:8080/jenkins", async () => {
        active++;
        peak = Math.max(peak, active);
        // 시작 간격(기본 50ms)보다 길게 붙잡아야 겹친다
        await sleep(250);
        active--;
      });
    await Promise.all(Array.from({ length: 8 }, call));
    expect(peak).toBe(host.HOST_CONCURRENCY);
    let other = 0;
    await host.hostGate("http://aws.example", async () => {
      other++;
    });
    expect(other).toBe(1);
  });
});

describe("기준선 기록 순서", () => {
  it("늦게 끝난 옛 관측이 더 새 기준선을 덮지 않는다", () => {
    baseline.setBaselines([["k", { source: { a: "new" } }]], "jenkins", 2000);
    baseline.setBaselines([["k", { source: { a: "old" } }]], "jenkins", 1000);
    expect(baseline.getBaseline("k", "jenkins")?.source).toEqual({ a: "new" });
    baseline.setBaselines([["k", { source: { a: "newer" } }]], "jenkins", 3000);
    expect(baseline.getBaseline("k", "jenkins")?.source).toEqual({ a: "newer" });
  });
});

describe("이력 크기", () => {
  it("성공 결과는 앞 200건만 남기고 실패는 모두 남기며, 잘린 줄은 건너뛴다", () => {
    const results = Array.from({ length: 500 }, (_, i) => ({ key: `k${i}`, title: `t${i}`, ok: i % 100 !== 0, action: "x" }));
    history.appendHistory({ direction: "forward", mapping: { source: "a", target: "a" }, kind: "nexus", total: 500, ok: 495, failed: 5, results });
    fs.appendFileSync(path.join(tmp, "history.jsonl"), '{"broken":');
    const [h] = history.readHistory();
    expect(h.results.filter((r) => !r.ok).length).toBe(5);
    expect(h.results.length).toBe(205);
    expect(h.omittedResults).toBe(295);
  });
});
