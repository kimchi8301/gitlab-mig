import { describe, expect, it } from "vitest";
import { parseLsRemote, parsePorcelain, remoteMessages, lastProgress, stripProgress } from "@/lib/git";

describe("parseLsRemote", () => {
  const sha = (c: string) => c.repeat(40);
  it("브랜치·태그를 읽고 주석 태그의 ^{} 줄은 항목 대신 가리키는 커밋(peeled)으로 붙인다", () => {
    const out = [
      `${sha("a")}\trefs/heads/main`,
      `${sha("b")}\trefs/heads/feature/x`,
      `${sha("c")}\trefs/tags/v1.0`,
      `${sha("d")}\trefs/tags/v1.0^{}`,
      "",
    ].join("\n");
    expect(parseLsRemote(out)).toEqual([
      { kind: "branch", name: "main", sha: sha("a") },
      { kind: "branch", name: "feature/x", sha: sha("b") },
      { kind: "tag", name: "v1.0", sha: sha("c"), peeled: sha("d") },
    ]);
  });
  it("빈 저장소는 빈 배열", () => expect(parseLsRemote("")).toEqual([]));
});

describe("parsePorcelain", () => {
  it("ref별 성공·실패를 해석한다", () => {
    const out = [
      "To http://localhost:8082/dx-demo/app.git",
      " \trefs/heads/main:refs/heads/main\t41e1b8b..9c0ffee",
      "*\trefs/heads/new:refs/heads/new\t[new branch]",
      "=\trefs/tags/v1:refs/tags/v1\t[up to date]",
      "!\trefs/heads/dev:refs/heads/dev\t[rejected] (non-fast-forward)",
      "Done",
    ].join("\n");
    expect(parsePorcelain(out)).toEqual([
      { ref: "refs/heads/main", ok: true, summary: "41e1b8b..9c0ffee" },
      { ref: "refs/heads/new", ok: true, summary: "[new branch]" },
      { ref: "refs/tags/v1", ok: true, summary: "[up to date]" },
      { ref: "refs/heads/dev", ok: false, summary: "[rejected] (non-fast-forward)" },
    ]);
  });
  it("결과 줄이 없으면 빈 배열", () => expect(parsePorcelain("Done\n")).toEqual([]));
});

describe("remoteMessages", () => {
  it("remote: 줄의 서버 문구만 모은다", () => {
    const err = [
      "remote: ",
      "remote: ========================================================================",
      "remote: GitLab: You are not allowed to push code to protected branches on this project.",
      "remote: ========================================================================",
      "To http://localhost:8082/dx-demo/app.git",
      " ! [remote rejected] master -> master (pre-receive hook declined)",
      "error: failed to push some refs to 'http://localhost:8082/dx-demo/app.git'",
    ].join("\n");
    expect(remoteMessages(err)).toBe("GitLab: You are not allowed to push code to protected branches on this project.");
  });
  it("remote: 줄이 없으면 빈 문자열", () => expect(remoteMessages("error: failed to push some refs\n")).toBe(""));
});

describe("진행 표시 출력", () => {
  const stderr =
    "remote: Enumerating objects: 18, done.\nremote: Counting objects:   5% (1/18)\rremote: Counting objects: 100% (18/18), done.\n" +
    "Receiving objects:  10% (2/18)\rReceiving objects:  45% (8/18), 270.00 MiB | 7.50 MiB/s\n" +
    "remote: GitLab: You are not allowed to push code to protected branches on this project.\nfatal: unable to access\n";

  it("오류 문구에서 진행 줄을 걷어 낸다", () => {
    expect(stripProgress(stderr)).toBe(
      "remote: GitLab: You are not allowed to push code to protected branches on this project.\nfatal: unable to access",
    );
  });

  it("마지막 진행 줄을 고른다", () => {
    expect(lastProgress("Receiving objects:  10% (2/18)\rReceiving objects:  45% (8/18), 270.00 MiB | 7.50 MiB/s\r")).toEqual({
      text: "Receiving objects: 45% (8/18), 270.00 MiB | 7.50 MiB/s",
      remote: false,
    });
    expect(lastProgress("remote: Compressing objects: 100% (6/6), done.\n")).toEqual({ text: "Compressing objects: 100% (6/6), done.", remote: true });
    expect(lastProgress("fatal: something\n")).toBeUndefined();
  });
});
