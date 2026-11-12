import { describe, expect, it } from "vitest";
import { reserve } from "@/lib/rate-limit";

describe("reserve", () => {
  it("제한 안에서는 바로 보낸다", () => {
    const times: number[] = [];
    expect(reserve(times, 2, 1000)).toBe(0);
    expect(reserve(times, 2, 1001)).toBe(0);
    expect(times).toEqual([1000, 1001]);
  });

  it("제한에 닿으면 가장 오래된 요청이 창을 벗어날 때까지 기다릴 시간을 알려준다", () => {
    const times = [1000, 2000];
    expect(reserve(times, 2, 3000)).toBe(58_000);
    expect(times).toEqual([1000, 2000]);
  });

  it("1분이 지난 기록은 버린다", () => {
    const times = [1000, 2000];
    expect(reserve(times, 2, 61_000)).toBe(0);
    expect(times).toEqual([2000, 61_000]);
  });
});
