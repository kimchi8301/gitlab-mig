import fs from "node:fs";
import path from "node:path";
import {
  AUTO_SCOPES,
  KINDS,
  MAX_INTERVAL_MINUTES,
  TOOLS,
  type DockerRegistry,
  type ProxyCopy,
  type GroupMapping,
  type Options,
  type PublicConfig,
  type Side,
  type Tool,
  type ToolEndpoint,
  type ToolPair,
} from "./types";

export const DATA_DIR = process.env.DX_DATA_DIR ?? path.join(/* turbopackIgnore: true */ process.cwd(), "data");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");

export type Config = {
  source: { url: string; token: string };
  target: { url: string; token: string };
  groupMappings: GroupMapping[];
  options: Options;
  jenkins: ToolPair[];
  nexus: ToolPair[];
};

const DEFAULTS: Config = {
  source: { url: "", token: "" },
  target: { url: "", token: "" },
  groupMappings: [],
  options: { syncEnabled: false, direction: "forward", intervalMinutes: 0, allowForcePush: false, preserveAuthor: true, archiveMrRefs: false, autoKinds: [...KINDS], autoScope: "mappings", autoTools: [] },
  jenkins: [],
  nexus: [],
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
    jenkins: raw.jenkins ?? [],
    nexus: raw.nexus ?? [],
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
  /** 없으면 기존 옵션을 유지한다 */
  options?: Options;
};

function cleanPath(p: string) {
  return p.trim().replace(/^\/+|\/+$/g, "");
}

function checkOptions(o: Options): Options {
  for (const key of ["syncEnabled", "allowForcePush", "preserveAuthor", "archiveMrRefs"] as const) {
    if (typeof o[key] !== "boolean") throw new Error(`${key}는 true 또는 false 여야 합니다.`);
  }
  if (o.direction !== "forward" && o.direction !== "reverse") {
    throw new Error("방향은 forward 또는 reverse 여야 합니다.");
  }
  if (!Number.isInteger(o.intervalMinutes) || o.intervalMinutes < 0 || o.intervalMinutes > MAX_INTERVAL_MINUTES) {
    throw new Error(`동기화 주기는 0~${MAX_INTERVAL_MINUTES} 사이의 정수(분)여야 합니다. 0은 수동입니다.`);
  }
  if (!Array.isArray(o.autoKinds) || o.autoKinds.some((k) => !KINDS.includes(k))) {
    throw new Error(`autoKinds는 ${KINDS.join(", ")} 중에서 고른 배열이어야 합니다.`);
  }
  if (!AUTO_SCOPES.includes(o.autoScope)) throw new Error(`autoScope는 ${AUTO_SCOPES.join(" 또는 ")} 여야 합니다.`);
  if (!Array.isArray(o.autoTools) || o.autoTools.some((t) => !TOOLS.includes(t))) {
    throw new Error(`autoTools는 ${TOOLS.join(", ")} 중에서 고른 배열이어야 합니다.`);
  }
  if (!o.autoKinds.length && !o.autoTools.length) {
    throw new Error("자동 동기화할 종류나 도구를 하나 이상 고르세요. 자동 실행을 멈추려면 주기를 0으로 두세요.");
  }
  return {
    syncEnabled: o.syncEnabled,
    direction: o.direction,
    intervalMinutes: o.intervalMinutes,
    allowForcePush: o.allowForcePush,
    preserveAuthor: o.preserveAuthor,
    archiveMrRefs: o.archiveMrRefs,
    autoKinds: KINDS.filter((k) => o.autoKinds.includes(k)),
    autoScope: o.autoScope,
    autoTools: TOOLS.filter((t) => o.autoTools.includes(t)),
  };
}

function write(next: Config) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // 쓰는 도중 멈춰도 설정 파일이 잘린 채 남지 않게 임시 파일에 쓴 뒤 바꿔 끼운다
  const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
}

/**
 * 연결·매핑을 저장한다. 토큰이 비어 있으면 기존 값을 유지하되,
 * URL을 바꿀 때는 토큰을 다시 받아야 한다(저장된 관리자 토큰이 다른 서버로 전송되는 것을 막는다).
 */
export function saveConfig(input: ConfigInput): Config {
  const prev = readFile();
  const side = (s: Side) => {
    // 환경변수로 준 값은 파일에 옮겨 적지 않는다
    if (process.env[ENV[s].url] !== undefined) return prev[s];
    const url = input[s].url.trim().replace(/\/+$/, "");
    const token = input[s].token?.trim();
    if (url && !/^https?:\/\//.test(url)) throw new Error(`${s} URL은 http:// 또는 https:// 로 시작해야 합니다.`);
    // 환경변수 토큰이 화면 입력보다 우선하므로, 토큰을 입력해도 환경변수 토큰이 새 URL로 전송된다
    if (url !== prev[s].url && process.env[ENV[s].token] !== undefined) {
      throw new Error(`${s} 토큰을 환경변수로 쓰는 동안에는 URL도 환경변수(${ENV[s].url})로 바꿔야 합니다.`);
    }
    if (url !== prev[s].url && !token && prev[s].token) throw new Error(`${s} URL을 바꾸려면 토큰을 다시 입력해야 합니다.`);
    return { url, token: token || prev[s].token };
  };
  const next: Config = {
    source: side("source"),
    target: side("target"),
    groupMappings: input.groupMappings
      .map((m) => ({ source: cleanPath(m.source), target: cleanPath(m.target) }))
      .filter((m) => m.source && m.target),
    options: input.options ? checkOptions(input.options) : prev.options,
    jenkins: prev.jenkins,
    nexus: prev.nexus,
  };
  write(next);
  return loadConfig();
}

/** 옵션 일부만 바꾼다. 저장된 값에 서버에서 합치므로 화면이 가진 낡은 값으로 다른 옵션을 되돌리지 않는다. */
export function patchOptions(patch: Partial<Options>): Config {
  const prev = readFile();
  write({ ...prev, options: checkOptions({ ...prev.options, ...patch }) });
  return loadConfig();
}

export type ToolPairInput = {
  name: string;
  source: { url: string; user: string; token?: string };
  target: { url: string; user: string; token?: string };
  repositories?: string[];
  dockerRegistries?: { repo: string; source: string; target: string }[];
  proxyCopies?: { from: string; to: string }[];
  /** Nexus 신규 사용자 초기 비밀번호. 비우면 기존 값을 유지한다(target URL을 바꾸면 지운다) */
  newUserPassword?: string;
};

/** 도구 URL 공통 검사: http(s), 계정·비밀번호 없음. 문구에 URL을 넣지 않는다(계정·비밀번호가 오류·이력에 남지 않게) */
function checkToolUrl(raw: unknown, label: string): string {
  const url = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(url)) throw new Error(`${label} URL은 http:// 또는 https:// 로 시작해야 합니다.`);
  const parsed = URL.parse(url);
  if (!parsed) throw new Error(`${label} URL 형식이 올바르지 않습니다.`);
  if (parsed.username || parsed.password) throw new Error(`${label} URL에 계정·비밀번호를 넣을 수 없습니다. 계정·토큰 칸에 따로 입력하세요.`);
  return url;
}

/**
 * 도구 연결 쌍 목록을 통째로 바꾼다. 같은 이름의 기존 쌍이 있으면 비운 토큰은 그 값을 유지하되,
 * URL·계정을 바꿀 때는 토큰을 다시 받아야 한다(GitLab 연결과 같은 규칙).
 */
export function saveToolPairs(tool: Tool, input: ToolPairInput[]): Config {
  if (!TOOLS.includes(tool)) throw new Error(`알 수 없는 도구: ${tool}`);
  if (!Array.isArray(input)) throw new Error("연결 목록은 배열이어야 합니다.");
  const prev = readFile();
  const names = new Set<string>();
  const pairs = input.map((p, i): ToolPair => {
    const name = String(p?.name ?? "").trim();
    if (!name) throw new Error(`${i + 1}번째 연결의 이름을 입력하세요.`);
    if (name.includes("|")) throw new Error(`연결 이름에 | 를 쓸 수 없습니다: ${name}`);
    if (names.has(name)) throw new Error(`연결 이름이 겹칩니다: ${name}`);
    names.add(name);
    const old = prev[tool].find((o) => o.name === name);
    const dockerRegistries = tool === "nexus" ? checkDockerRegistries(name, p.dockerRegistries) : [];
    const side = (s: Side): ToolEndpoint => {
      // URL에 계정·비밀번호를 넣으면 오류 문구·이력·응답에 그대로 남는다. 문구에도 URL을 넣지 않는다
      const url = checkToolUrl(p[s]?.url, `${name} ${s}`);
      const user = String(p[s]?.user ?? "").trim();
      const token = String(p[s]?.token ?? "").trim();
      if (!user) throw new Error(`${name} ${s} 계정을 입력하세요.`);
      const prevSide = old?.[s];
      if (token) return { url, user, token };
      if (!prevSide?.token) throw new Error(`${name} ${s} 토큰(비밀번호)을 입력하세요.`);
      if (prevSide.url !== url || prevSide.user !== user) {
        throw new Error(`${name} ${s} URL·계정을 바꾸려면 토큰(비밀번호)을 다시 입력해야 합니다.`);
      }
      // 레지스트리 주소도 저장된 계정을 보내는 곳이라, 새 주소가 생기면 토큰을 다시 받는다
      const known = new Set((old?.dockerRegistries ?? []).map((r) => r[s]));
      if (dockerRegistries.some((r) => !known.has(r[s]))) {
        throw new Error(`${name} ${s} docker 레지스트리 주소를 바꾸거나 추가하려면 토큰(비밀번호)을 다시 입력해야 합니다.`);
      }
      return { url, user, token: prevSide.token };
    };
    const repositories = tool === "nexus" ? [...new Set((p.repositories ?? []).map((r) => String(r).trim()).filter(Boolean))] : [];
    const pair: ToolPair = { name, source: side("source"), target: side("target"), repositories };
    if (dockerRegistries.length) pair.dockerRegistries = dockerRegistries;
    const proxyCopies = tool === "nexus" ? checkProxyCopies(name, p.proxyCopies) : [];
    if (proxyCopies.length) pair.proxyCopies = proxyCopies;
    if (tool === "nexus") {
      // 저장된 초기 비밀번호가 다른 대상 서버로 가지 않게, target URL이 바뀌면 다시 입력받는다
      const pw = typeof p.newUserPassword === "string" && p.newUserPassword ? p.newUserPassword : old?.target.url === pair.target.url ? old?.newUserPassword : undefined;
      if (pw) pair.newUserPassword = pw;
    }
    return pair;
  });
  write({ ...prev, [tool]: pairs });
  return loadConfig();
}

/** docker 저장소별 레지스트리 주소 검사. 저장소 이름은 겹치지 않아야 하고 source·target 주소가 모두 있어야 한다 */
function checkDockerRegistries(name: string, input: ToolPairInput["dockerRegistries"]): DockerRegistry[] {
  if (input !== undefined && !Array.isArray(input)) throw new Error(`${name} docker 레지스트리 목록은 배열이어야 합니다.`);
  const repos = new Set<string>();
  return (input ?? [])
    .filter((r) => String(r?.repo ?? "").trim() || String(r?.source ?? "").trim() || String(r?.target ?? "").trim())
    .map((r) => {
      const repo = String(r.repo ?? "").trim();
      if (!repo) throw new Error(`${name} docker 레지스트리의 저장소 이름을 입력하세요.`);
      if (repos.has(repo)) throw new Error(`${name} docker 저장소 이름이 겹칩니다: ${repo}`);
      repos.add(repo);
      return { repo, source: checkToolUrl(r.source, `${name} ${repo} source 레지스트리`), target: checkToolUrl(r.target, `${name} ${repo} target 레지스트리`) };
    });
}

/** proxy 캐시 복사 짝 검사. 양쪽 이름이 있어야 하고, 같은 원본 proxy는 한 번만 쓴다(항목 키가 원본 저장소 이름이라) */
function checkProxyCopies(name: string, input: ToolPairInput["proxyCopies"]): ProxyCopy[] {
  if (input !== undefined && !Array.isArray(input)) throw new Error(`${name} proxy 캐시 복사 목록은 배열이어야 합니다.`);
  const seen = new Set<string>();
  return (input ?? []).map((c) => {
    const from = String(c?.from ?? "").trim();
    const to = String(c?.to ?? "").trim();
    if (!from || !to) throw new Error(`${name} proxy 캐시 복사는 "원본proxy=대상hosted" 형식으로 입력하세요.`);
    if (/[/:]/.test(from + to)) throw new Error(`${name} 저장소 이름에 / 나 : 를 쓸 수 없습니다: ${from}=${to}`);
    if (seen.has(from)) throw new Error(`${name} proxy 캐시 복사의 원본 저장소가 겹칩니다: ${from}`);
    seen.add(from);
    return { from, to };
  });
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
    jenkins: cfg.jenkins.map(publicPair),
    nexus: cfg.nexus.map(publicPair),
  };
}

// 도구 토큰은 사람이 정한 비밀번호일 수 있어 끝자리도 내려주지 않는다
const publicEndpoint = (e: ToolEndpoint) => ({ url: e.url, user: e.user, tokenSet: !!e.token, tokenHint: "" });

const publicPair = (p: ToolPair) => ({
  name: p.name,
  source: publicEndpoint(p.source),
  target: publicEndpoint(p.target),
  repositories: p.repositories,
  dockerRegistries: p.dockerRegistries ?? [],
  proxyCopies: p.proxyCopies ?? [],
  newUserPasswordSet: !!p.newUserPassword,
});
