import { describe, expect, it } from "vitest";
import { credentialIds, firstDiff, jobPrefix, keepDestCredentials, maskSecretLine, normalizeConfig, stripCredentials } from "../lib/tools/jenkins-xml";
import { assetUrl, checksumDiff, isMetadata } from "../lib/tools/nexus";

const CRED = "com.cloudbees.hudson.plugins.folder.properties.FolderCredentialsProvider_-FolderCredentialsProperty";

describe("Jenkins config.xml 정규화", () => {
  it("XML 선언·plugin 버전·들여쓰기 차이는 같다고 본다", () => {
    const pretty = `<?xml version='1.1' encoding='UTF-8'?>\n<project plugin="a@1.0">\n  <description>d</description>\n</project>\n`;
    const compact = `<?xml version="1.0"?><project plugin="a@2.5"><description>d</description></project>`;
    expect(normalizeConfig(pretty)).toBe(normalizeConfig(compact));
  });

  it("스크립트 본문의 들여쓰기는 내용으로 남긴다", () => {
    const a = `<flow><script>node {\n  echo 1\n}</script></flow>`;
    const b = `<flow><script>node {\n    echo 1\n}</script></flow>`;
    expect(normalizeConfig(a)).not.toBe(normalizeConfig(b));
  });

  it("폴더 자격증명 저장소는 비교에서 뺀다", () => {
    const withCred = `<folder><properties><${CRED}><secret>{AQ}</secret></${CRED}></properties></folder>`;
    expect(normalizeConfig(withCred)).toBe(normalizeConfig(`<folder><properties></properties></folder>`));
    expect(stripCredentials(withCred)).not.toContain("secret");
  });

  it("쓸 때는 대상의 자격증명을 유지하고 원본 것은 보내지 않는다", () => {
    const origin = `<folder><description>v2</description><properties><${CRED}><id>src</id></${CRED}></properties></folder>`;
    const dest = `<folder><properties><${CRED}><id>tgt</id></${CRED}></properties></folder>`;
    const out = keepDestCredentials(origin, dest);
    expect(out).toContain("<id>tgt</id>");
    expect(out).not.toContain("<id>src</id>");
    expect(out).toContain("<description>v2</description>");
    expect(keepDestCredentials(origin, undefined)).not.toContain(CRED);
    expect(keepDestCredentials(`<folder><properties/></folder>`, dest)).toContain("<properties><");
  });

  it("처음 다른 줄을 찾는다", () => {
    expect(firstDiff("a\nb\nc", "a\nx\nc")).toEqual({ line: 2, from: "b", to: "x", count: 1 });
    expect(firstDiff("a", "a")).toBeNull();
  });

  it("폴더 경로를 job URL로 바꾼다", () => {
    expect(jobPrefix("team a/job#1")).toBe("/job/team%20a/job/job%231");
    expect(jobPrefix("")).toBe("");
  });
});

describe("Nexus 경로", () => {
  it("저장소 경로를 인코딩하되 / 는 유지한다", () => {
    expect(assetUrl("raw hosted", "a b/c#1.txt")).toBe("/repository/raw%20hosted/a%20b/c%231.txt");
  });

  it("maven-metadata.xml 은 마지막에 올릴 메타데이터로 본다", () => {
    expect(isMetadata("com/ex/app/maven-metadata.xml")).toBe(true);
    expect(isMetadata("maven-metadata.xml")).toBe(true);
    expect(isMetadata("com/ex/app/1.0/app-1.0.jar")).toBe(false);
  });
});

describe("검증 후 보강", () => {
  it("2.580 재직렬화 표기(엔티티·빈 요소·따옴표)를 같게 본다", () => {
    const old = `<project><description>it's "x"</description><actions></actions><a k='v'/></project>`;
    const re = `<?xml version='1.1' encoding='UTF-8'?>\n<project>\n  <description>it&apos;s &quot;x&quot;</description>\n  <actions/>\n  <a k="v"/>\n</project>`;
    expect(normalizeConfig(old)).toBe(normalizeConfig(re));
  });

  it("자격증명만 있던 properties 는 빈 properties 와 같다", () => {
    const withCred = `<f><properties><${CRED}><id>a</id></${CRED}></properties></f>`;
    expect(normalizeConfig(withCred)).toBe(normalizeConfig(`<f><properties/></f>`));
  });

  it("글 속 plugin= 문자열과 빈 줄은 내용으로 남긴다", () => {
    expect(normalizeConfig(`<s>echo plugin="x"</s>`)).toContain('plugin="x"');
    expect(normalizeConfig(`<s>a\n\nb</s>`)).not.toBe(normalizeConfig(`<s>a\nb</s>`));
  });

  it("properties 가 없거나 속성이 있어도 대상 자격증명을 심는다", () => {
    const dest = `<f><properties><${CRED}><id>tgt</id></${CRED}></properties></f>`;
    expect(keepDestCredentials(`<f><description/></f>`, dest)).toContain("<id>tgt</id>");
    expect(keepDestCredentials(`<f><properties class="x"></properties></f>`, dest)).toContain("<id>tgt</id>");
  });

  it("자격증명 ID 만 뽑고 비밀값 줄은 가린다", () => {
    expect(credentialIds(`<f><${CRED}><id>b</id><secret>{AQAAAB}</secret><id>a</id></${CRED}></f>`)).toEqual(["a", "b"]);
    expect(maskSecretLine("<secret>{AQAAABxx}</secret>")).toContain("숨김");
    expect(maskSecretLine("<authToken>abc</authToken>")).toContain("숨김");
    expect(maskSecretLine("<description>token 설명</description>")).toBe("<description>token 설명</description>");
  });

  it(". .. 경로는 거부한다", () => {
    expect(() => jobPrefix("a/../b")).toThrow();
    expect(() => assetUrl("r", "a/../../service/rest")).toThrow();
  });

  it("체크섬은 같은 종류끼리만 비교한다", () => {
    expect(checksumDiff({ path: "a", sha1: "1" }, { path: "a", sha1: "1" })).toBeNull();
    expect(checksumDiff({ path: "a", sha1: "1" }, { path: "a", sha1: "2" })).toMatchObject({ field: "sha1" });
    expect(checksumDiff({ path: "a", md5: "1" }, { path: "a", sha1: "1" })).toBe("unknown");
    expect(checksumDiff({ path: "a" }, { path: "a" })).toBe("unknown");
  });
});
