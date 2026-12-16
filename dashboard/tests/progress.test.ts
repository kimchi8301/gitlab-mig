import { describe, expect, it } from "vitest";
import { mapLimit } from "@/lib/gitlab";
import { compareProgress, withProgress } from "@/lib/progress";

const tick = () => new Promise((r) => setTimeout(r, 1));

describe("compare progress", () => {
  it("중첩 mapLimit의 진행률이 줄지 않고 늘어나며, 끝나면 목록에서 빠진다", async () => {
    const seen: number[] = [];
    const sample = () => seen.push(compareProgress()["repos|0|forward"]);
    await withProgress("repos|0|forward", async () => {
      sample();
      // 프로젝트 4개, 프로젝트마다 항목 수가 다름
      await mapLimit([1, 3, 0, 5], 2, async (n) => {
        await mapLimit(Array.from({ length: n }, (_, i) => i), 2, async () => {
          await tick();
          sample();
        });
        sample();
      });
      sample();
    });
    expect(seen[0]).toBe(0);
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
    expect(seen.at(-1)).toBe(99);
    expect(compareProgress()).toEqual({});
  });

  it("비교 밖의 mapLimit는 진행률을 만들지 않는다", async () => {
    expect(await mapLimit([1, 2], 2, async (n) => n * 2)).toEqual([2, 4]);
    expect(compareProgress()).toEqual({});
  });
});
