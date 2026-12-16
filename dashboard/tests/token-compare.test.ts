import { describe, expect, it } from "vitest";
import { compareTokens } from "@/lib/token-compare";
import type { PatRow, TokenReport } from "@/lib/types";

let id = 0;
const pat = (user_id: number, name: string, over: Partial<PatRow> = {}): PatRow => ({
  id: ++id,
  name,
  scopes: ["api"],
  active: true,
  revoked: false,
  expires_at: "2027-01-01",
  last_used_at: null,
  created_at: null,
  user_id,
  ...over,
});

const report = (side: "source" | "target", personal: PatRow[], users: Record<number, string>): TokenReport => ({
  side,
  url: "",
  generatedAt: "",
  personal,
  deploy: [],
  owners: Object.fromEntries(
    Object.entries(users).map(([id, username]) => [id, { id: +id, username, name: username, state: "active", bot: false }]),
  ),
});

describe("compareTokens", () => {
  it("사용자 id가 달라도 사용자명·토큰 이름으로 짝짓고 상태를 정한다", () => {
    const src = report(
      "source",
      [pat(1, "ci"), pat(1, "read", { scopes: ["read_api"] }), pat(2, "old", { active: false }), pat(2, "gone")],
      { 1: "kim", 2: "lee" },
    );
    const dst = report(
      "target",
      [pat(10, "ci"), pat(10, "read", { scopes: ["api"] }), pat(20, "new")],
      { 10: "kim", 20: "lee" },
    );
    const by = Object.fromEntries(compareTokens(src, dst).map((r) => [`${r.username}/${r.name}`, r.status]));
    expect(by).toEqual({
      "kim/ci": "same",
      "kim/read": "scopes",
      "lee/gone": "reissue",
      "lee/new": "targetOnly",
      "lee/old": "inactive",
    });
  });

  it("같은 이름 토큰이 여럿이면 활성 토큰의 범위를 합치고 가장 늦은 만료일을 쓴다", () => {
    const src = report(
      "source",
      [pat(1, "ci", { scopes: ["read_api"], expires_at: "2027-01-01" }), pat(1, "ci", { scopes: ["api"], expires_at: "2027-06-01" }), pat(1, "ci", { revoked: true, scopes: ["sudo"] })],
      { 1: "kim" },
    );
    const [row] = compareTokens(src, report("target", [], {}));
    expect(row.source).toMatchObject({ active: 2, total: 3, scopes: ["api", "read_api"], expires_at: "2027-06-01" });
    expect(row.status).toBe("reissue");
  });

  it("무기한 토큰이 하나라도 있으면 만료일은 null", () => {
    const src = report("source", [pat(1, "ci"), pat(1, "ci", { expires_at: null })], { 1: "kim" });
    expect(compareTokens(src, report("target", [], {}))[0].source?.expires_at).toBeNull();
  });
});
