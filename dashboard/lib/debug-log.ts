import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DATA_DIR } from "./config";

/**
 * 원격 디버깅용 상세 로그: data/logs/debug.log (JSON 한 줄에 사건 하나).
 * 남기는 것: API 요청(상태 조회 제외), 동기화 실행·단계, git 명령 시작·끝·진행, GitLab·도구 API 오류와 느린 요청.
 * 토큰은 남기지 않는다(인증은 헤더·환경변수로만 다루고, 혹시 문자열에 섞여도 아래에서 가린다).
 * 20MB를 넘으면 debug.1.log로 넘기고 새로 쓴다(최대 약 40MB).
 */
const DIR = path.join(DATA_DIR, "logs");
const FILE = path.join(DIR, "debug.log");
const MAX_BYTES = 20 * 1024 * 1024;

const SECRET = [/glpat-[\w-]+/g, /(authorization|private-token)\s*[:=]\s*\S+(\s+\S+)?/gi, /(oauth2|token)[:=][^@\s/]+@/gi];

export function redact(s: string): string {
  return SECRET.reduce((acc, re) => acc.replace(re, (m) => `${m.slice(0, 6)}***`), s);
}

let written = 0;

export function dlog(event: string, fields: Record<string, unknown> = {}) {
  try {
    const line = redact(JSON.stringify({ t: new Date().toISOString(), event, ...fields })) + "\n";
    fs.mkdirSync(DIR, { recursive: true });
    // 크기는 가끔만 확인한다(쓸 때마다 stat 하지 않게)
    if ((written += line.length) > 256 * 1024) {
      written = 0;
      if (fs.existsSync(FILE) && fs.statSync(FILE).size > MAX_BYTES) fs.renameSync(FILE, path.join(DIR, "debug.1.log"));
    }
    fs.appendFileSync(FILE, line);
  } catch {
    // 로그를 못 써도 동기화는 계속한다
  }
}

/** 긴 출력은 끝부분만 남긴다 */
export const tail = (s: string, n = 2000) => (s.length > n ? `…${s.slice(-n)}` : s);

const version = (cmd: string, args: string[]) =>
  new Promise<string>((resolve) => execFile(cmd, args, { timeout: 10_000, windowsHide: true }, (err, out) => resolve(err ? `없음(${err.message})` : out.trim())));

/** 서버 시작 시 실행 환경을 남긴다 */
export async function serverStartLog() {
  const [git, lfs] = await Promise.all([version("git", ["--version"]), version("git", ["lfs", "version"])]);
  let opts: unknown;
  try {
    // 옵션만 남긴다(연결 주소·토큰은 남기지 않음)
    opts = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "config.json"), "utf8")).options;
  } catch {
    opts = "config 없음";
  }
  dlog("server.start", {
    node: process.version,
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpus: os.cpus().length,
    memTotalMB: Math.round(os.totalmem() / 2 ** 20),
    memFreeMB: Math.round(os.freemem() / 2 ** 20),
    git,
    lfs,
    dataDir: DATA_DIR,
    options: opts,
  });
}
