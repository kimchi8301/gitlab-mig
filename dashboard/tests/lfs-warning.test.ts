import { describe, expect, it } from "vitest";
import { diskShortage, gitConfigEnv, lfsAuth, lfsEndpoint, lfsFetchWarning, lfsHrefRewrite } from "@/lib/git";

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
    const auth: Record<string, string> = { ...gitConfigEnv([["http.extraHeader", "Authorization: x"], ["credential.helper", ""]]), GIT_ASKPASS: "a" };
    expect(lfsAuth(auth, "http://t/g/p.git")).toEqual({
      ...auth,
      GIT_CONFIG_PARAMETERS: "'http.http://t/g/p.git/info/lfs.extraHeader=Authorization: x' 'credential.helper='",
    });
    expect(auth.GIT_CONFIG_PARAMETERS).toBe("'http.extraHeader=Authorization: x' 'credential.helper='");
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

describe("diskShortage", () => {
  const G = 1024 ** 3;
  it("저장소 크기의 1.2배 + 5GB가 남아 있으면 받는다", () => {
    expect(diskShortage(30 * G, 20 * G)).toBeUndefined();
  });
  it("모자라면 사유를 돌려준다(크기를 몰라도 여유분은 본다)", () => {
    expect(diskShortage(28 * G, 20 * G)).toContain("건너뜀");
    expect(diskShortage(4 * G, undefined)).toContain("크기 모름");
  });
});
