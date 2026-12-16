import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config";
import { hostGate } from "./host-limit";

type Auth = Record<string, string>;
export type PushResult = { ref: string; ok: boolean; summary: string };

function git(args: string[], env: Auth, cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, env: { ...process.env, ...env }, timeout: 600_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ code, stdout, stderr: stderr || (err ? err.message : "") });
      },
    );
  });
}

export type RemoteRef = { kind: "branch" | "tag"; name: string; sha: string };

/**
 * 원격 저장소의 브랜치·태그 목록. REST 브랜치 목록 API는 응답이 수십 초 캐시되어
 * 방금 올라간 커밋이 안 보일 수 있으므로 git 프로토콜로 직접 읽는다.
 */
export async function lsRemote(url: string, auth: Auth): Promise<RemoteRef[]> {
  // 비교 때 프로젝트마다 양쪽으로 뜨는 프로세스라 호스트당 동시 개수를 묶는다(fetch·push는 GitLab 구역이 한 번에 하나라 따로 묶지 않음)
  const res = await hostGate(url, () => git(["ls-remote", "--heads", "--tags", url], auth), "git");
  if (res.code !== 0) throw new Error(`git ls-remote 실패: ${res.stderr.trim()}`);
  return parseLsRemote(res.stdout);
}

export function parseLsRemote(stdout: string): RemoteRef[] {
  const out: RemoteRef[] = [];
  for (const line of stdout.split("\n")) {
    const m = /^([0-9a-f]{40,64})\trefs\/(heads|tags)\/(.+)$/.exec(line.trim());
    // 주석 태그의 ^{} 줄(가리키는 커밋)은 건너뛰고 태그 객체 SHA로 비교한다
    if (!m || m[3].endsWith("^{}")) continue;
    out.push({ kind: m[2] === "heads" ? "branch" : "tag", name: m[3], sha: m[1] });
  }
  return out;
}

/** 원본의 브랜치·태그를 로컬 bare 저장소로 가져온다 */
export async function fetchOrigin(cacheKey: string, originUrl: string, auth: Auth): Promise<string> {
  const dir = path.join(DATA_DIR, "repos", `${cacheKey}.git`);
  if (!fs.existsSync(path.join(dir, "HEAD"))) {
    fs.mkdirSync(dir, { recursive: true });
    const init = await git(["init", "--bare", "--quiet", dir], {});
    if (init.code !== 0) throw new Error(`git init 실패: ${init.stderr}`);
  }
  const res = await git(
    ["fetch", "--prune", "--force", "--quiet", originUrl, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"],
    auth,
    dir,
  );
  if (res.code !== 0) throw new Error(`git fetch 실패: ${res.stderr.trim()}`);
  return dir;
}

/** refspec 단위 결과를 돌려준다 (git push --porcelain 해석) */
export async function pushRefs(
  dir: string,
  destUrl: string,
  auth: Auth,
  refspecs: string[],
  leases: string[] = [],
): Promise<PushResult[]> {
  const res = await git(
    ["push", "--porcelain", ...leases.map((l) => `--force-with-lease=${l}`), destUrl, ...refspecs],
    auth,
    dir,
  );
  const results = parsePorcelain(res.stdout);
  if (results.length === 0 && res.code !== 0) throw new Error(`git push 실패: ${res.stderr.trim()}`);
  // 거부 사유(보호 브랜치·push 규칙 등)는 결과 줄이 아니라 "remote:" 줄로만 온다. ref별로 나뉘지 않아 실패한 ref 모두에 붙인다
  const reason = remoteMessages(res.stderr);
  return reason ? results.map((r) => (r.ok ? r : { ...r, summary: `${r.summary} — ${reason}` })) : results;
}

/** git push stderr의 "remote:" 줄에서 서버가 보낸 문구만 모은다 */
export function remoteMessages(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((l) => /^remote:\s*(.*)$/.exec(l.trim())?.[1]?.trim())
    .filter((l): l is string => !!l && !/^=+$/.test(l));
  return [...new Set(lines)].join(" ");
}

export function parsePorcelain(stdout: string): PushResult[] {
  const out: PushResult[] = [];
  for (const line of stdout.split("\n")) {
    const m = /^([ +\-*=!])\t([^\t]+)\t(.*)$/.exec(line);
    if (!m) continue;
    const [, flag, refs, summary] = m;
    out.push({ ref: refs.split(":").pop()!, ok: flag !== "!", summary: summary.trim() });
  }
  return out;
}
