import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// 가짜 대시보드: /api/sync 응답 상태를 차례로 돌려주고 받은 본문을 남긴다
function fakeDashboard(statuses: number[]) {
  const calls: { keys: string[] }[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url === "/api/settings") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ groupMappings: [{ source: "g", target: "g" }] }));
        return;
      }
      calls.push(JSON.parse(body));
      const status = statuses[calls.length - 1] ?? 200;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(status === 200 ? { ok: 1, failed: 0, skipped: 0, results: [] } : { error: "x" }));
    });
  });
  return { server, calls };
}

const children: ChildProcess[] = [];
const servers: http.Server[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill();
  for (const s of servers.splice(0)) s.close();
});

async function startRelay(statuses: number[], retryBaseMs = 30) {
  const dash = fakeDashboard(statuses);
  servers.push(dash.server);
  await new Promise<void>((r) => dash.server.listen(0, "127.0.0.1", r));
  const child = spawn(process.execPath, [path.join(import.meta.dirname, "../scripts/push-relay.mjs")], {
    env: {
      ...process.env,
      RELAY_TOKEN: "secret",
      WAVE_GROUPS: "g",
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: "0",
      DASHBOARD_URL: `http://127.0.0.1:${(dash.server.address() as net.AddressInfo).port}`,
      RELAY_DEBOUNCE_MS: "10",
      RELAY_RETRY_BASE_MS: String(retryBaseMs),
      RELAY_RETRY_MAX_MS: String(retryBaseMs * 2),
      RELAY_RETRY_MAX: "3",
    },
  });
  children.push(child);
  let out = "";
  child.stdout!.on("data", (c) => (out += c));
  const port = await new Promise<number>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`relay 기동 안 됨: ${out}`)), 10_000);
    child.stdout!.on("data", () => {
      const m = /push-relay 127\.0\.0\.1:(\d+)/.exec(out);
      if (m) {
        clearTimeout(t);
        resolve(Number(m[1]));
      }
    });
  });
  const push = (ref: string) =>
    fetch(`http://127.0.0.1:${port}/hook`, {
      method: "POST",
      headers: { "x-gitlab-token": "secret", "content-type": "application/json" },
      body: JSON.stringify({ event_name: "push", ref, after: "a".repeat(40), project: { path_with_namespace: "g/app" } }),
    });
  return { calls: dash.calls, push, log: () => out };
}

const waitFor = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("시간 초과");
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("push-relay 재시도", () => {
  it("대시보드가 5xx를 돌려주면 이벤트를 버리지 않고 간격을 늘려 다시 보낸다", async () => {
    const relay = await startRelay([503, 502, 200]);
    await relay.push("refs/heads/main");
    await waitFor(() => relay.calls.length >= 3);
    expect(relay.calls.map((c) => c.keys)).toEqual(Array(3).fill(["app::branch::main", "app::project"]));
    await waitFor(() => relay.log().includes("재시도 2회째"));
    expect(relay.log()).toContain("초 뒤 재시도(1/3)");
  }, 15_000);

  it("재시도를 기다리는 동안 같은 매핑에 온 이벤트는 한 요청으로 합친다", async () => {
    // 두 번째 이벤트가 재시도 전에 들어오도록 재시도 간격을 넉넉히 둔다
    const relay = await startRelay([503, 200], 1500);
    await relay.push("refs/heads/main");
    await waitFor(() => relay.calls.length === 1);
    await relay.push("refs/heads/dev");
    await waitFor(() => relay.calls.length === 2);
    expect(relay.calls[1].keys.sort()).toEqual(["app::branch::dev", "app::branch::main", "app::project"]);
    await new Promise((r) => setTimeout(r, 200));
    expect(relay.calls.length).toBe(2);
  }, 15_000);

  it("4xx(설정 오류)는 다시 보내지 않고 로그만 남기며, 재시도 상한을 넘으면 버린다", async () => {
    const bad = await startRelay([400]);
    await bad.push("refs/heads/main");
    await waitFor(() => bad.log().includes("다시 보내지 않음"));
    await new Promise((r) => setTimeout(r, 200));
    expect(bad.calls.length).toBe(1);

    const down = await startRelay([500, 500, 500, 500, 500]);
    await down.push("refs/heads/main");
    await waitFor(() => down.log().includes("모두 실패해 버림"));
    expect(down.calls.length).toBe(4);
  }, 15_000);
});
