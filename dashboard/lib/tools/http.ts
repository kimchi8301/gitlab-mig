import { dlog } from "../debug-log";
import { hostGate } from "../host-limit";
import { runStopSignal } from "../lanes";
import type { Side, ToolEndpoint } from "../types";

/** Jenkins·Nexus 요청 실패. route에서 502로 바꾼다 */
export class ToolError extends Error {
  constructor(
    public side: Side,
    public status: number,
    message: string,
  ) {
    super(message);
  }
  /** Jenkins CSRF 보호로 거부됨(403 "No valid crumb"). crumb을 받아 한 번 다시 보낸다 */
  crumbMissing = false;
  /** 401의 WWW-Authenticate 값(docker 레지스트리 Bearer 토큰 받기용). 오류 문구에는 넣지 않는다 */
  challenge?: string;
  /** 3xx의 Location 값. 리다이렉트는 따라가지 않고 호출자가 판단한다(docker blob) */
  location?: string;
}

export type ReqOpts = {
  body?: BodyInit;
  headers?: Record<string, string>;
  /** 404를 오류 대신 null로 돌려준다 */
  allow404?: boolean;
  /** 전체 시간 제한. 0이면 없음(큰 파일 전송은 signal로 무응답 시간만 끊는다) */
  timeoutMs?: number;
  /** 호출자가 끊는 신호(예: 일정 시간 전송이 없으면 abort). 사유는 abort(reason)의 Error 문구로 보인다 */
  signal?: AbortSignal;
};

/** 동기화 스위치로 끊긴 요청. 다시 보내지 않는다 */
export const STOP_STATUS = 499;

/**
 * 인증 오류(401)가 나면 남은 항목은 요청하지 않고 같은 사유로 실패시킨다
 * (권한이 없는 대상에 수백 건을 하나씩 보내 실패시키며 오래 걸리지 않게).
 * 권한 오류(403)는 항목이 속한 범위(scopeOf: Nexus 저장소, Jenkins 최상위 폴더)의 남은 항목만 막는다(한 저장소·폴더 권한이 실행 전체를 막지 않게)
 */
export function stopOnAuthError<E>(fn: (e: E) => Promise<string>, scopeOf: (e: E) => string): (e: E) => Promise<string> {
  let denied: string | undefined;
  const deniedScopes = new Map<string, string>();
  return async (e) => {
    if (denied) throw new Error(`앞 항목의 인증 오류로 시도하지 않음: ${denied}`);
    const scope = scopeOf(e);
    const scopeDenied = deniedScopes.get(scope);
    if (scopeDenied) throw new Error(`같은 범위(${scope}) 앞 항목의 권한 오류로 시도하지 않음: ${scopeDenied}`);
    try {
      return await fn(e);
    } catch (err) {
      if (err instanceof ToolError && err.status === 401) denied = err.message;
      if (err instanceof ToolError && err.status === 403) deniedScopes.set(scope, err.message);
      throw err;
    }
  };
}

/** Basic 인증(계정 + API 토큰/비밀번호)으로 부르는 얇은 HTTP 클라이언트. 인증값은 로그·오류에 남기지 않는다 */
export class ToolHttp {
  readonly url: string;
  private auth: string;
  /** Jenkins CSRF crumb 헤더(쿠키 세션 포함). 비밀번호 인증에서 403 "No valid crumb"을 받으면 한 번 받아 둔다 */
  private crumb?: Promise<Record<string, string>>;

  constructor(
    public side: Side,
    ep: ToolEndpoint,
  ) {
    this.url = ep.url;
    this.auth = `Basic ${Buffer.from(`${ep.user}:${ep.token}`).toString("base64")}`;
  }

  /**
   * path는 항상 설정한 기본 URL에 붙인다(원격에서 받은 주소로 인증값을 보내지 않게).
   * 서버(호스트)마다 동시 요청 수와 요청 간격을 제한하고(lib/host-limit.ts), 읽기(GET)는 일시 오류에 두 번까지 다시 보낸다.
   */
  async request(method: string, path: string, opts: ReqOpts = {}): Promise<Response | null> {
    if (!path.startsWith("/")) throw new Error(`잘못된 요청 경로: ${path}`);
    // 읽기(GET·HEAD)만 다시 보낸다. 쓰기 직전 HEAD 확인이 일시 오류 한 번에 실패하지 않게
    const retries = method === "GET" || method === "HEAD" ? 2 : 0;
    let crumbRetried = false;
    for (let attempt = 0; ; attempt++) {
      try {
        const crumb = this.crumb && method !== "GET" && method !== "HEAD" ? await this.crumb : undefined;
        const o = crumb ? { ...opts, headers: { ...opts.headers, ...crumb } } : opts;
        return await hostGate(this.url, () => this.once(method, path, o));
      } catch (e) {
        // CSRF crumb이 없어 거부되면 crumb(과 그 세션 쿠키)을 받아 한 번 다시 보낸다. 스트림 본문은 다시 보낼 수 없어 제외한다
        if (e instanceof ToolError && e.crumbMissing && !crumbRetried && !(opts.body instanceof ReadableStream)) {
          crumbRetried = true;
          this.crumb = this.fetchCrumb();
          this.crumb.catch(() => (this.crumb = undefined));
          attempt--;
          continue;
        }
        // 연결 실패·5xx·429만 다시 보낸다. 15분짜리 목록 조회가 페이지 하나의 일시 오류로 통째로 버려지지 않게
        const transient = e instanceof ToolError && (e.status === 0 || e.status === 429 || e.status >= 500);
        if (!transient || attempt >= retries) throw e;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
  }

  /** /crumbIssuer/api/json에서 crumb을 받는다. crumb은 세션에 묶이므로 받은 쿠키도 함께 보낸다 */
  private async fetchCrumb(): Promise<Record<string, string>> {
    const res = (await hostGate(this.url, () => this.once("GET", "/crumbIssuer/api/json", { headers: { Accept: "application/json" } })))!;
    const { crumb, crumbRequestField } = (await res.json()) as { crumb?: string; crumbRequestField?: string };
    if (!crumb || !crumbRequestField) throw new ToolError(this.side, 403, `${this.side} CSRF crumb을 받지 못함`);
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    return cookie ? { [crumbRequestField]: crumb, Cookie: cookie } : { [crumbRequestField]: crumb };
  }

  private async once(method: string, path: string, opts: ReqOpts): Promise<Response | null> {
    const url = `${this.url}${path}`;
    // 실행 중이면 동기화 스위치를 끌 때 요청도 끊는다(큰 파일 전송이 끝날 때까지 기다리지 않게)
    const stop = runStopSignal();
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const signals = [stop, opts.signal, timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined].filter((s): s is AbortSignal => !!s);
    const init: RequestInit & { duplex?: "half" } = {
      method,
      headers: { Authorization: this.auth, ...opts.headers },
      body: opts.body,
      signal: AbortSignal.any(signals),
      cache: "no-store",
      redirect: "manual",
    };
    // 스트림 본문(파일 복사)은 duplex를 지정해야 보낼 수 있다
    if (opts.body instanceof ReadableStream) init.duplex = "half";
    let res: Response;
    const started = Date.now();
    const where = { side: this.side, method, path: path.split("?")[0] };
    try {
      res = await fetch(url, init);
    } catch (e) {
      const cause = (e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message;
      dlog("tool.fail", { ...where, ms: Date.now() - started, cause });
      if (stop?.aborted) throw new ToolError(this.side, STOP_STATUS, "동기화 스위치를 꺼 중지함");
      const reason = opts.signal?.aborted ? opts.signal.reason : undefined;
      if (reason instanceof Error) throw new ToolError(this.side, 408, `${this.side} ${method} ${where.path}: ${reason.message}`);
      throw new ToolError(this.side, 0, `${this.side} 연결 실패 (${this.url}): ${cause}`);
    }
    const ms = Date.now() - started;
    if ((!res.ok && !(res.status === 404 && opts.allow404)) || ms > 5000) dlog(res.ok ? "tool.slow" : "tool.http", { ...where, status: res.status, ms });
    if (res.status === 404 && opts.allow404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      // 응답 본문이 요청 헤더를 되돌려 주는 경우에도 인증값이 오류·이력에 남지 않게 가린다
      const raw = await res.text().catch(() => "");
      const text = raw
        .replace(/<[^>]+>/g, " ")
        .replace(/(Basic|Bearer)\s+[A-Za-z0-9+/=._-]+/gi, "$1 ***")
        .replace(/\s+/g, " ")
        .trim();
      const where = path.split("?")[0];
      const err = new ToolError(this.side, res.status, `${this.side} ${method} ${where} → ${res.status} ${text.slice(0, 200)}`);
      err.crumbMissing = res.status === 403 && /crumb/i.test(raw);
      if (res.status === 401) err.challenge = res.headers.get("www-authenticate") ?? undefined;
      if (res.status >= 300 && res.status < 400) err.location = res.headers.get("location") ?? undefined;
      throw err;
    }
    return res;
  }

  async text(path: string, allow404 = false): Promise<string | null> {
    const res = await this.request("GET", path, { allow404 });
    return res ? res.text() : null;
  }

  async json<T>(path: string): Promise<T> {
    const res = await this.request("GET", path, { headers: { Accept: "application/json" } });
    return (await res!.json()) as T;
  }
}
