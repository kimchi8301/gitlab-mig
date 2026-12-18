import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config";
import { dlog, tail } from "./debug-log";
import { hostGate } from "./host-limit";
import { isStopped, progressReporter } from "./lanes";

type Auth = Record<string, string>;

const sq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * `git -c`와 같은 설정을 환경변수로 넘긴다(인자로 넘기면 프로세스 목록에 토큰이 보임).
 * GIT_CONFIG_COUNT·KEY·VALUE는 git 2.31부터라 쓰지 않는다. 2.30 이하는 이를 무시해 시스템 credential.helper에 저장된
 * 다른 계정으로 접속하고, 그 계정이 프로젝트를 못 보면 "repository not found"로 끝난다. 'key=value' 형식은 모든 버전이 읽는다
 */
export const gitConfigEnv = (pairs: [string, string][]): Auth => ({
  GIT_CONFIG_PARAMETERS: pairs.map(([k, v]) => sq(`${k}=${v}`)).join(" "),
});
export type PushResult = { ref: string; ok: boolean; summary: string };

// 동기화 스위치를 끄면 시간 제한 없는 fetch·LFS 전송도 멈출 수 있게 도는 git 프로세스를 모아 둔다
const g = globalThis as typeof globalThis & { __dxGitProcs?: Set<ChildProcess>; __dxGitKilled?: WeakSet<ChildProcess> };
const procs = (g.__dxGitProcs ??= new Set());
const killed = (g.__dxGitKilled ??= new WeakSet());

/** git은 git-remote-http·git-lfs 같은 하위 프로세스를 띄우므로 프로세스 트리째 끝낸다(하위가 남으면 출력 파이프가 안 닫혀 끝나지 않음) */
function killTree(p: ChildProcess) {
  if (!p.pid) return;
  if (process.platform === "win32") execFile("taskkill", ["/pid", String(p.pid), "/T", "/F"], { windowsHide: true }, () => undefined);
  else execFile("pkill", ["-KILL", "-P", String(p.pid)], () => p.kill("SIGKILL"));
}

/** 도는 git 프로세스를 모두 끝낸다(동기화 스위치를 끌 때) */
export function killRunningGit() {
  for (const p of procs) {
    killed.add(p);
    killTree(p);
  }
}

/** 환경변수 숫자(없거나 숫자가 아니면 기본값) */
const envNumber = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return process.env[name]?.trim() && Number.isFinite(v) && v >= 0 ? v : fallback;
};

/**
 * 반쯤 끊긴 연결(서버가 응답하지 않는데 TCP는 살아 있음)에서 시간 제한 없는 fetch·push가 끝없이 기다리지 않게,
 * 전송 속도가 초당 1000바이트 미만인 채로 DX_GIT_LOW_SPEED_SECS초(기본 600, 0이면 끔)가 지나면 git(curl)이 스스로 끊게 한다
 */
export function lowSpeedArgs(): string[] {
  const secs = envNumber("DX_GIT_LOW_SPEED_SECS", 600);
  return secs > 0 ? ["-c", "http.lowSpeedLimit=1000", "-c", `http.lowSpeedTime=${Math.round(secs)}`] : [];
}

/** 출력도 받은 크기 변화도 없이 이 시간이 지나면 git을 끊는다(DX_GIT_STALL_MINUTES, 기본 15분, 0이면 끔). 진행 출력이 있는 큰 전송은 끊지 않는다 */
const stallMs = () => envNumber("DX_GIT_STALL_MINUTES", 15) * 60_000;

let seq = 0;
const HEARTBEAT_MS = 60_000;
const WATCH_MS = 5000;

/**
 * 저장소에 쌓인 데이터 크기(바이트): 객체 폴더(받는 중인 임시 팩, 풀린 객체 포함)와 LFS 임시 파일.
 * 시작 때와의 차이가 받은 크기다. 늘지 않으면 멈춘 것
 */
function receivingBytes(cwd?: string): number {
  if (!cwd) return 0;
  let sum = 0;
  const add = (dir: string) => {
    try {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        if (f.isFile()) sum += fs.statSync(path.join(dir, f.name)).size;
      }
    } catch {
      // 폴더가 없거나 임시 파일이 방금 지워졌으면 건너뛴다
    }
  };
  try {
    // 객체가 적은 fetch는 팩이 아니라 objects/xx 아래에 풀어 쓴다
    for (const d of fs.readdirSync(path.join(cwd, "objects"), { withFileTypes: true })) {
      if (d.isDirectory()) add(path.join(cwd, "objects", d.name));
    }
  } catch {
    // git 저장소가 아니면 0
  }
  add(path.join(cwd, "lfs/incomplete"));
  add(path.join(cwd, "lfs/tmp"));
  return sum;
}

const PROGRESS_LINE = /\d+% \(\d+\/\d+\)|^(remote: )?(Enumerating objects|Counting objects|Compressing objects|Delta compression|Total \d+)/;

/** git·git-lfs 출력에서 진행 표시 줄(\r로 덮어쓰는 줄 포함)을 걷어 낸다. 오류 문구·거부 사유만 남기려는 것 */
export function stripProgress(out: string): string {
  return out
    .split(/\r?\n/)
    .map((l) => l.split("\r").filter((s) => s.trim()).pop() ?? "")
    .filter((l) => l.trim() && !PROGRESS_LINE.test(l.trim()))
    .join("\n");
}

/** 출력 조각에서 마지막 진행 표시 줄(예: "Writing objects: 45% (3/6), 270.00 MiB | 7.50 MiB/s") */
export function lastProgress(chunk: string): { text: string; remote: boolean } | undefined {
  const line = chunk.split(/[\r\n]/).map((s) => s.trim()).filter((s) => /\d+% \(\d+\/\d+\)/.test(s)).pop();
  return line ? { text: line.replace(/^remote: /, "").replace(/\s+/g, " ").slice(0, 90), remote: line.startsWith("remote:") } : undefined;
}

/** 기본 10분. 0이면 시간 제한 없음(큰 저장소 fetch·push·LFS 전송) */
function git(args: string[], env: Auth, cwd?: string, timeout = 600_000): Promise<{ code: number; stdout: string; stderr: string }> {
  const id = ++seq;
  const started = Date.now();
  const repo = cwd ? path.basename(cwd) : undefined;
  // 비교 때 프로젝트마다 도는 ls-remote·설정 명령은 실패하거나 느릴 때만 남긴다(로그가 묻히지 않게)
  // 앞에 붙은 "-c 키=값"을 건너뛴 실제 하위 명령
  let at = 0;
  while (args[at] === "-c") at += 2;
  const cmd = args.slice(at);
  const routine = cmd[0] === "ls-remote" || cmd[0] === "config";
  if (!routine) dlog("git.start", { id, repo, args, timeoutMs: timeout || null });
  // 오래 걸리는 명령은 1분마다 경과 시간과 받은 크기를 남긴다(크기가 늘지 않으면 멈춘 것)
  // 진행 표시(--progress)는 상단 상태 줄로 보낸다. 출력도 받은 크기 변화도 없이 1분이 넘으면 그 시간을 보여 멈춤과 느린 전송을 가를 수 있게 한다
  const show = progressReporter();
  let progress: string | undefined;
  let lastOutput = started;
  // 진행 줄을 내는 명령(push·LFS)은 그 줄을 그대로 보여 준다. 받은 크기는 받는 동안 진행 줄이 없는 HTTP fetch에만 쓴다
  let hasLines = false;
  const onOutput = (d: string | Buffer) => {
    lastOutput = Date.now();
    const p = lastProgress(String(d));
    if (p) {
      // 서버 쪽 진행 줄(remote: Counting/Compressing)만 나온 fetch는 받는 동안 줄이 없으므로 받은 크기를 계속 보여 준다
      if (!p.remote) hasLines = true;
      show((progress = p.text));
    }
  };
  // HTTP fetch는 받는 동안 진행 줄을 내지 않는다. 받는 팩·LFS 임시 파일이 커지는 것으로 진행을 보여 준다
  const baseBytes = receivingBytes(cwd);
  let bytes = 0;
  const stallLimit = stallMs();
  let proc: ChildProcess | undefined;
  /** 무응답으로 끊었으면 끊을 때까지 진행 없던 분 */
  let stalledMin: number | undefined;
  const watch = setInterval(() => {
    const now = receivingBytes(cwd) - baseBytes;
    if (now !== bytes) {
      bytes = now;
      lastOutput = Date.now();
      if (now >= 1024 * 1024 && !hasLines) show((progress = `받은 크기 ${(now / 1024 / 1024).toFixed(0)} MB`));
    }
    const silentMin = Math.floor((Date.now() - lastOutput) / 60_000);
    if (silentMin >= 1) show(`${progress ? `${progress} · ` : ""}${silentMin}분째 진행 없음`);
    if (stallLimit > 0 && proc && stalledMin === undefined && Date.now() - lastOutput >= stallLimit) {
      stalledMin = Math.round((Date.now() - lastOutput) / 60_000);
      dlog("git.stalled", { id, repo, op: cmd[0], silentSecs: Math.round((Date.now() - lastOutput) / 1000) });
      killTree(proc);
    }
  }, WATCH_MS);
  const beat = setInterval(
    () => dlog("git.progress", { id, repo, secs: Math.round((Date.now() - started) / 1000), receivedBytes: bytes, progress, silentSecs: Math.round((Date.now() - lastOutput) / 1000) }),
    HEARTBEAT_MS,
  );
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      args,
      { cwd, env: { ...process.env, ...env }, timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        procs.delete(child);
        clearInterval(beat);
        clearInterval(watch);
        show(undefined);
        stderr = stripProgress(stderr);
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        const ms = Date.now() - started;
        if (!routine || code !== 0 || ms > 5000) dlog("git.end", {
          id,
          repo,
          op: cmd[0] === "lfs" ? `lfs ${cmd[1]}` : cmd[0],
          code,
          ms,
          args: routine ? args : undefined,
          killedByStop: killed.has(child) || undefined,
          stalled: stalledMin !== undefined || undefined,
          timedOut: (err as { killed?: boolean } | null)?.killed && !killed.has(child) ? true : undefined,
          stderr: stderr ? tail(stderr) : undefined,
          // 진행 줄은 stderr에서 걷어 내므로 마지막 줄(예: "Downloading LFS objects: 100% (5/5)")을 따로 남겨 받은·올린 개수를 알 수 있게 한다
          progress,
          stdout: code !== 0 && stdout ? tail(stdout, 1000) : undefined,
        });
        const stallMsg = `무응답으로 끊음: ${stalledMin}분 동안 출력·진행 없음(DX_GIT_STALL_MINUTES로 조정)`;
        resolve({
          code: stalledMin !== undefined && code === 0 ? 1 : code,
          stdout,
          stderr: killed.has(child) ? "동기화 스위치를 꺼 중지함" : stalledMin !== undefined ? `${stallMsg}${stderr ? ` — ${stderr}` : ""}` : stderr || (err ? err.message : ""),
        });
      },
    );
    proc = child;
    procs.add(child);
    child.stderr?.on("data", onOutput);
    // git-lfs는 진행 표시를 stdout으로 낸다
    if (cmd[0] === "lfs") child.stdout?.on("data", onOutput);
  });
}

/** 인증 실패 문구에 붙일 안내. 토큰이 맞는데도 나면 대부분 주소가 리다이렉트되는 경우다 */
export const authHint = (stderr: string) =>
  /could not read Username|terminal prompts disabled|Authentication failed|HTTP Basic: Access denied/i.test(stderr)
    ? " — git 인증 실패: 토큰 권한(read_repository·write_repository)과 만료를 확인하고, 연결 주소가 다른 주소(https·다른 호스트)로 리다이렉트되면 최종 주소로 등록하세요"
    : /repository '.*' not found|could not be found or you don't have permission/i.test(stderr)
      ? " — 서버가 404를 줌: 토큰 계정이 이 프로젝트를 볼 수 없거나, 이 서버의 git 설정(credential.helper·url.*.insteadOf·프록시 환경변수)이 다른 계정·주소로 요청을 보냄"
      : "";

/**
 * peeled: 주석 태그가 가리키는 커밋(ls-remote의 ^{} 줄). 가벼운 태그·브랜치는 sha가 곧 커밋이라 비워 둔다.
 * kind mr: GitLab MR head(refs/merge-requests/<iid>/head). name은 iid
 */
export type RemoteRef = { kind: "branch" | "tag" | "mr"; name: string; sha: string; peeled?: string };

/**
 * 원격 저장소의 브랜치·태그 목록. REST 브랜치 목록 API는 응답이 수십 초 캐시되어
 * 방금 올라간 커밋이 안 보일 수 있으므로 git 프로토콜로 직접 읽는다.
 * mergeRequests: MR head도 같은 ls-remote 한 번으로 함께 읽는다(패턴으로 골라 MR merge ref·keep-around 같은 내부 ref는 받지 않음)
 */
export async function lsRemote(url: string, auth: Auth, mergeRequests = false): Promise<RemoteRef[]> {
  const args = mergeRequests ? ["ls-remote", url, "refs/heads/*", "refs/tags/*", "refs/merge-requests/*/head"] : ["ls-remote", "--heads", "--tags", url];
  // 비교 때 프로젝트마다 양쪽으로 뜨는 프로세스라 호스트당 동시 개수를 묶는다(fetch·push는 GitLab 구역이 한 번에 하나라 따로 묶지 않음)
  const res = await hostGate(url, () => git(args, auth), "git");
  if (res.code !== 0) throw new Error(`git ls-remote 실패: ${res.stderr.trim()}${authHint(res.stderr)}`);
  return parseLsRemote(res.stdout);
}

export function parseLsRemote(stdout: string): RemoteRef[] {
  const out: RemoteRef[] = [];
  const peeled = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const mr = /^([0-9a-f]{40,64})\trefs\/merge-requests\/(\d+)\/head$/.exec(line.trim());
    if (mr) {
      out.push({ kind: "mr", name: mr[2], sha: mr[1] });
      continue;
    }
    const m = /^([0-9a-f]{40,64})\trefs\/(heads|tags)\/(.+)$/.exec(line.trim());
    if (!m) continue;
    // 주석 태그의 ^{} 줄(가리키는 커밋)은 항목으로 두지 않고 태그 객체 SHA로 비교한다. 커밋은 peeled로 붙인다(충돌 팝업의 커밋 조회용)
    if (m[3].endsWith("^{}")) peeled.set(m[3].slice(0, -3), m[1]);
    else out.push({ kind: m[2] === "heads" ? "branch" : "tag", name: m[3], sha: m[1] });
  }
  for (const r of out) {
    const c = r.kind === "tag" ? peeled.get(r.name) : undefined;
    if (c) r.peeled = c;
  }
  return out;
}

const CACHE_ROOT = path.join(DATA_DIR, "repos");
const originCacheDir = (cacheKey: string) => path.join(CACHE_ROOT, `${cacheKey}.git`);
const GiB = 1024 ** 3;
/** 받을 저장소 크기에 더해 남겨 둘 여유(통계가 늦게 갱신되거나 pack이 커지는 경우, 다른 프로세스 몫) */
const DISK_RESERVE = 5 * GiB;

/** 원본 캐시를 둘 디스크의 남은 바이트 */
export function cacheFreeBytes(): number {
  fs.mkdirSync(CACHE_ROOT, { recursive: true });
  const s = fs.statfsSync(CACHE_ROOT);
  return s.bavail * s.bsize;
}

/** 프로젝트(git + LFS, 바이트)를 받으면 디스크가 모자랄 때 그 사유. 크기를 모르면 여유분만 본다 */
export function diskShortage(free: number, size: number | undefined): string | undefined {
  const need = Math.ceil((size ?? 0) * 1.2) + DISK_RESERVE;
  if (free >= need) return undefined;
  const gb = (n: number) => `${(n / GiB).toFixed(1)}GB`;
  return `디스크 여유 ${gb(free)} < 필요 ${gb(need)}(저장소 ${size === undefined ? "크기 모름" : gb(size)} + 여유 ${gb(DISK_RESERVE)}) → 받지 않고 건너뜀. data/ 디스크를 늘리거나 비운 뒤 다시 동기화`;
}

/** 지난 실행이 중단돼 남은 원본 캐시를 모두 지운다. GitLab 구역은 한 번에 하나만 돌아 실행 중인 캐시는 없다 */
export function clearOriginCaches() {
  try {
    fs.rmSync(CACHE_ROOT, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    dlog("repos.cache-remove-failed", { cacheKey: "*", error: (e as Error).message });
  }
}

/**
 * 대소문자를 무시하는 파일시스템에서 한 파일·폴더로 겹치는 ref 전체 이름(Feature/feature, Foo/x/foo/y, Foo/foo/x).
 * 이런 ref는 캐시에 함께 받을 수 없고, 받더라도 한쪽 이름으로 다른 쪽 SHA를 읽을 수 있다
 */
export function caseCollisions(names: string[]): string[] {
  const prefixes = (n: string) => n.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"));
  const seen = new Map<string, Set<string>>();
  for (const n of names) {
    for (const p of prefixes(n)) seen.set(p.toLowerCase(), (seen.get(p.toLowerCase()) ?? new Set()).add(p));
  }
  return names.filter((n) => prefixes(n).some((p) => seen.get(p.toLowerCase())!.size > 1));
}

/**
 * Windows(NTFS)에서 파일 이름에 쓸 수 없는데 git ref 이름에는 쓸 수 있는 문자(" < > |)가 든 ref.
 * 파일 방식 ref 저장소에서는 이런 ref 하나 때문에 fetch 전체가 "cannot lock ref … Invalid argument"로 실패한다
 */
export function windowsInvalidRefs(names: string[]): string[] {
  return names.filter((n) => /["<>|]/.test(n));
}

/** 원본 캐시 자리에 빈 bare 저장소를 만든다(있으면 그대로). 대상 ref 삭제만 할 때는 받지 않고 이것만 쓴다 */
export async function initOriginCache(cacheKey: string): Promise<string> {
  const dir = originCacheDir(cacheKey);
  if (!fs.existsSync(path.join(dir, "HEAD"))) {
    fs.mkdirSync(dir, { recursive: true });
    const init = await git(["init", "--bare", "--quiet", dir], {});
    if (init.code !== 0) throw new Error(`git init 실패: ${init.stderr}`);
  }
  return dir;
}

/** reftable ref 저장 형식(git 2.45+)을 쓸 수 있으면 true. ref를 파일이 아닌 표에 적어 대소문자를 무시하는 파일시스템에서도 Hotfix·hotfix를 함께 담는다 */
let reftable: Promise<boolean> | undefined;
export function supportsReftable(): Promise<boolean> {
  return (reftable ??= git(["--version"], {}).then((r) => {
    const m = /(\d+)\.(\d+)/.exec(r.stdout);
    return !!m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 45));
  }));
}

/**
 * 원본의 브랜치·태그를 로컬 bare 저장소로 가져온다.
 * 캐시가 대소문자를 무시하면(core.ignorecase, Windows·macOS) git 2.45 이상에서는 처음부터 reftable 캐시로 받는다.
 * ref를 파일로 두지 않아 대소문자만 다른 ref, Windows에서 못 쓰는 문자(" < > |)가 든 ref도 함께 받는다.
 * 비교 뒤 원본에 새로 생긴 이런 ref도 받히도록 겹침 여부와 관계없이 reftable로 만든다.
 * git이 2.45 미만이면 그런 ref는 받지 않고 skipped로 돌려준다(push하지 않음)
 */
export async function fetchOrigin(cacheKey: string, originUrl: string, auth: Auth): Promise<{ dir: string; skipped: string[] }> {
  let dir = await initOriginCache(cacheKey);
  const ignoreCase = (await git(["config", "--bool", "core.ignorecase"], {}, dir)).stdout.trim() === "true";
  let skipped: string[] = [];
  if (ignoreCase && (await supportsReftable())) {
    const format = (await git(["rev-parse", "--show-ref-format"], {}, dir)).stdout.trim();
    if (format !== "reftable") {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      dir = originCacheDir(cacheKey);
      fs.mkdirSync(dir, { recursive: true });
      const init = await git(["init", "--bare", "--quiet", "--ref-format=reftable", dir], {});
      if (init.code !== 0) throw new Error(`git init(reftable) 실패: ${init.stderr}`);
    }
  } else if (ignoreCase || process.platform === "win32") {
    const names = (await lsRemote(originUrl, auth)).map((r) => `refs/${r.kind === "branch" ? "heads" : "tags"}/${r.name}`);
    const bad = new Set([...(ignoreCase ? caseCollisions(names) : []), ...(process.platform === "win32" ? windowsInvalidRefs(names) : [])]);
    skipped = names.filter((n) => bad.has(n));
    if (skipped.length) dlog("git.case-collision", { repo: cacheKey, skipped });
  }
  const res = await git(
    // 제외 refspec(^…)은 git 2.29부터
    [...lowSpeedArgs(), "fetch", "--prune", "--force", "--progress", originUrl, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*", ...skipped.map((r) => `^${r}`)],
    auth,
    dir,
    0,
  );
  if (res.code !== 0) throw new Error(`git fetch 실패: ${res.stderr.trim()}`);
  return { dir, skipped };
}

/** 원본 MR 커밋(head·병합·squash·base·start)을 받아 둘 캐시 저장소 ref. 대상에는 보관 태그로 올린다 */
export const MR_CACHE_PREFIX = "refs/dx-mr/";

/** local: 받아 둘 캐시 ref. sources: 받을 곳(앞에서부터 시도). 보통 커밋 SHA, 그다음 MR ref·keep-around ref */
export type CommitFetch = { local: string; sources: string[] };

/**
 * 브랜치·태그에서 닿지 않는 커밋(병합 MR의 병합·squash 커밋 등)을 캐시 ref로 받는다(fetchOrigin 뒤에 부른다).
 * GitLab은 광고하지 않은 커밋도 SHA로 받을 수 있다(CI가 git fetch origin <SHA>로 받는 방식). 한 번에 받고,
 * 하나라도 못 받아 실패하면 하나씩 sources 순서대로 다시 받는다. 끝내 못 받은 local ref와 사유를 돌려준다
 */
export async function fetchCommits(dir: string, originUrl: string, auth: Auth, list: CommitFetch[]): Promise<Map<string, string>> {
  const failed = new Map<string, string>();
  if (!list.length) return failed;
  const run = (specs: string[]) => git([...lowSpeedArgs(), "fetch", "--no-tags", "--force", "--progress", originUrl, ...specs], auth, dir, 0);
  const all = await run(list.map((c) => `+${c.sources[0]}:${c.local}`));
  if (all.code === 0) return failed;
  for (const c of list) {
    let reason = "";
    for (const src of c.sources) {
      if (isStopped()) throw new Error("동기화 스위치를 꺼 중지함");
      const one = await run([`+${src}:${c.local}`]);
      if (one.code === 0) {
        reason = "";
        break;
      }
      reason = one.stderr.trim();
    }
    if (reason) failed.set(c.local, tail(reason, 300));
  }
  return failed;
}

/** 캐시 저장소에 있는 브랜치·태그·받은 MR head의 전체 이름(refs/heads/…, refs/tags/…, refs/dx-mr/…) */
export async function localRefs(dir: string): Promise<Set<string>> {
  const r = await git(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags", MR_CACHE_PREFIX.slice(0, -1)], {}, dir);
  if (r.code !== 0) throw new Error(`git for-each-ref 실패: ${r.stderr.trim()}`);
  return new Set(r.stdout.split("\n").map((s) => s.trim()).filter(Boolean));
}

/**
 * fetchOrigin이 받은 저장소(LFS 객체 포함)를 지운다. 프로젝트 하나를 push하면 더 쓰지 않으므로 디스크를 바로 돌려준다.
 * 다음 동기화는 처음부터 다시 받는다. 지우지 못해도 동기화 결과에는 영향이 없어 기록만 남긴다
 */
export function removeOriginCache(cacheKey: string) {
  try {
    fs.rmSync(originCacheDir(cacheKey), { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    dlog("repos.cache-remove-failed", { cacheKey, error: (e as Error).message });
  }
}

/**
 * push할 ref(비면 캐시 저장소의 모든 브랜치·태그) 끝 커밋의 .gitattributes 중 하나라도 LFS 필터를 쓰면 true.
 * GitLab 통계(lfs_objects_size)는 늦게 갱신되어 0일 수 있으므로 저장소 내용으로 판단한다.
 * 판단할 수 없으면(태그가 커밋이 아닌 객체를 가리키는 등) LFS 전송을 하는 쪽으로 true
 */
export async function usesLfs(dir: string, refs: string[]): Promise<boolean> {
  let tips = refs;
  if (!tips.length) {
    const r = await git(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags"], {}, dir);
    if (r.code !== 0) return true;
    tips = r.stdout.split("\n").filter(Boolean);
  }
  // 명령줄 길이 한도(Windows 32K) 때문에 나눠서 찾는다
  for (let i = 0; i < tips.length; i += 200) {
    const r = await git(["grep", "-q", "-e", "filter=lfs", ...tips.slice(i, i + 200), "--", ":(glob)**/.gitattributes"], {}, dir);
    // 0: 찾음, 1: 없음, 그 밖: 판단 못 함
    if (r.code !== 1) return true;
  }
  return false;
}

/**
 * LFS 객체를 원본에서 받아 대상에 올린다. 대상 GitLab은 push한 커밋이 가리키는 LFS 객체가 없으면 push를 거부하므로 git push 전에 부른다.
 * 받기는 원본 전체 이력(--all), 올리기는 push할 ref의 이력만(refs가 비면 전체). 대상에 이미 있는 객체는 서버가 건너뛴다.
 * 받은 객체는 캐시 저장소(lfs/objects)에 남아 다음 동기화에서는 새 객체만 받는다.
 */
export type LfsRemote = { url: string; auth: Auth; rewrite?: string[] };

export async function syncLfs(dir: string, origin: LfsRemote, dest: LfsRemote, refs: string[]): Promise<string | undefined> {
  // git-lfs는 원격 이름으로 LFS 주소를 찾으므로 캐시 저장소에 원격을 둔다(주소에 토큰은 없다. 인증은 헤더 환경변수)
  for (const [k, v] of [
    ["remote.dxorigin.url", origin.url],
    ["remote.dxdest.url", dest.url],
    ["lfs.locksverify", "false"],
  ]) {
    const r = await git(["config", k, v], {}, dir);
    if (r.code !== 0) throw new Error(`git config 실패: ${r.stderr.trim()}`);
  }
  // 터미널이 아니어도 진행 표시를 내게 한다. 연결 설정의 원본 주소로 받고, 안 되면 저장소의 .lfsconfig 주소(별도 LFS 서버일 수 있음)로 한 번 더 받는다
  const fetchArgs = ["lfs", "fetch", "--all", "dxorigin"];
  const env = { ...lfsAuth(origin.auth, origin.url), GIT_LFS_FORCE_PROGRESS: "1" };
  const rewrite = origin.rewrite ?? [];
  let fetched = await git([...rewrite, ...lfsEndpoint(origin.url), ...fetchArgs], env, dir, 0);
  if (fetched.code !== 0) {
    // 스위치를 꺼 끊긴 받기를 실패로 보고 다른 주소로 다시 받지 않는다
    stopIfOff();
    const viaConfig = await git([...rewrite, ...fetchArgs], env, dir, 0);
    if (viaConfig.code === 0) fetched = viaConfig;
  }
  // 일부 객체를 받지 못해도(원본에 포인터만 있음) 받은 객체는 올리고 git push로 넘어간다.
  // 한 객체 때문에 프로젝트 전체를 멈추면 문제없는 브랜치까지 반영되지 않으므로, 오류는 문구로만 돌려주고 ref별 결과는 git push가 가른다
  const warnings: string[] = [];
  if (fetched.code !== 0) warnings.push(lfsFetchWarning(fetched.stderr.trim() || stripProgress(fetched.stdout).trim()));
  const pushWarn = await pushLfs(dir, dest, refs);
  if (pushWarn) warnings.push(pushWarn);
  return warnings.length ? warnings.join(" / ") : undefined;
}

/**
 * 받아 둔 LFS 객체를 대상에 올린다(syncLfs가 원격 dxdest를 설정한 뒤에 부른다). refs가 비면 전체.
 * git-lfs는 올릴 객체 하나라도 로컬에 없으면 아무것도 올리지 않으므로, 실패하면 ref를 나눠 다시 올린다(호출자)
 */
export async function pushLfs(dir: string, dest: LfsRemote, refs: string[]): Promise<string | undefined> {
  stopIfOff();
  const pushed = await git(
    [...(dest.rewrite ?? []), ...lfsEndpoint(dest.url, true), "lfs", "push", "dxdest", ...(refs.length ? refs : ["--all"])],
    { ...lfsAuth(dest.auth, dest.url), GIT_LFS_FORCE_PROGRESS: "1" },
    dir,
    0,
  );
  return pushed.code === 0 ? undefined : `git lfs push 실패: ${tail(pushed.stderr.trim() || stripProgress(pushed.stdout).trim(), 400)}`;
}

/**
 * LFS 주소를 연결 설정의 저장소 주소로 못 박는다.
 * 저장소에 .lfsconfig(lfs.url)가 있으면 git-lfs는 원격 주소보다 그 값을 먼저 써서(캐시 저장소의 HEAD 브랜치에서 읽음),
 * 대상에 올린다면서 원본 LFS 서버로 올리고 성공으로 끝난다. 그러면 대상은 객체가 없다며 push를 거부한다.
 * 주소에 토큰은 없으므로 명령 인자로 넘긴다(인증은 헤더 환경변수)
 */
export function lfsEndpoint(repoUrl: string, push = false): string[] {
  const url = `${repoUrl}/info/lfs`;
  return ["-c", `lfs.url=${url}`, ...(push ? ["-c", `lfs.pushurl=${url}`] : [])];
}

/**
 * GitLab은 LFS 업로드·다운로드 주소(batch 응답의 href)를 접속 주소가 아니라 external_url로 만든다.
 * 이관 중처럼 external_url(예: 컷오버 뒤 도메인)과 접속 주소가 다르면 git-lfs가 엉뚱한 서버로 올리고 성공으로 끝나므로,
 * href의 external_url 부분을 연결 설정 주소로 바꾸게 한다(git-lfs 2.8+). 같으면 아무것도 넣지 않는다
 */
/**
 * LFS 명령용 인증. GitLab batch 응답의 href에는 Authorization 헤더가 따로 들어 있어, 인증 헤더를 모든 요청에 붙이면
 * 업로드·다운로드 요청에 Authorization이 두 번 실리고 GitLab nginx가 400으로 거부한다. 헤더는 LFS API 경로에만 붙인다
 */
export function lfsAuth(auth: Auth, repoUrl: string): Auth {
  const params = auth.GIT_CONFIG_PARAMETERS;
  if (!params) return auth;
  return { ...auth, GIT_CONFIG_PARAMETERS: params.replace("'http.extraHeader=", sq(`http.${repoUrl}/info/lfs.extraHeader=`).slice(0, -1)) };
}

export function lfsHrefRewrite(base: string, externalBase: string | undefined, push: boolean): string[] {
  if (!externalBase || externalBase.toLowerCase() === base.toLowerCase()) return [];
  return ["-c", "lfs.transfer.enablehrefrewrite=true", "-c", `url.${base}.${push ? "pushInsteadOf" : "insteadOf"}=${externalBase}`];
}

/**
 * push가 "LFS objects are missing"으로 거부됐을 때 어디서 빠졌는지 가린다.
 * 캐시 저장소 전체 이력의 LFS 포인터 중 대상 프로젝트에 없는 객체(대상 LFS batch API로 확인)와, 그중 원본에서 받지 못한(캐시에 없는) 객체를 센다
 */
export async function diagnoseLfs(dir: string, dest: { url: string; auth: Auth }): Promise<string> {
  const ls = await git(["lfs", "ls-files", "--long", "--all"], dest.auth, dir);
  if (ls.code !== 0) return `LFS 진단 실패: ${tail(ls.stderr, 200)}`;
  const oids = [...new Set([...ls.stdout.matchAll(/^([0-9a-f]{64}) [*-] /gm)].map((m) => m[1]))];
  if (!oids.length) return "LFS 진단: 이력에서 git-lfs가 인식한 포인터가 없음(대상 GitLab만 포인터로 판단) → 포인터 형식 확인 필요";
  const local = (oid: string) => fs.existsSync(path.join(dir, "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid));
  const basic = Buffer.from(`oauth2:${dest.auth.DX_GIT_PASSWORD ?? ""}`).toString("base64");
  const missing: string[] = [];
  try {
    for (let i = 0; i < oids.length; i += 100) {
      const res = await fetch(`${dest.url}/info/lfs/objects/batch`, {
        method: "POST",
        headers: { Accept: "application/vnd.git-lfs+json", "Content-Type": "application/vnd.git-lfs+json", Authorization: `Basic ${basic}` },
        body: JSON.stringify({ operation: "download", transfers: ["basic"], objects: oids.slice(i, i + 100).map((oid) => ({ oid, size: 0 })) }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) return `LFS 진단 실패: 대상 batch API ${res.status}`;
      const body = (await res.json()) as { objects?: { oid: string; error?: unknown }[] };
      for (const o of body.objects ?? []) if (o.error) missing.push(o.oid);
    }
  } catch (e) {
    return `LFS 진단 실패: ${(e as Error).message}`;
  }
  const notFetched = missing.filter((o) => !local(o));
  const head = (list: string[]) => list.slice(0, 3).map((o) => o.slice(0, 12)).join(", ") + (list.length > 3 ? " 외" : "");
  dlog("lfs.diagnose", { repo: path.basename(dir), pointers: oids.length, missingOnDest: missing.length, notFetched: notFetched.length, sample: missing.slice(0, 5) });
  if (!missing.length) return `LFS 진단: 포인터 ${oids.length}개의 객체가 대상 프로젝트에 모두 있음 → 대상 GitLab 판정 문제로 보임`;
  if (notFetched.length === missing.length)
    return `LFS 진단: 대상에 없는 객체 ${missing.length}개(${head(missing)})를 원본에서 받지 못함 → 원본 계정의 LFS 다운로드 권한(프로젝트 멤버·관리자 여부)이나 원본 객체 유무를 확인하세요`;
  return `LFS 진단: 대상에 없는 객체 ${missing.length}개(${head(missing)}) 중 ${missing.length - notFetched.length}개는 원본에서 받았는데 대상에 올라가지 않음 → 대상 계정의 쓰기 권한·LFS 설정 확인 필요${notFetched.length ? `, ${notFetched.length}개는 원본에서도 받지 못함` : ""}`;
}

/** 동기화 스위치를 껐으면 대상에 쓰기 전에 멈춘다. 호출자(repos)는 isStopped()로 이 예외를 STOPPED 결과로 바꾼다 */
function stopIfOff() {
  if (isStopped()) throw new Error("동기화 스위치를 꺼 쓰는 도중 중지함");
}

/** 원본 서버에 없는 객체(404)는 oid를 뽑아 알린다. 그 밖의 오류는 끝부분만 */
export function lfsFetchWarning(stderr: string): string {
  const missing = [...new Set([...stderr.matchAll(/\[([0-9a-f]{64})\][^\n]*(?:does not exist|404)/gi)].map((m) => m[1].slice(0, 12)))];
  return missing.length
    ? `원본 GitLab에 없는 LFS 객체 ${missing.length}개(${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " 외" : ""}): 포인터만 커밋돼 있음. 원본에서 git lfs fsck로 확인하고, 파일을 가진 PC에서 git lfs push --all 필요`
    : `git lfs fetch 일부 실패: ${tail(stderr, 400)}`;
}

/** refspec 단위 결과를 돌려준다 (git push --porcelain 해석) */
export async function pushRefs(
  dir: string,
  destUrl: string,
  auth: Auth,
  refspecs: string[],
  leases: string[] = [],
  pushOptions: string[] = [],
): Promise<PushResult[]> {
  stopIfOff();
  const res = await git(
    [...lowSpeedArgs(), "push", "--porcelain", "--progress", ...pushOptions.map((o) => `--push-option=${o}`), ...leases.map((l) => `--force-with-lease=${l}`), destUrl, ...refspecs],
    auth,
    dir,
    // 큰 저장소는 10분 안에 못 올린다. 제한에 걸리면 매번 처음부터 다시 올리다 또 끊기므로 fetch처럼 제한을 두지 않는다
    0,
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
