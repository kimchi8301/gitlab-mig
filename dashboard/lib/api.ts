import { NextResponse, type NextRequest } from "next/server";
import { ALL } from "./all-groups";
import { loadConfig } from "./config";
import { makeCtx, readyConfig, UserError } from "./context";
import { dlog } from "./debug-log";
import { GitLabError } from "./gitlab";
import { isTool, makeToolCtx } from "./tools";
import { ToolError } from "./tools/http";
import { KINDS, type Direction, type Kind } from "./types";

const ALLOWED_HOSTS = new Set(
  ["127.0.0.1", "localhost", "[::1]", ...(process.env.DX_ALLOWED_HOSTS ?? "").split(",")].map((h) => h.trim().toLowerCase()).filter(Boolean),
);

/**
 * 인증이 없는 로컬 도구이므로, 다른 웹페이지가 브라우저를 거쳐 이 API를 부르는 것을 막는다.
 * - Host: 허용한 이름으로 들어온 요청만 받는다 (다른 도메인을 127.0.0.1로 돌려 붙이는 DNS rebinding 차단)
 * - Origin / Sec-Fetch-Site: 다른 출처에서 보낸 요청을 거부한다
 * - Content-Type: 본문은 JSON만 받는다 (사전 확인 없이 보낼 수 있는 text/plain·폼 요청 차단)
 */
function rejection(req: NextRequest): string | null {
  const host = (req.headers.get("host") ?? "").toLowerCase();
  const hostname = host.replace(/:\d+$/, "");
  if (!ALLOWED_HOSTS.has(hostname)) return `허용하지 않은 Host: ${host}`;
  const origin = req.headers.get("origin");
  if (origin) {
    // 샌드박스 iframe·file: 페이지는 Origin을 "null"로 보낸다. URL로 읽을 수 없는 값도 다른 출처로 보고 거부한다
    let originHost = "";
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      // 읽을 수 없으면 빈 값으로 두어 아래에서 거부한다
    }
    if (originHost !== host) return "다른 출처에서 온 요청입니다.";
  }
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return "다른 사이트에서 온 요청입니다.";
  const type = req.headers.get("content-type");
  if (req.method !== "GET" && type && !type.toLowerCase().startsWith("application/json")) {
    return "Content-Type은 application/json 이어야 합니다.";
  }
  return null;
}

/** route handler 공통 처리: 요청 출처 검사와 오류 변환 */
export function handle(fn: (req: NextRequest) => Promise<unknown>) {
  return async (req: NextRequest) => {
    const denied = rejection(req);
    const where = `${req.method} ${req.nextUrl.pathname}${req.nextUrl.search}`;
    // 화면이 1~3초마다 부르는 상태 조회는 남기지 않는다
    const quiet = req.nextUrl.pathname === "/api/status";
    if (denied) {
      dlog("api", { where, status: 403, error: denied });
      return NextResponse.json({ error: denied }, { status: 403 });
    }
    const started = Date.now();
    try {
      const out = NextResponse.json(await fn(req));
      if (!quiet) dlog("api", { where, status: 200, ms: Date.now() - started });
      return out;
    } catch (e) {
      const status = e instanceof UserError ? 400 : e instanceof GitLabError || e instanceof ToolError ? 502 : 500;
      dlog("api", { where, status, ms: Date.now() - started, error: (e as Error).message, stack: status === 500 ? (e as Error).stack : undefined });
      return NextResponse.json({ error: (e as Error).message }, { status });
    }
  };
}

/**
 * mapping이 "all"이면 ctx 대신 설정을 돌려준다(전체 그룹 모드, kinds/all.ts).
 * kind가 jenkins·nexus면 mapping은 도구 연결 쌍 번호이고 tool에 ToolCtx를 담는다(GitLab 연결은 없어도 된다).
 * GitLab 매핑 번호와 함께 source·target 경로를 주면 번호가 가리키는 매핑이 같은지 확인한다
 * (다른 탭에서 매핑 순서를 바꾸거나 지운 직후 엉뚱한 그룹에 쓰지 않게. 도구의 pair와 같은 방식, 안 주면 확인하지 않음)
 */
export function parseTarget(input: { kind?: unknown; mapping?: unknown; direction?: unknown; pair?: unknown; source?: unknown; target?: unknown }) {
  const direction = input.direction as Direction;
  if (direction !== "forward" && direction !== "reverse") throw new UserError("direction은 forward 또는 reverse");
  if (isTool(input.kind)) {
    const pair = Number(input.mapping ?? 0);
    if (!Number.isInteger(pair) || pair < 0) throw new UserError("mapping은 0 이상의 정수(연결 번호)");
    return { kind: input.kind, direction, tool: makeToolCtx(loadConfig(), input.kind, pair, direction, typeof input.pair === "string" ? input.pair : undefined), all: undefined, ctx: undefined } as const;
  }
  const kind = input.kind as Kind;
  if (!KINDS.includes(kind)) throw new UserError(`알 수 없는 종류: ${String(input.kind)}`);
  if (input.mapping === ALL) return { kind, direction, tool: undefined, all: readyConfig(), ctx: undefined } as const;
  const mapping = Number(input.mapping ?? 0);
  if (!Number.isInteger(mapping) || mapping < 0) throw new UserError(`mapping은 0 이상의 정수 또는 "${ALL}"`);
  const ctx = makeCtx(mapping, direction);
  const differs = (want: unknown, have: string) => want !== undefined && want !== have;
  if (differs(input.source, ctx.mapping.source) || differs(input.target, ctx.mapping.target)) {
    throw new UserError(`그룹 매핑 목록이 바뀌었습니다(${mapping}번은 '${ctx.mapping.source} → ${ctx.mapping.target}'). 화면을 새로 고친 뒤 다시 실행하세요.`);
  }
  return { kind, direction, tool: undefined, all: undefined, ctx } as const;
}
