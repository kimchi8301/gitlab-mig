import fs from "node:fs";
import path from "node:path";
import { MAX_INTERVAL_MINUTES, type GroupMapping, type Options, type PublicConfig, type Side } from "./types";

export const DATA_DIR = process.env.DX_DATA_DIR ?? path.join(/* turbopackIgnore: true */ process.cwd(), "data");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");

export type Config = {
  source: { url: string; token: string };
  target: { url: string; token: string };
  groupMappings: GroupMapping[];
  options: Options;
};

const DEFAULTS: Config = {
  source: { url: "", token: "" },
  target: { url: "", token: "" },
  groupMappings: [],
  options: { syncEnabled: false, direction: "forward", intervalMinutes: 0, allowForcePush: false, preserveAuthor: true },
};

const ENV: Record<Side, { url: string; token: string }> = {
  source: { url: "DX_SOURCE_URL", token: "DX_SOURCE_TOKEN" },
  target: { url: "DX_TARGET_URL", token: "DX_TARGET_TOKEN" },
};

function readFile(): Config {
  if (!fs.existsSync(CONFIG_FILE)) return structuredClone(DEFAULTS);
  const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) as Partial<Config>;
  return {
    source: { ...DEFAULTS.source, ...raw.source },
    target: { ...DEFAULTS.target, ...raw.target },
    groupMappings: raw.groupMappings ?? [],
    options: { ...DEFAULTS.options, ...raw.options },
  };
}

/** 파일 값에 환경변수를 덮어쓴 실제 사용 설정 */
export function loadConfig(): Config {
  const cfg = readFile();
  for (const side of ["source", "target"] as const) {
    cfg[side].url = (process.env[ENV[side].url] ?? cfg[side].url).replace(/\/+$/, "");
    cfg[side].token = process.env[ENV[side].token] ?? cfg[side].token;
  }
  return cfg;
}

export type ConfigInput = {
  source: { url: string; token?: string };
  target: { url: string; token?: string };
  groupMappings: GroupMapping[];
  options: Options;
};

function cleanPath(p: string) {
  return p.trim().replace(/^\/+|\/+$/g, "");
}

/** 토큰이 비어 있으면 기존 값을 유지한다 */
export function saveConfig(input: ConfigInput): Config {
  const prev = readFile();
  const next: Config = {
    source: {
      url: input.source.url.trim().replace(/\/+$/, ""),
      token: input.source.token?.trim() || prev.source.token,
    },
    target: {
      url: input.target.url.trim().replace(/\/+$/, ""),
      token: input.target.token?.trim() || prev.target.token,
    },
    groupMappings: input.groupMappings
      .map((m) => ({ source: cleanPath(m.source), target: cleanPath(m.target) }))
      .filter((m) => m.source && m.target),
    options: {
      syncEnabled: !!input.options.syncEnabled,
      direction: input.options.direction,
      intervalMinutes: input.options.intervalMinutes,
      allowForcePush: !!input.options.allowForcePush,
      preserveAuthor: !!input.options.preserveAuthor,
    },
  };
  if (next.options.direction !== "forward" && next.options.direction !== "reverse") {
    throw new Error("방향은 forward 또는 reverse 여야 합니다.");
  }
  const interval = next.options.intervalMinutes;
  if (!Number.isInteger(interval) || interval < 0 || interval > MAX_INTERVAL_MINUTES) {
    throw new Error(`동기화 주기는 0~${MAX_INTERVAL_MINUTES} 사이의 정수(분)여야 합니다. 0은 수동입니다.`);
  }
  for (const side of ["source", "target"] as const) {
    if (next[side].url && !/^https?:\/\//.test(next[side].url)) {
      throw new Error(`${side} URL은 http:// 또는 https:// 로 시작해야 합니다.`);
    }
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  return loadConfig();
}

export function publicConfig(cfg: Config): PublicConfig {
  const side = (s: Side) => ({
    url: cfg[s].url,
    tokenSet: !!cfg[s].token,
    tokenHint: cfg[s].token ? `…${cfg[s].token.slice(-4)}` : "",
    fromEnv: !!process.env[ENV[s].token],
  });
  return {
    source: side("source"),
    target: side("target"),
    groupMappings: cfg.groupMappings,
    options: cfg.options,
  };
}
