import { describe, expect, it } from "vitest";
import { lfsAuth, lfsEndpoint, lfsFetchWarning, lfsHrefRewrite } from "@/lib/git";

describe("lfsFetchWarning", () => {
  it("원본 서버에 없는 객체(404)는 oid 앞부분을 모아 알린다", () => {
    const oid = "65ed4978bc23306ec5b634c0c4618f73a2d7e25733ee0f03332f439b78936780";
    const stderr = `Fetching all references...\n[${oid}] Object does not exist on the server or you don't have permissions to access it: [404] Object does not exist\nerror: failed to fetch some objects`;
    const w = lfsFetchWarning(stderr);
    expect(w).toContain("원본 GitLab에 없는 LFS 객체 1개");
    expect(w).toContain("65ed4978bc23");
  });
  it("그 밖의 오류는 원문 끝부분을 붙인다", () => {
    expect(lfsFetchWarning("batch request: connection refused")).toBe("git lfs fetch 일부 실패: batch request: connection refused");
  });
});

describe("lfsEndpoint", () => {
  it("저장소 .lfsconfig보다 앞서도록 연결 주소의 LFS 주소를 -c로 넘긴다", () => {
    expect(lfsEndpoint("http://t/g/p.git")).toEqual(["-c", "lfs.url=http://t/g/p.git/info/lfs"]);
    expect(lfsEndpoint("http://t/g/p.git", true)).toEqual(["-c", "lfs.url=http://t/g/p.git/info/lfs", "-c", "lfs.pushurl=http://t/g/p.git/info/lfs"]);
  });

  it("LFS 인증 헤더는 LFS API 경로에만 붙인다", () => {
    const auth = { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: "Authorization: x", GIT_CONFIG_KEY_1: "credential.helper" };
    expect(lfsAuth(auth, "http://t/g/p.git")).toEqual({ ...auth, GIT_CONFIG_KEY_0: "http.http://t/g/p.git/info/lfs.extraHeader" });
    expect(auth.GIT_CONFIG_KEY_0).toBe("http.extraHeader");
  });

  it("external_url이 접속 주소와 다를 때만 LFS href를 바꾼다", () => {
    expect(lfsHrefRewrite("https://tmp.x/", "https://tmp.x/", true)).toEqual([]);
    expect(lfsHrefRewrite("https://tmp.x/", "HTTPS://TMP.X/", true)).toEqual([]);
    expect(lfsHrefRewrite("https://tmp.x/", undefined, true)).toEqual([]);
    expect(lfsHrefRewrite("https://tmp.x/", "https://prod.x/", true)).toEqual([
      "-c", "lfs.transfer.enablehrefrewrite=true", "-c", "url.https://tmp.x/.pushInsteadOf=https://prod.x/",
    ]);
    expect(lfsHrefRewrite("https://tmp.x/", "https://prod.x/", false)[3]).toBe("url.https://tmp.x/.insteadOf=https://prod.x/");
  });
});
