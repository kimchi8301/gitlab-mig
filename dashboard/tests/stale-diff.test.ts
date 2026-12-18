import { describe, expect, it } from "vitest";
import { isStaleDiff, type DiffResponse } from "@/lib/client";
import { viewLastWrite, writeScope } from "@/lib/status";
import type { AnyKind, GroupMapping } from "@/lib/types";

const A: GroupMapping = { source: "a", target: "a" };
const B: GroupMapping = { source: "b", target: "b" };
const ALL: GroupMapping = { source: "*", target: "*" };
const res = (o: { kind?: AnyKind; comparedAt?: string; scope?: GroupMapping; basis?: string } = {}) => ({ kind: "labels", ...o }) as DiffResponse;

describe("isStaleDiff: basis(비교 시작 때의 마지막 동기화 값)", () => {
  const t1 = "2026-12-18T03:44:12.000Z";
  const t2 = "2026-12-18T03:50:00.000Z";

  it("지금 값이 basis와 같으면 낡지 않았고, 다르면 낡았다(시각 크기와 무관)", () => {
    expect(isStaleDiff(res({ scope: A, basis: t1 }), undefined, { [writeScope("labels", A)]: t1 })).toBe(false);
    expect(isStaleDiff(res({ scope: A, basis: t1 }), undefined, { [writeScope("labels", A)]: t2 })).toBe(true);
    // 서버 시계가 뒤로 가 새 동기화 시각이 더 작아도 한 번만 낡음으로 보고, 다시 비교하면(basis 갱신) 멈춘다
    const back = "2026-12-18T03:00:00.000Z";
    expect(isStaleDiff(res({ scope: A, basis: t1 }), undefined, { [writeScope("labels", A)]: back })).toBe(true);
    expect(isStaleDiff(res({ scope: A, basis: back }), undefined, { [writeScope("labels", A)]: back })).toBe(false);
  });

  it("동기화 기록이 없을 때 받은 결과(basis 빈 값)는 기록이 생기면 낡는다", () => {
    expect(isStaleDiff(res({ scope: A, basis: "" }), undefined, {})).toBe(false);
    expect(isStaleDiff(res({ scope: A, basis: "" }), undefined, { [writeScope("labels", A)]: t1 })).toBe(true);
  });

  it("다른 매핑·종류·연결의 쓰기는 이 화면을 낡게 하지 않는다", () => {
    const map = { [writeScope("labels", B)]: t2, [writeScope("issues", A)]: t2 };
    expect(isStaleDiff(res({ scope: A, basis: "" }), undefined, map)).toBe(false);
    const pair = { source: "p1", target: "p1" };
    expect(isStaleDiff(res({ kind: "nexus", scope: pair, basis: "" }), undefined, { [writeScope("nexus", { source: "p2", target: "p2" })]: t2 })).toBe(false);
  });

  it("상태를 아직 못 읽었거나 결과가 없으면 다시 비교하지 않는다", () => {
    expect(isStaleDiff(res({ scope: A, basis: t1 }), undefined, undefined)).toBe(false);
    expect(isStaleDiff(undefined, undefined, { labels: t1 })).toBe(false);
  });
});

describe("isStaleDiff: basis 없는 옛 저장 결과는 시각으로 잰다", () => {
  const sync = { [writeScope("labels", A)]: "2026-12-18T03:44:12.000Z" };

  it("서버 비교 시각이 있으면 그것으로, 없으면 받은 시각으로 잰다", () => {
    expect(isStaleDiff(res({ comparedAt: "2026-12-18T03:40:00.000Z" }), "2026-12-18T03:45:00.000Z", sync)).toBe(true);
    expect(isStaleDiff(res({ comparedAt: "2026-12-18T03:45:00.000Z" }), "2026-12-18T03:40:00.000Z", sync)).toBe(false);
    expect(isStaleDiff(res(), "2026-12-18T03:40:00.000Z", sync)).toBe(true);
    expect(isStaleDiff(res(), "2026-12-18T03:50:00.000Z", sync)).toBe(false);
  });
});

describe("viewLastWrite", () => {
  const map = {
    [writeScope("labels", A)]: "2026-12-18T01:00:00.000Z",
    [writeScope("labels", B)]: "2026-12-18T02:00:00.000Z",
    [writeScope("users", B)]: "2026-12-18T03:00:00.000Z",
    jenkins: "2026-12-18T04:00:00.000Z",
  };

  it("그룹 매핑 화면은 그 매핑의 쓰기만 본다", () => {
    expect(viewLastWrite(map, "labels", A)).toBe("2026-12-18T01:00:00.000Z");
  });

  it("전체 그룹 모드 화면은 어느 매핑의 쓰기든 본다", () => {
    expect(viewLastWrite(map, "labels", ALL)).toBe("2026-12-18T02:00:00.000Z");
  });

  it("인스턴스 종류(사용자)는 매핑과 관계없이 본다", () => {
    expect(viewLastWrite(map, "users", A)).toBe("2026-12-18T03:00:00.000Z");
  });

  it("그룹 매핑 화면은 source 경로가 상위·하위로 겹치는 매핑(전체 그룹 모드의 최상위 그룹 쓰기 포함)의 쓰기도 본다", () => {
    const sub: GroupMapping = { source: "a/sub", target: "t/sub" };
    const m = {
      [writeScope("labels", { source: "a", target: "a" })]: "2026-12-18T05:00:00.000Z",
      [writeScope("labels", { source: "ab", target: "ab" })]: "2026-12-18T06:00:00.000Z",
    };
    // 하위 매핑 화면은 전체 그룹 모드가 남긴 상위 그룹 "a" 쓰기를 본다. 이름만 앞부분이 같은 "ab"는 겹치지 않는다
    expect(viewLastWrite(m, "labels", sub)).toBe("2026-12-18T05:00:00.000Z");
    // 상위 매핑 화면은 하위 매핑의 쓰기를 본다
    expect(viewLastWrite({ [writeScope("labels", sub)]: "2026-12-18T07:00:00.000Z" }, "labels", A)).toBe("2026-12-18T07:00:00.000Z");
    // 도구 연결 이름은 겹침으로 보지 않는다
    expect(viewLastWrite({ [writeScope("jenkins", { source: "p1/x", target: "p1/x" })]: "2026-12-18T07:00:00.000Z" }, "jenkins", { source: "p1", target: "p1" })).toBeUndefined();
  });

  it("범위 없이 올린 값(도구 기준선 잡기)은 그 종류의 모든 화면에 걸린다", () => {
    expect(viewLastWrite(map, "jenkins", { source: "p1", target: "p1" })).toBe("2026-12-18T04:00:00.000Z");
    expect(viewLastWrite(map, "nexus", { source: "p1", target: "p1" })).toBeUndefined();
  });
});
