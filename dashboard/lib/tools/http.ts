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

  /** path는 항상 설정한 기본 URL에 붙인다(원격에서 받은 주소로 인증값을 보내지 않게) */
  async request(method: string, path: string, opts: ReqOpts = {}): Promise<Response | null> {
    if (!path.startsWith("/")) throw new Error(`잘못된 요청 경로: ${path}`);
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
    try {
      res = await fetch(url, init);
    } catch (e) {
      const cause = (e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message;
      throw new ToolError(this.side, 0, `${this.side} 연결 실패 (${this.url}): ${cause}`);
    }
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
