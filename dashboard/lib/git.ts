import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config";
import { dlog, tail } from "./debug-log";
import { hostGate } from "./host-limit";

type Auth = Record<string, string>;
export type PushResult = { ref: string; ok: boolean; summary: string };

// 동기화 스위치를 끄면 시간 제한 없는 fetch·LFS 전송도 멈출 수 있게 도는 git 프로세스를 모아 둔다
const g = globalThis as typeof globalThis & { __dxGitProcs?: Set<ChildProcess>; __dxGitKilled?: WeakSet<ChildProcess> };
const procs = (g.__dxGitProcs ??= new Set());
const killed = (g.__dxGitKilled ??= new WeakSet());

/** 도는 git 프로세스를 모두 끝낸다(동기화 스위치를 끌 때) */
export function killRunningGit() {
  for (const p of procs) {
    killed.add(p);
    if (!p.pid) continue;
    // git은 git-remote-http·git-lfs 같은 하위 프로세스를 띄우므로 프로세스 트리째 끝낸다(하위가 남으면 출력 파이프가 안 닫혀 끝나지 않음)
    if (process.platform === "win32") execFile("taskkill", ["/pid", String(p.pid), "/T", "/F"], { windowsHide: true }, () => undefined);
    else execFile("pkill", ["-KILL", "-P", String(p.pid)], () => p.kill("SIGKILL"));
  }
}

let seq = 0;
const HEARTBEAT_MS = 60_000;

/** 받는 중인 데이터 크기(바이트): 팩 파일과 LFS 임시 파일. 진행 로그에서 멈춤과 느린 전송을 가르는 데 쓴다 */
function receivingBytes(cwd?: string): number {
  if (!cwd) return 0;
  let sum = 0;
  for (const sub of ["objects/pack", "lfs/incomplete", "lfs/tmp"]) {
    try {
      for (const f of fs.readdirSync(path.join(cwd, sub), { withFileTypes: true })) {
        if (f.isFile()) sum += fs.statSync(path.join(cwd, sub, f.name)).size;
      }
    } catch {
      // 폴더가 없으면 0
    }
  }
  return sum;
}

/** 기본 10분. 0이면 시간 제한 없음(큰 저장소 fetch·LFS 전송) */
function git(args: string[], env: Auth, cwd?: string, timeout = 600_000): Promise<{ code: number; stdout: string; stderr: string }> {
  const id = ++seq;
  const started = Date.now();
  const repo = cwd ? path.basename(cwd) : undefined;
  // 비교 때 프로젝트마다 도는 ls-remote·설정 명령은 실패하거나 느릴 때만 남긴다(로그가 묻히지 않게)
  const routine = args[0] === "ls-remote" || args[0] === "config";
  if (!routine) dlog("git.start", { id, repo, args, timeoutMs: timeout || null });
  // 오래 걸리는 명령은 1분마다 경과 시간과 받은 크기를 남긴다(크기가 늘지 않으면 멈춘 것)
  const beat = setInterval(() => dlog("git.progress", { id, repo, secs: Math.round((Date.now() - started) / 1000), receivedBytes: receivingBytes(cwd) }), HEARTBEAT_MS);
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      args,
      { cwd, env: { ...process.env, ...env }, timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        procs.delete(child);
        clearInterval(beat);
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        const ms = Date.now() - started;
        if (!routine || code !== 0 || ms > 5000) dlog("git.end", {
          id,
          repo,
          op: args[0] === "lfs" ? `lfs ${args[1]}` : args[0],
          code,
          ms,
          args: routine ? args : undefined,
          killedByStop: killed.has(child) || undefined,
          timedOut: (err as { killed?: boolean } | null)?.killed && !killed.has(child) ? true : undefined,
          stderr: stderr ? tail(stderr) : undefined,
          stdout: code !== 0 && stdout ? tail(stdout, 1000) : undefined,
        });
        resolve({ code, stdout, stderr: killed.has(child) ? "동기화 스위치를 꺼 중지함" : stderr || (err ? err.message : "") });
      },
    );
    procs.add(child);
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
    0,
  );
  if (res.code !== 0) throw new Error(`git fetch 실패: ${res.stderr.trim()}`);
  return dir;
}

/**
 * LFS 객체를 원본에서 받아 대상에 올린다. 대상 GitLab은 push한 커밋이 가리키는 LFS 객체가 없으면 push를 거부하므로 git push 전에 부른다.
 * 받기는 원본 전체 이력(--all), 올리기는 push할 ref의 이력만(refs가 비면 전체). 대상에 이미 있는 객체는 서버가 건너뛴다.
 * 받은 객체는 캐시 저장소(lfs/objects)에 남아 다음 동기화에서는 새 객체만 받는다.
 */
export async function syncLfs(dir: string, origin: { url: string; auth: Auth }, dest: { url: string; auth: Auth }, refs: string[]): Promise<void> {
  // git-lfs는 원격 이름으로 LFS 주소를 찾으므로 캐시 저장소에 원격을 둔다(주소에 토큰은 없다. 인증은 헤더 환경변수)
  for (const [k, v] of [
    ["remote.dxorigin.url", origin.url],
    ["remote.dxdest.url", dest.url],
    ["lfs.locksverify", "false"],
  ]) {
    const r = await git(["config", k, v], {}, dir);
    if (r.code !== 0) throw new Error(`git config 실패: ${r.stderr.trim()}`);
  }
  const fetched = await git(["lfs", "fetch", "--all", "dxorigin"], origin.auth, dir, 0);
  if (fetched.code !== 0) throw new Error(`git lfs fetch 실패: ${fetched.stderr.trim() || fetched.stdout.trim()}`);
  const pushed = await git(["lfs", "push", "dxdest", ...(refs.length ? refs : ["--all"])], dest.auth, dir, 0);
  if (pushed.code !== 0) throw new Error(`git lfs push 실패: ${pushed.stderr.trim() || pushed.stdout.trim()}`);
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
