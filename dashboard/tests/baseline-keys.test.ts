import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// 실제 data/ 대신 임시 폴더에 옛 형식 기준선을 두고 모듈을 불러온다
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dx-baseline-keys-"));
vi.stubEnv("DX_DATA_DIR", tmp);
delete (globalThis as { __dxBaselines2?: unknown }).__dxBaselines2;
fs.writeFileSync(
  path.join(tmp, "baseline.json"),
  JSON.stringify({
    // 예전 매핑별 사용자 기준선: 더 최근 관측(at)을 고정 키로 옮긴다
    "users|g1|g1|user:a@x": { source: { name: "old" }, at: 1000 },
    "users|g2|g2|user:a@x": { source: { name: "new" }, at: 2000 },
    // 고정 키가 이미 더 최근이면 그대로 둔다
    "users|*|*|user:b@x": { source: { name: "fixed" }, at: 3000 },
    "users|g1|g1|user:b@x": { source: { name: "legacy" }, at: 1000 },
    "issues|g1|g1|app::#1": { source: { title: "t" }, at: 1000 },
  }),
);

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("기준선 키", () => {
  it("사용자는 매핑과 무관하게 같은 키를 쓰고, 다른 종류는 매핑별로 쓴다", async () => {
    const { baselineKey } = await import("@/lib/baseline");
    const a = { source: "g1", target: "g1" };
    const b = { source: "g2", target: "t2" };
    expect(baselineKey(a, "users", "user:a@x")).toBe(baselineKey(b, "users", "user:a@x"));
    expect(baselineKey(a, "issues", "app::#1")).not.toBe(baselineKey(b, "issues", "app::#1"));
  });

  it("옛 매핑별 사용자 기준선을 고정 키로 읽는다", async () => {
    const { baselineKey, getBaseline } = await import("@/lib/baseline");
    const m = { source: "g1", target: "g1" };
    expect(getBaseline(baselineKey(m, "users", "user:a@x"))?.source).toEqual({ name: "new" });
    expect(getBaseline(baselineKey(m, "users", "user:b@x"))?.source).toEqual({ name: "fixed" });
    expect(getBaseline("users|g1|g1|user:a@x")).toBeUndefined();
    expect(getBaseline(baselineKey(m, "issues", "app::#1"))?.source).toEqual({ title: "t" });
  });
});
