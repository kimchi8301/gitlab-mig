import { describe, expect, it } from "vitest";
import { redact } from "@/lib/debug-log";

describe("redact", () => {
  it("토큰·인증 헤더를 가린다", () => {
    const s = redact('{"a":"glpat-AbC123_xyz","h":"Authorization: Basic b2F1dGgyOnNlY3JldA==","u":"http://oauth2:secret@host/x.git","p":"PRIVATE-TOKEN=abc"}');
    expect(s).not.toMatch(/AbC123|b2F1dGgy|secret|=abc/);
  });
  it("일반 문구는 그대로 둔다", () => expect(redact("git fetch 실패: timeout")).toBe("git fetch 실패: timeout"));
});
