import type { Side } from "./types";

/**
 * GitLab 엔드포인트별 요청 제한에 걸리지 않도록 보내는 속도를 맞춘다.
 * 값은 공식 문서의 기본값(인증 요청은 사용자별, 1분 기준)이다.
 *   https://docs.gitlab.com/rate_limits/api/users/      GET /users/:id/keys 120, gpg_keys 120
 *   https://docs.gitlab.com/rate_limits/api/groups/     GET /groups 200, GET /groups/:id 400, GET /groups/:id/projects 600
 *   https://docs.gitlab.com/rate_limits/api/projects/   GET /projects/:id 400
 *   https://docs.gitlab.com/rate_limits/content_creation/  댓글 생성 300 (이슈 생성 제한은 기본 꺼짐이라 넣지 않음)
 * 관리자가 인스턴스에서 값을 낮췄다면 429가 날 수 있어, 그때는 호출부가 Retry-After 만큼 기다렸다 다시 보낸다.
 */
export const RULES: { method: string; path: RegExp; perMinute: number }[] = [
  { method: "GET", path: /^\/users\/\d+\/(keys|gpg_keys)(\/\d+)?$/, perMinute: 120 },
  { method: "GET", path: /^\/groups$/, perMinute: 200 },
  { method: "GET", path: /^\/groups\/[^/]+$/, perMinute: 400 },
  { method: "GET", path: /^\/groups\/[^/]+\/projects$/, perMinute: 600 },
  { method: "GET", path: /^\/projects\/[^/]+$/, perMinute: 400 },
  { method: "POST", path: /\/notes$/, perMinute: 300 },
];

/** 같은 토큰을 쓰는 다른 도구(검증 스크립트 등)의 몫으로 남겨 두는 비율 */
const HEADROOM = 0.75;
const WINDOW_MS = 60_000;

// 개발 서버에서 모듈이 다시 로드되어도 보낸 기록이 유지되도록 globalThis에 둔다
const store = globalThis as typeof globalThis & { __dxSent?: Map<string, number[]> };
const sent = (store.__dxSent ??= new Map<string, number[]>());

/** 지금 보내도 되면 0, 아니면 기다려야 할 시간(ms). 보내도 되면 보낸 것으로 기록한다. */
export function reserve(times: number[], limit: number, now: number): number {
  while (times.length && now - times[0] >= WINDOW_MS) times.shift();
  if (times.length < limit) {
    times.push(now);
    return 0;
  }
  return times[0] + WINDOW_MS - now;
}

/** 제한이 있는 엔드포인트면 창이 빌 때까지 기다린다 */
export async function throttle(side: Side, method: string, path: string): Promise<void> {
  const index = RULES.findIndex((r) => r.method === method && r.path.test(path));
  if (index < 0) return;
  const key = `${side}:${index}`;
  const times = sent.get(key) ?? [];
  sent.set(key, times);
  const limit = Math.floor(RULES[index].perMinute * HEADROOM);
  for (;;) {
    const wait = reserve(times, limit, Date.now());
    if (wait === 0) return;
    await new Promise((resolve) => setTimeout(resolve, wait + 50));
  }
}
