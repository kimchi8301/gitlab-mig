import { createHash } from "node:crypto";
import { askpassPath } from "./askpass";
import { gitConfigEnv } from "./git";
import { hostGate } from "./host-limit";
import { dlog, tail } from "./debug-log";
import { progressScope } from "./progress";
import { throttle } from "./rate-limit";
import type { Side } from "./types";

export class GitLabError extends Error {
  constructor(
    public side: Side,
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

type Query = Record<string, string | number | boolean | undefined>;
type ReqOpts = { query?: Query; body?: unknown; sudo?: string };

export const enc = encodeURIComponent;

const MAX_429_RETRIES = 2;
const MAX_RETRY_AFTER_S = 90;

function describe(body: unknown): string {
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    const m = b.message ?? b.error_description ?? b.error;
    if (typeof m === "string") return m;
    if (m) return JSON.stringify(m);
  }
  return typeof body === "string" ? body.slice(0, 300) : JSON.stringify(body ?? "");
}

export class GitLab {
  /**
   * 프로세스 메모리 캐시(불변 데이터)의 서버 구분 값. 토큰이 바뀌면 보이는 범위(내부 노트 등)가 달라질 수 있어 토큰 지문을 넣는다.
   * 방향에 따라 같은 서버가 origin·dest 어느 쪽이든 될 수 있어 side는 넣지 않는다
   */
  readonly cacheId: string;

  constructor(
    public side: Side,
    public url: string,
    private token: string,
  ) {
    this.cacheId = `${url}#${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;
  }

  private async raw(method: string, path: string, opts: ReqOpts = {},
    retriesLeft = MAX_429_RETRIES,
  ): Promise<{ body: unknown; headers: Headers }> {
    const u = new URL(`${this.url}/api/v4${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) u.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { "PRIVATE-TOKEN": this.token };
    if (opts.sudo) headers["Sudo"] = opts.sudo;
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    await throttle(this.side, method, path);
    const started = Date.now();
    const where = { side: this.side, method, path: u.pathname };
    let res: Response;
    try {
      // 서버(호스트)별 동시 요청 상한·간격(lib/host-limit.ts). 여러 매핑·탭의 비교가 겹쳐도 운영 GitLab에 몰리지 않게 한다
      res = await hostGate(this.url, () =>
        fetch(u, {
          method,
          headers,
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
          signal: AbortSignal.timeout(60_000),
          cache: "no-store",
          // 리다이렉트를 따라가면 PRIVATE-TOKEN이 다른 출처로 전송될 수 있어 따라가지 않는다
          redirect: "manual",
        }),
        "gitlab",
      );
    } catch (e) {
      const cause = (e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message;
      dlog("gitlab.fail", { ...where, ms: Date.now() - started, cause });
      throw new GitLabError(this.side, 0, `${this.side} 연결 실패 (${this.url}): ${cause}`);
    }
    const ms = Date.now() - started;
    if (!res.ok || ms > 5000) dlog(res.ok ? "gitlab.slow" : "gitlab.http", { ...where, status: res.status, ms, retryAfter: res.headers.get("retry-after") ?? undefined });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      const location = res.headers.get("location") ?? "?";
      throw new GitLabError(this.side, res.status, `${this.side} ${method} ${path} → ${res.status} 리다이렉트(${location})는 따라가지 않습니다. 연결 설정의 URL을 최종 주소(https 등)로 고치세요.`);
    }
    if (res.status === 429 && retriesLeft > 0) {
      // 인스턴스에서 제한을 낮춰 둔 경우. 서버가 알려준 시간(없으면 한 창)만큼 기다렸다 다시 보낸다.
      await res.body?.cancel();
      const seconds = Number(res.headers.get("retry-after")) || 60;
      await new Promise((resolve) => setTimeout(resolve, Math.min(seconds, MAX_RETRY_AFTER_S) * 1000));
      return this.raw(method, path, opts, retriesLeft - 1);
    }
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* JSON 아님: 텍스트 그대로 */
    }
    if (!res.ok) {
      dlog("gitlab.body", { ...where, status: res.status, body: tail(typeof text === "string" ? text : "", 500) });
      throw new GitLabError(this.side, res.status, `${this.side} ${method} ${path} → ${res.status} ${describe(body)}`);
    }
    return { body, headers: res.headers };
  }

  async get<T>(path: string, query?: Query): Promise<T> {
    return (await this.raw("GET", path, { query })).body as T;
  }

  async getOrNull<T>(path: string, query?: Query): Promise<T | null> {
    try {
      return await this.get<T>(path, query);
    } catch (e) {
      if (e instanceof GitLabError && e.status === 404) return null;
      throw e;
    }
  }

  async getAll<T>(path: string, query: Query = {}): Promise<T[]> {
    const out: T[] = [];
    let page = "1";
    while (page) {
      const { body, headers } = await this.raw("GET", path, { query: { per_page: 100, ...query, page } });
      out.push(...(body as T[]));
      page = headers.get("x-next-page") ?? "";
    }
    return out;
  }

  async post<T>(path: string, body?: unknown, sudo?: string): Promise<T> {
    return (await this.raw("POST", path, { body: body ?? {}, sudo })).body as T;
  }

  async put<T>(path: string, body?: unknown, query?: Query): Promise<T> {
    return (await this.raw("PUT", path, { body: body ?? {}, query })).body as T;
  }

  async del(path: string): Promise<void> {
    await this.raw("DELETE", path);
  }

  gitUrl(pathWithNamespace: string) {
    return `${this.url}/${pathWithNamespace}.git`;
  }

  /** 토큰을 URL·인자에 넣지 않고 git에 넘기기 위한 환경변수 */
  gitAuthEnv(): Record<string, string> {
    const basic = Buffer.from(`oauth2:${this.token}`).toString("base64");
    return {
      ...gitConfigEnv([
        ["http.extraHeader", `Authorization: Basic ${basic}`],
        ["credential.helper", ""],
      ]),
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
      // 리다이렉트로 헤더가 빠져 git이 사용자·비밀번호를 물을 때 답한다(lib/askpass.ts)
      GIT_ASKPASS: askpassPath(),
      // askpass는 프롬프트의 호스트가 이 값과 같을 때만 답한다
      DX_GIT_HOST: new URL(this.url).hostname,
      DX_GIT_USERNAME: "oauth2",
      DX_GIT_PASSWORD: this.token,
    };
  }
}

/** 크기 상한이 있는 캐시에 넣는다. 넘치면 가장 먼저 넣은 것부터 버린다 */
export function remember<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as K);
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  // 비교 중이면 항목 하나가 끝날 때마다 진행률을 올린다
  const tracked = progressScope(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await (tracked ? tracked(() => fn(items[i])) : fn(items[i]));
      }
    }),
  );
  return out;
}
