import { describe, expect, it } from "vitest";
import {
  ALL_MAPPING,
  destOnlyGroupItem,
  mappingLabel,
  pairTopGroups,
  prefixKey,
  scopeItem,
  scopeResult,
  splitKeys,
} from "@/lib/all-groups";
import type { DiffItem } from "@/lib/types";

const item = (over: Partial<DiffItem>): DiffItem => ({
  key: "k",
  scope: "",
  title: "t",
  status: "missing",
  changes: [],
  syncable: true,
  ...over,
});

describe("pairTopGroups", () => {
  it("같은 경로끼리 짝짓고 정렬하며, 대상에만 있는 경로를 따로 돌려준다", () => {
    const r = pairTopGroups(["beta", "alpha", "alpha"], ["alpha", "gamma"]);
    expect(r.mappings).toEqual([
      { source: "alpha", target: "alpha" },
      { source: "beta", target: "beta" },
    ]);
    expect(r.destOnly).toEqual(["gamma"]);
  });

  it("원본이 비면 매핑이 없다", () => {
    expect(pairTopGroups([], ["x"])).toEqual({ mappings: [], destOnly: ["x"] });
  });
});

describe("prefixKey · splitKeys", () => {
  it("접두사를 붙였다가 매핑 루트별로 되돌린다", () => {
    const keys = [prefixKey("a", "p::branch::main"), prefixKey("b", "group:"), prefixKey("a", "x|y")];
    const split = splitKeys(keys);
    expect([...split.keys()]).toEqual(["a", "b"]);
    // 첫 구분자에서만 자르므로 항목 키 안의 구분자는 남는다
    expect(split.get("a")).toEqual(["p::branch::main", "x|y"]);
    expect(split.get("b")).toEqual(["group:"]);
  });

  it("접두사가 없거나 루트가 빈 키는 거부한다", () => {
    expect(() => splitKeys(["group:sub"])).toThrow(/접두사/);
    expect(() => splitKeys(["|group:"])).toThrow(/접두사/);
  });
});

describe("scopeItem", () => {
  it("범위가 없는 항목(그룹)은 루트를 범위로 쓴다", () => {
    const r = scopeItem("top", item({ key: "group:sub", title: "sub" }));
    expect(r).toMatchObject({ key: "top|group:sub", scope: "top", scopeRel: "top", title: "sub" });
  });

  it("scopeRel이 있으면 루트를 앞에 붙이고, 루트 그룹(rel 빈 값)은 루트 경로가 된다", () => {
    expect(scopeItem("top", item({ key: "group:::bug", scope: "(루트 그룹)", scopeRel: "" }))).toMatchObject({
      scope: "top",
      scopeRel: "top",
    });
    expect(scopeItem("top", item({ scope: "sub", scopeRel: "sub" }))).toMatchObject({ scope: "top/sub", scopeRel: "top/sub" });
  });

  it("scopeRel이 없으면 scope를 상대 경로로 본다(소스·이슈·MR)", () => {
    expect(scopeItem("top", item({ key: "sub/p::project", scope: "sub/p" }))).toMatchObject({
      key: "top|sub/p::project",
      scope: "top/sub/p",
      scopeRel: "top/sub/p",
    });
  });
});

describe("scopeResult", () => {
  it("결과 제목에 그룹 경로를 붙이고 루트 그룹 표시는 경로로 바꾼다", () => {
    const base = { ok: true, action: "생성" };
    expect(scopeResult("top", { ...base, key: "p::project", title: "p · 프로젝트 전체" })).toMatchObject({
      key: "top|p::project",
      title: "top/p · 프로젝트 전체",
    });
    expect(scopeResult("top", { ...base, key: "group:", title: "(루트 그룹)" }).title).toBe("top");
    expect(scopeResult("top", { ...base, key: "group:::bug", title: "(루트 그룹) · bug" }).title).toBe("top · bug");
  });
});

describe("destOnlyGroupItem · mappingLabel", () => {
  it("대상에만 있는 최상위 그룹은 쓸 수 없는 extra 항목이다", () => {
    expect(destOnlyGroupItem("g")).toMatchObject({ key: "g|group:", status: "extra", syncable: false, scopeRel: "g" });
  });

  it("전체 그룹 매핑과 일반 매핑 이름", () => {
    expect(mappingLabel(ALL_MAPPING)).toBe("전체 그룹");
    expect(mappingLabel({ source: "a", target: "a" })).toBe("a");
    expect(mappingLabel({ source: "a", target: "b" })).toBe("a ↔ b");
  });
});
