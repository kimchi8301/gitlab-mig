import { describe, expect, it } from "vitest";
import { conflictReason, hashSnap } from "@/lib/conflict";

const snap = (title: string, labels: string[] = []) => hashSnap({ title, labels });

describe("conflictReason", () => {
  it("차이가 없으면 충돌이 아니다", () => {
    expect(conflictReason(snap("a"), snap("a"), snap("a"), snap("a"))).toBeUndefined();
  });

  it("원본만 바뀌었으면 충돌이 아니다", () => {
    expect(conflictReason(snap("new"), snap("old"), snap("old"), snap("old"))).toBeUndefined();
  });

  it("대상만 바뀌었으면 되돌림 경고", () => {
    expect(conflictReason(snap("old"), snap("edited"), snap("old"), snap("old"))).toMatch(/대상에서 수정됨 \(title\)/);
  });

  it("양쪽이 같은 필드를 다르게 바꾸면 양쪽 수정", () => {
    expect(conflictReason(snap("s"), snap("t"), snap("old"), snap("old"))).toMatch(/양쪽에서 수정됨/);
  });

  it("원본은 title, 대상은 labels 를 바꿔도 대상 수정이 사라지므로 충돌", () => {
    const reason = conflictReason(snap("new", ["a"]), snap("old", ["b"]), snap("old", ["a"]), snap("old", ["a"]));
    expect(reason).toMatch(/대상에서 수정됨 \(labels\)/);
  });

  it("맞춘 뒤에도 양쪽 값이 다른 필드(대상에 없는 담당자 등)는 대상이 그대로면 충돌이 아니다", () => {
    const origin = hashSnap({ assignees: ["bob"] });
    const dest = hashSnap({ assignees: [] });
    expect(conflictReason(origin, dest, origin, dest)).toBeUndefined();
  });

  it("배열 순서와 줄바꿈 차이는 변경으로 보지 않는다", () => {
    const a = hashSnap({ labels: ["x", "y"], description: "a\r\nb" });
    const b = hashSnap({ labels: ["y", "x"], description: "a\nb" });
    expect(a).toEqual(b);
  });

  describe("기준선이 없을 때", () => {
    const t = (s: string) => `2026-11-12T00:00:${s}Z`;

    it("시각 정보도 없으면 판단하지 않는다", () => {
      expect(conflictReason(snap("a"), snap("b"), undefined, undefined)).toBeUndefined();
    });

    it("대상이 더 최근에 수정됐으면 충돌", () => {
      const reason = conflictReason(snap("a"), snap("b"), undefined, undefined, {
        originUpdated: t("10"),
        destUpdated: t("20"),
      });
      expect(reason).toBe("대상이 더 최근에 수정됨");
    });

    it("원본이 더 최근이면 충돌이 아니다", () => {
      const reason = conflictReason(snap("a"), snap("b"), undefined, undefined, {
        originUpdated: t("20"),
        destUpdated: t("10"),
        originCreated: t("00"),
        destCreated: t("00"),
        titleDiffers: true,
      });
      expect(reason).toBeUndefined();
    });

    it("작성 시각과 제목이 모두 다르면 원본이 더 최근이어도 다른 항목으로 본다", () => {
      const reason = conflictReason(snap("a"), snap("b"), undefined, undefined, {
        originUpdated: t("30"),
        destUpdated: t("10"),
        originCreated: t("30"),
        destCreated: t("10"),
        titleDiffers: true,
      });
      expect(reason).toMatch(/서로 다른 항목/);
    });
  });
});
