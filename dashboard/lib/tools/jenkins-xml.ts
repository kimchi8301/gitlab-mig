/**
 * Jenkins config.xml 비교·가공용 순수 함수 (Jenkins를 부르지 않는다).
 * 자격증명 저장소(폴더·멀티브랜치의 FolderCredentialsProperty)는 동기화 대상이 아니므로 비교에서 빼고, 쓸 때는 대상 것을 남긴다.
 * job 설정 안의 암호화 값({AQAAAB…})은 설정의 일부라 그대로 옮긴다(홈 복원으로 secrets/ 가 같아야 대상에서 풀림).
 */

const FOLDER_CREDENTIALS = "com.cloudbees.hudson.plugins.folder.properties.FolderCredentialsProvider_-FolderCredentialsProperty";
const CREDENTIALS_RE = new RegExp(`<(${FOLDER_CREDENTIALS.replace(/[.]/g, "\\.")})\\b[^>]*?(?:/>|>[\\s\\S]*?</\\1>)`, "g");

/** 폴더 자격증명 저장소 요소를 지운다 */
export function stripCredentials(xml: string): string {
  return xml.replace(CREDENTIALS_RE, "");
}

/** 폴더 자격증명 저장소에 든 자격증명 ID(값은 보지 않는다) */
export function credentialIds(xml: string): string[] {
  const block = xml.match(CREDENTIALS_RE)?.join("") ?? "";
  return [...block.matchAll(/<id>([^<]*)<\/id>/g)].map((m) => m[1]).sort();
}

/**
 * 비교용 정규화. 같은 설정이 버전·저장 경로에 따라 다르게 적히는 표기를 하나로 맞춘다.
 * - XML 선언(1.0/1.1), 태그의 plugin="이름@버전" 속성(대상은 플러그인을 최신화해 버전이 다름)
 * - 들여쓰기·한 줄 저장(createItem 직후), 빈 요소 <a></a> ↔ <a/>, 속성 따옴표 ' ↔ "
 * - 2.580 이 다시 직렬화하며 바꾸는 문자 참조(&apos; &quot; &#39; &#34;, &#13; ↔ &#xd;)
 * - 폴더 자격증명은 동기화하지 않으므로 뺀다
 * 글(스크립트 본문 등)의 들여쓰기·빈 줄은 내용이라 남긴다.
 */
export function normalizeConfig(xml: string): string {
  return stripCredentials(xml)
    .replace(/^\uFEFF/, "")
    .replace(/<\?xml[^>]*\?>/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/&apos;|&#39;|&#x27;/g, "'")
    .replace(/&quot;|&#34;|&#x22;/g, '"')
    .replace(/&#13;|&#xD;/g, "&#xd;")
    // 태그 안에서만 고친다(글 속 같은 글자는 건드리지 않음)
    .replace(/<[A-Za-z_][^<>]*>/g, (tag) =>
      tag.replace(/\s+plugin=(?:"[^"]*"|'[^']*')/g, "").replace(/(\s[\w.:-]+)='([^']*)'/g, '$1="$2"').replace(/\s+(\/?>)$/, "$1"),
    )
    .replace(/<([A-Za-z_][\w.:-]*)((?:\s[^<>]*?)?)>\s*<\/\1>/g, "<$1$2/>")
    .replace(/>\s*</g, ">\n<")
    .split("\n")
    // 태그 줄의 들여쓰기만 지운다
    .map((l) => (/^\s*</.test(l) ? l.trim() : l.trimEnd()))
    .join("\n")
    .trim();
}

/**
 * 원본 설정에 대상의 폴더 자격증명 저장소를 옮겨 심는다(원본 것은 보내지 않는다).
 * 폴더·멀티브랜치·조직 폴더 모두 자격증명 저장소를 가질 수 있어 유형과 상관없이 쓴다. 심을 곳을 못 찾으면 실패로 올린다.
 */
export function keepDestCredentials(originXml: string, destXml: string | undefined): string {
  const stripped = stripCredentials(originXml);
  const kept = destXml?.match(CREDENTIALS_RE)?.[0];
  if (!kept) return stripped;
  if (/<properties\s*\/>/.test(stripped)) return stripped.replace(/<properties\s*\/>/, `<properties>${kept}</properties>`);
  if (/<properties(\s[^>]*)?>/.test(stripped)) return stripped.replace(/<properties(\s[^>]*)?>/, (m) => `${m}${kept}`);
  // <properties>가 없으면 루트 요소 바로 아래에 만든다
  const root = stripped.match(/<(?![?!])[A-Za-z_][^<>]*?>/);
  if (root && !root[0].endsWith("/>")) {
    const at = root.index! + root[0].length;
    return `${stripped.slice(0, at)}<properties>${kept}</properties>${stripped.slice(at)}`;
  }
  throw new Error("대상의 폴더 자격증명을 유지할 위치를 찾지 못해 쓰지 않았습니다(수동 처리).");
}

/** 비밀값이 든 줄은 화면에 보이지 않게 가린다 */
export function maskSecretLine(line: string): string {
  return /\{AQAAAB|<(authToken|password|passphrase|secret|token|apiToken|privateKey)[\s/>]/i.test(line) ? "(비밀값 줄: 값 숨김)" : line;
}

/** 정규화한 두 설정에서 처음 다른 줄과 다른 줄 수 */
export function firstDiff(a: string, b: string): { line: number; from: string; to: string; count: number } | null {
  const x = a.split("\n");
  const y = b.split("\n");
  let first = -1;
  let count = 0;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    count++;
    if (first < 0) first = i;
  }
  if (first < 0) return null;
  return { line: first + 1, from: (x[first] ?? "(없음)").trim(), to: (y[first] ?? "(없음)").trim(), count };
}

/** "a/b/c" → /job/a/job/b/job/c */
export function jobPrefix(path: string): string {
  if (!path) return "";
  const parts = path.split("/");
  // URL 정규화로 다른 경로에 닿지 않게 . .. 은 받지 않는다(Jenkins도 이런 이름을 만들지 않는다)
  if (parts.some((p) => p === "." || p === ".." || p === "")) throw new Error(`쓸 수 없는 job 경로: ${path}`);
  return parts.map((s) => `/job/${encodeURIComponent(s)}`).join("");
}

export const FOLDER_CLASS = "com.cloudbees.hudson.plugins.folder.Folder";
