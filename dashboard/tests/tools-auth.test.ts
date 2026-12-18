import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.stubEnv("DX_DATA_DIR", path.join(os.tmpdir(), `dx-tools-auth-${process.pid}`));
vi.mock("@/lib/debug-log", () => ({ dlog: () => undefined }));
vi.mock("@/lib/lanes", () => ({ runStopSignal: () => undefined }));
vi.mock("@/lib/host-limit", () => ({ hostGate: (_u: string, fn: () => unknown) => fn() }));

const { stopOnAuthError, ToolError, ToolHttp } = await import("@/lib/tools/http");
const { saveToolPairs } = await import("@/lib/config");

describe("stopOnAuthError", () => {
  it("401 뒤 남은 항목은 범위와 관계없이 요청하지 않고 같은 사유로 실패", async () => {
    let calls = 0;
    const fn = stopOnAuthError(
      async (n: { scope: string; fail?: boolean }) => {
        calls++;
        if (n.fail) throw new ToolError("target", 401, "target POST /x → 401 Unauthorized");
        return "ok";
      },
      (n) => n.scope,
    );
    expect(await fn({ scope: "a" })).toBe("ok");
    await expect(fn({ scope: "a", fail: true })).rejects.toThrow("401");
    await expect(fn({ scope: "b" })).rejects.toThrow("앞 항목의 인증 오류로 시도하지 않음: target POST /x → 401 Unauthorized");
    expect(calls).toBe(2);
  });

  it("403은 같은 범위의 남은 항목만 막고 다른 범위는 계속 쓴다", async () => {
    let calls = 0;
    const fn = stopOnAuthError(
      async (n: { scope: string; fail?: boolean }) => {
        calls++;
        if (n.fail) throw new ToolError("target", 403, "target PUT /repository/a/x → 403 Forbidden");
        return "ok";
      },
      (n) => n.scope,
    );
    await expect(fn({ scope: "a", fail: true })).rejects.toThrow("403");
    await expect(fn({ scope: "a" })).rejects.toThrow("같은 범위(a) 앞 항목의 권한 오류로 시도하지 않음");
    expect(await fn({ scope: "b" })).toBe("ok");
    expect(calls).toBe(2);
  });

  it("다른 오류(404·500)는 다음 항목을 막지 않음", async () => {
    const fn = stopOnAuthError(
      async (n: number) => {
        if (n === 0) throw new ToolError("target", 500, "boom");
        return "ok";
      },
      () => "s",
    );
    await expect(fn(0)).rejects.toThrow("boom");
    expect(await fn(1)).toBe("ok");
  });
});

describe("Jenkins CSRF crumb", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("403 No valid crumb이면 crumb과 세션 쿠키를 받아 한 번 다시 보내고, 다음 POST부터 함께 보낸다", async () => {
    const calls: { method: string; url: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      calls.push({ method: init.method!, url, headers });
      if (url.endsWith("/crumbIssuer/api/json")) {
        return new Response(JSON.stringify({ crumb: "c1", crumbRequestField: "Jenkins-Crumb" }), { headers: { "Set-Cookie": "JSESSIONID.x=abc; Path=/; HttpOnly" } });
      }
      if (!headers["Jenkins-Crumb"]) return new Response("<html><title>Error 403 No valid crumb was included in the request</title></html>", { status: 403 });
      return new Response("");
    });
    const http = new ToolHttp("target", { url: "http://j", user: "u", token: "pw" });
    await http.request("POST", "/job/a/config.xml", { body: "<x/>" });
    await http.request("POST", "/job/b/config.xml", { body: "<x/>" });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST http://j/job/a/config.xml",
      "GET http://j/crumbIssuer/api/json",
      "POST http://j/job/a/config.xml",
      "POST http://j/job/b/config.xml",
    ]);
    expect(calls[2].headers).toMatchObject({ "Jenkins-Crumb": "c1", Cookie: "JSESSIONID.x=abc" });
    expect(calls[3].headers).toMatchObject({ "Jenkins-Crumb": "c1" });
  });

  it("crumb 문제가 아닌 403은 다시 보내지 않는다", async () => {
    let n = 0;
    vi.stubGlobal("fetch", async () => (n++, new Response("Forbidden: no permission", { status: 403 })));
    const http = new ToolHttp("target", { url: "http://j", user: "u", token: "t" });
    await expect(http.request("POST", "/job/a/config.xml", { body: "<x/>" })).rejects.toMatchObject({ status: 403 });
    expect(n).toBe(1);
  });
});

describe("도구 연결 URL", () => {
  it("URL에 계정·비밀번호가 있으면 저장을 거부하고 오류 문구에 비밀번호를 넣지 않는다", () => {
    const ep = (url: string) => ({ url, user: "u", token: "t" });
    let err: Error | undefined;
    try {
      saveToolPairs("nexus", [{ name: "n", source: ep("https://admin:s3cret@nexus.example"), target: ep("https://t.example") }]);
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message).toContain("계정·비밀번호를 넣을 수 없습니다");
    expect(err?.message).not.toContain("s3cret");
  });
});
