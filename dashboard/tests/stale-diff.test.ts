import { describe, expect, it } from "vitest";
import { isStaleDiff, type DiffResponse } from "@/lib/client";

const res = (comparedAt?: string) => ({ comparedAt }) as DiffResponse;

describe("isStaleDiff", () => {
  const sync = "2026-12-18T03:44:12.000Z";

  it("동기화보다 먼저 시작한 비교면 낡은 결과다", () => {
    expect(isStaleDiff(res("2026-12-18T03:43:00.000Z"), "2026-12-18T03:50:00.000Z", sync)).toBe(true);
  });

  it("서버 비교 시각이 있으면 브라우저 시계(받은 시각)가 빨라도 서버 시각으로 잰다", () => {
    // PC 시계가 서버보다 빨라 받은 시각은 동기화 뒤로 보이지만, 비교는 동기화 전에 시작했다
    expect(isStaleDiff(res("2026-12-18T03:40:00.000Z"), "2026-12-18T03:45:00.000Z", sync)).toBe(true);
    expect(isStaleDiff(res("2026-12-18T03:45:00.000Z"), "2026-12-18T03:40:00.000Z", sync)).toBe(false);
  });

  it("서버 시각이 없는 옛 저장 결과는 받은 시각으로 잰다", () => {
    expect(isStaleDiff(res(), "2026-12-18T03:40:00.000Z", sync)).toBe(true);
    expect(isStaleDiff(res(), "2026-12-18T03:50:00.000Z", sync)).toBe(false);
  });

  it("동기화 기록이나 결과가 없으면 다시 비교하지 않는다", () => {
    expect(isStaleDiff(res("2026-12-18T03:40:00.000Z"), undefined, undefined)).toBe(false);
    expect(isStaleDiff(undefined, undefined, sync)).toBe(false);
  });
});
