import { describe, expect, it } from "vitest";
import {
  fieldChanges,
  isActionable,
  matchMrs,
  norm,
  noteDelta,
  pairByKey,
  refRelation,
  statusOf,
  summarize,
} from "@/lib/diff-core";
import type { DiffItem } from "@/lib/types";

describe("norm", () => {
  it("null·undefined·빈 문자열을 같게 본다", () => {
    expect(norm(null)).toBe("");
    expect(norm(undefined)).toBe("");
    expect(norm("")).toBe("");
  });
  it("배열은 순서와 무관하게 비교한다", () => {
    expect(norm(["b", "a"])).toBe(norm(["a", "b"]));
  });
  it("개행 차이와 끝 공백을 무시한다", () => {
    expect(norm("a\r\nb\n")).toBe(norm("a\nb"));
  });
});

describe("fieldChanges", () => {
  it("달라진 필드만 돌려준다", () => {
    expect(fieldChanges({ a: 1, b: "x", c: null }, { a: 1, b: "y", c: "" })).toEqual([{ field: "b", from: "x", to: "y" }]);
  });
  it("비밀 필드는 값을 드러내지 않는다", () => {
    const [c] = fieldChanges({ value: "secret-1" }, { value: "secret-2" }, new Set(["value"]));
    expect(JSON.stringify(c)).not.toContain("secret");
  });
});

describe("pairByKey / statusOf", () => {
  const pairs = pairByKey([{ k: "a" }, { k: "b" }], [{ k: "b" }, { k: "c" }], (x) => x.k);
  it("원본 순서 뒤에 대상 전용 항목을 붙인다", () => {
    expect(pairs.map((p) => p.key)).toEqual(["a", "b", "c"]);
  });
  it("상태를 판정한다", () => {
    expect(statusOf(pairs[0], [])).toBe("missing");
    expect(statusOf(pairs[1], [])).toBe("same");
    expect(statusOf(pairs[1], [{ field: "x", from: "1", to: "2" }])).toBe("different");
    expect(statusOf(pairs[2], [])).toBe("extra");
  });
});

describe("refRelation", () => {
  it("SHA가 같으면 same", () => expect(refRelation("a", "a", null, null)).toBe("same"));
  it("원본이 대상 커밋을 포함하면 빨리감기", () => expect(refRelation("o", "d", "d", null)).toBe("fast-forward"));
  it("대상이 원본 커밋을 포함하면 대상이 앞섬", () => expect(refRelation("o", "d", null, "o")).toBe("dest-ahead"));
  it("공통 조상만 있으면 분기", () => expect(refRelation("o", "d", "x", "x")).toBe("diverged"));
  it("서로 커밋이 없으면 분기", () => expect(refRelation("o", "d", null, null)).toBe("diverged"));
});

describe("matchMrs", () => {
  const mr = (iid: number, title: string, source = "f", target = "main") => ({
    iid,
    title,
    source_branch: source,
    target_branch: target,
  });
  it("iid와 브랜치가 같으면 제목이 달라도 같은 MR로 본다", () => {
    const { pairs, extras } = matchMrs([mr(1, "new title")], [mr(1, "old title")]);
    expect(pairs[0][1]?.iid).toBe(1);
    expect(extras).toEqual([]);
  });
  it("번호가 달라도 브랜치·제목이 같으면 짝을 맞춘다", () => {
    const { pairs, extras } = matchMrs([mr(5, "A", "feat-a")], [mr(1, "B", "feat-b"), mr(2, "A", "feat-a")]);
    expect(pairs[0][1]?.iid).toBe(2);
    expect(extras.map((e) => e.iid)).toEqual([1]);
  });
  it("같은 iid라도 브랜치가 다르면 다른 MR이다", () => {
    const { pairs, extras } = matchMrs([mr(1, "A", "feat-a")], [mr(1, "A", "feat-z")]);
    expect(pairs[0][1]).toBeUndefined();
    expect(extras).toHaveLength(1);
  });
  it("대상 MR 하나를 두 번 쓰지 않는다", () => {
    const { pairs } = matchMrs([mr(3, "A"), mr(4, "A")], [mr(9, "A")]);
    expect(pairs.filter(([, d]) => d).length).toBe(1);
  });
  it("원본 제목이 바뀌어도 knownPair로 확인된 같은 브랜치 쌍의 MR과 짝을 맞춘다", () => {
    const known = (o: { iid: number }, d: { title: string }) => o.iid === 5 && d.title === "old";
    const { pairs, extras } = matchMrs([mr(5, "new")], [mr(2, "old"), mr(3, "other")], known);
    expect(pairs[0][1]?.iid).toBe(2);
    expect(extras.map((e) => e.iid)).toEqual([3]);
  });
  it("knownPair가 없거나 거짓이면 제목이 다른 MR과 짝을 맞추지 않는다", () => {
    expect(matchMrs([mr(5, "new")], [mr(2, "old")]).pairs[0][1]).toBeUndefined();
    expect(matchMrs([mr(5, "new")], [mr(2, "old")], () => false).pairs[0][1]).toBeUndefined();
  });
  it("iid·브랜치가 같아도 제목이 다르고 같은 제목의 다른 대상 MR이 있으면 그쪽과 짝짓는다", () => {
    const { pairs, extras } = matchMrs([mr(1, "A")], [mr(1, "X"), mr(2, "A")]);
    expect(pairs[0][1]?.iid).toBe(2);
    expect(extras.map((e) => e.iid)).toEqual([1]);
  });
  it("대상 MR 제목이 다른 원본 MR 제목과 같으면 번호만 같은 원본과 짝짓지 않는다", () => {
    const { pairs } = matchMrs([mr(1, "A"), mr(2, "X")], [mr(1, "X")]);
    expect(pairs.map(([o, d]) => [o.iid, d?.iid])).toEqual([
      [1, undefined],
      [2, 1],
    ]);
  });
  it("knownPair라도 브랜치 쌍이 다르거나 후보가 여럿이면 맞추지 않는다", () => {
    expect(matchMrs([mr(5, "new", "f")], [mr(2, "old", "g")], () => true).pairs[0][1]).toBeUndefined();
    expect(matchMrs([mr(5, "new")], [mr(2, "old"), mr(3, "old2")], () => true).pairs[0][1]).toBeUndefined();
  });
});

describe("noteDelta", () => {
  it("같으면 same", () => expect(noteDelta(["a", "b"], ["a", "b"])).toEqual({ kind: "same" }));
  it("대상이 앞부분만 가지면 나머지를 추가", () => expect(noteDelta(["a", "b", "c"], ["a"])).toEqual({ kind: "append", from: 1 }));
  it("대상이 비어 있으면 처음부터 추가", () => expect(noteDelta(["a"], [])).toEqual({ kind: "append", from: 0 }));
  it("내용이 어긋나면 충돌", () => expect(noteDelta(["a", "b"], ["x"])).toEqual({ kind: "conflict" }));
  it("대상이 더 많으면 충돌", () => expect(noteDelta(["a"], ["a", "b"])).toEqual({ kind: "conflict" }));
  // 작성자 명의 댓글은 쓴 시각, 관리자 명의 댓글은 원래 시각으로 남아 대상 순서가 어긋날 수 있다
  it("순서만 다르면 같다", () => expect(noteDelta(["a", "b"], ["b", "a"])).toEqual({ kind: "same" }));
  it("순서가 다른 앞부분 뒤의 나머지를 추가", () => expect(noteDelta(["a", "b", "c"], ["b", "a"])).toEqual({ kind: "append", from: 2 }));
  it("같은 본문이 겹쳐도 개수까지 맞아야 한다", () => expect(noteDelta(["a", "b"], ["a", "a"])).toEqual({ kind: "conflict" }));
});

describe("summarize / isActionable", () => {
  const item = (status: DiffItem["status"], syncable: boolean): DiffItem => ({
    key: `${status}-${syncable}`,
    scope: "",
    title: "",
    status,
    changes: [],
    syncable,
  });
  it("동기화 대상은 missing·different 중 syncable만", () => {
    expect(isActionable(item("missing", true))).toBe(true);
    expect(isActionable(item("different", false))).toBe(false);
    expect(isActionable(item("extra", true))).toBe(false);
    expect(isActionable(item("same", true))).toBe(false);
  });
  it("상태별로 센다", () => {
    const s = summarize([item("missing", true), item("different", false), item("extra", false), item("same", false)]);
    expect(s).toEqual({ same: 1, missing: 1, different: 1, extra: 1, syncable: 1, conflict: 0 });
  });

  it("충돌 항목은 동기화 가능 건수에서 빠지고 따로 센다", () => {
    const conflicted = { ...item("different", true), conflict: "양쪽에서 수정됨 (title)" };
    const s = summarize([conflicted, item("different", true)]);
    expect(s.syncable).toBe(1);
    expect(s.conflict).toBe(1);
    expect(isActionable(conflicted)).toBe(false);
  });
});
