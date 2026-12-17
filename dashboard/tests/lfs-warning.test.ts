import { describe, expect, it } from "vitest";
import { lfsEndpoint, lfsFetchWarning } from "@/lib/git";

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
});
