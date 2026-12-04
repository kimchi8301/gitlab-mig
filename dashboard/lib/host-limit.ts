/**
 * 원격 서버(호스트)별 요청 문. 온프레미스 GitLab·Jenkins·Nexus는 운영 서버라 이 대시보드가 부하를 몰지 않게 한다.
 * - 호스트마다 동시에 나가는 요청 수 상한(DX_HOST_CONCURRENCY, 기본 6. GitLab Puma 8코어 기준 스레드 약 32개의 20% 이하)
 * - 요청 시작 사이 최소 간격(DX_HOST_MIN_GAP_MS, 기본 20ms ≈ 초당 50건 이하)
 * - GitLab REST는 따로 DX_GITLAB_HOST_CONCURRENCY(기본 6)·DX_GITLAB_HOST_MIN_GAP_MS(기본 20ms)로 조절한다.
 *   로컬 실측(비교 18종 합계): 문 사실상 끔(32·0) 128초, 8·0 153초, 6·20 120초로 차이가 측정 편차 안이라 원격 부하가 적은 값을 기본으로 둔다
 * - git ls-remote 프로세스는 따로 호스트당 DX_GIT_CONCURRENCY(기본 2)개까지(프로세스가 끝날 때까지 자리를 잡는다)
 * 자리는 응답 헤더를 받을 때까지만 잡는다. 본문 내려받기(Nexus 파일)는 구역 한도(Nexus 1)와 항목 순차 처리로 묶인다.
 * 여러 구역·연결 쌍·비교 요청이 같은 서버를 부르더라도 합계가 이 한도를 넘지 않는다(호스트 단위로 묶기 때문).
 * 상태는 globalThis에 두어 스케줄러와 route handler가 같은 문을 쓴다.
 */

const envInt = (name: string, fallback: number, min: number, max: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

export const HOST_CONCURRENCY = envInt("DX_HOST_CONCURRENCY", 6, 1, 32);
export const HOST_MIN_GAP_MS = envInt("DX_HOST_MIN_GAP_MS", 20, 0, 5000);
export const GIT_CONCURRENCY = envInt("DX_GIT_CONCURRENCY", 2, 1, 16);
export const GITLAB_HOST_CONCURRENCY = envInt("DX_GITLAB_HOST_CONCURRENCY", 6, 1, 32);
export const GITLAB_HOST_MIN_GAP_MS = envInt("DX_GITLAB_HOST_MIN_GAP_MS", 20, 0, 5000);

/** 문 종류별 한도: 도구(Jenkins·Nexus) HTTP, GitLab REST, git 프로세스 */
type GateKind = "http" | "gitlab" | "git";
const LIMITS: Record<GateKind, { limit: number; gap: number }> = {
  http: { limit: HOST_CONCURRENCY, gap: HOST_MIN_GAP_MS },
  gitlab: { limit: GITLAB_HOST_CONCURRENCY, gap: GITLAB_HOST_MIN_GAP_MS },
  git: { limit: GIT_CONCURRENCY, gap: 0 },
};

type Gate = { active: number; waiters: (() => void)[]; nextAt: number };
const g = globalThis as typeof globalThis & { __dxHostGates?: Map<string, Gate> };
const gates = (g.__dxHostGates ??= new Map());

const hostOf = (url: string) => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return url;
  }
};

/**
 * 호스트 차례를 기다렸다가 fn을 실행한다. fn이 끝나면(응답 헤더를 받으면) 자리를 돌려준다.
 * kind로 문 종류(도구 HTTP·GitLab REST·git 프로세스)를 고른다. 종류마다 한도와 자리가 따로다.
 */
export async function hostGate<T>(url: string, fn: () => Promise<T>, kind: GateKind = "http"): Promise<T> {
  const key = `${kind}|${hostOf(url)}`;
  const { limit, gap } = LIMITS[kind];
  let gate = gates.get(key);
  if (!gate) {
    gate = { active: 0, waiters: [], nextAt: 0 };
    gates.set(key, gate);
  }
  // 자리를 돌려줄 때 기다리는 쪽이 있으면 세는 값을 그대로 넘긴다(깨어나기 전에 끼어들어 한도를 넘지 않게)
  if (gate.active >= limit) await new Promise<void>((resolve) => gate!.waiters.push(() => resolve()));
  else gate.active++;
  try {
    // 시작 간격: 다음 요청이 나갈 수 있는 시각을 예약하고 그때까지 기다린다
    const now = Date.now();
    const at = Math.max(now, gate.nextAt);
    gate.nextAt = at + gap;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
    return await fn();
  } finally {
    const next = gate.waiters.shift();
    if (next) next();
    else gate.active--;
  }
}
