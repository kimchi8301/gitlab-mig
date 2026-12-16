import { describe, expect, it } from "vitest";
import { stopOnAuthError, ToolError } from "@/lib/tools/http";

describe("stopOnAuthError", () => {
  it("401·403 뒤 남은 항목은 요청하지 않고 같은 사유로 실패", async () => {
    let calls = 0;
    const fn = stopOnAuthError(async (n: number) => {
      calls++;
      if (n === 1) throw new ToolError("target", 403, "target POST /x → 403 Forbidden");
      return "ok";
    });
    expect(await fn(0)).toBe("ok");
    await expect(fn(1)).rejects.toThrow("403");
    await expect(fn(2)).rejects.toThrow("앞 항목의 권한 오류로 시도하지 않음: target POST /x → 403 Forbidden");
    expect(calls).toBe(2);
  });

  it("다른 오류(404·500)는 다음 항목을 막지 않음", async () => {
    const fn = stopOnAuthError(async (n: number) => {
      if (n === 0) throw new ToolError("target", 500, "boom");
      return "ok";
    });
    await expect(fn(0)).rejects.toThrow("boom");
    expect(await fn(1)).toBe("ok");
  });
});
