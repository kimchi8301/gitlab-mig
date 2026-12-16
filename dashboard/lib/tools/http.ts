import { dlog } from "../debug-log";
import { hostGate } from "../host-limit";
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
}

type ReqOpts = {
  body?: BodyInit;
  headers?: Record<string, string>;
  /** 404를 오류 대신 null로 돌려준다 */
  allow404?: boolean;
  timeoutMs?: number;
};

/** Basic 인증(계정 + API 토큰/비밀번호)으로 부르는 얇은 HTTP 클라이언트. 인증값은 로그·오류에 남기지 않는다 */
export class ToolHttp {
  readonly url: string;
  private auth: string;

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
    const retries = method === "GET" ? 2 : 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await hostGate(this.url, () => this.once(method, path, opts));
      } catch (e) {
        // 연결 실패·5xx·429만 다시 보낸다. 15분짜리 목록 조회가 페이지 하나의 일시 오류로 통째로 버려지지 않게
        const transient = e instanceof ToolError && (e.status === 0 || e.status === 429 || e.status >= 500);
        if (!transient || attempt >= retries) throw e;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
  }

  private async once(method: string, path: string, opts: ReqOpts): Promise<Response | null> {
    const url = `${this.url}${path}`;
    const init: RequestInit & { duplex?: "half" } = {
      method,
      headers: { Authorization: this.auth, ...opts.headers },
      body: opts.body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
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
      const text = (await res.text().catch(() => ""))
        .replace(/<[^>]+>/g, " ")
        .replace(/(Basic|Bearer)\s+[A-Za-z0-9+/=._-]+/gi, "$1 ***")
        .replace(/\s+/g, " ")
        .trim();
      const where = path.split("?")[0];
      throw new ToolError(this.side, res.status, `${this.side} ${method} ${where} → ${res.status} ${text.slice(0, 200)}`);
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
