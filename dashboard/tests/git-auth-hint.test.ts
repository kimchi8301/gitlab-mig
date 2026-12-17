import { describe, expect, it } from "vitest";
import { authHint } from "@/lib/git";

describe("authHint", () => {
  it("git이 사용자 이름을 묻다 실패하면 안내를 붙인다", () => {
    expect(authHint("fatal: could not read Username for 'http://h': terminal prompts disabled")).toContain("리다이렉트");
  });
  it("404면 계정·git 설정 안내를 붙인다", () => {
    expect(authHint("fatal: repository 'http://h/x.git/' not found")).toContain("credential.helper");
  });
  it("다른 오류에는 붙이지 않는다", () => {
    expect(authHint("fatal: unable to access 'http://h/x.git/': Could not resolve host: h")).toBe("");
  });
});
