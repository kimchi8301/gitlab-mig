import type { PatRow, TokenReport } from "./types";

/**
 * source·target 개인 토큰을 (사용자명, 토큰 이름)으로 짝지어 비교한다.
 * 이관 때 토큰은 넘어오지 않으므로, source에서 쓰던 토큰이 target에 다시 발급됐는지 확인하는 용도다.
 * 같은 사용자가 같은 이름의 토큰을 여러 개 가질 수 있어, 쪽마다 활성 토큰을 모아 범위는 합치고 만료일은 가장 늦은 값을 쓴다.
 */
export type TokenCompareStatus = "reissue" | "scopes" | "same" | "targetOnly" | "inactive";

export type TokenSideSummary = {
  /** 활성(취소·만료 안 됨) 토큰 수 */
  active: number;
  /** 비활성까지 포함한 토큰 수 */
  total: number;
  scopes: string[];
  /** 활성 토큰 중 가장 늦은 만료일. 무기한이 하나라도 있으면 null */
  expires_at: string | null;
  last_used_at: string | null;
};

export type TokenCompareRow = {
  key: string;
  username: string;
  name: string;
  bot: boolean;
  source: TokenSideSummary | null;
  target: TokenSideSummary | null;
  status: TokenCompareStatus;
};

const isActive = (t: PatRow) => t.active && !t.revoked;

function summarize(list: PatRow[]): TokenSideSummary {
  const active = list.filter(isActive);
  const scopes = [...new Set(active.flatMap((t) => t.scopes))].sort();
  const expires_at = active.length === 0 || active.some((t) => !t.expires_at) ? null : active.map((t) => t.expires_at!).sort().at(-1)!;
  const used = list.map((t) => t.last_used_at).filter((s): s is string => !!s).sort();
  return { active: active.length, total: list.length, scopes, expires_at, last_used_at: used.at(-1) ?? null };
}

function group(report: TokenReport) {
  const out = new Map<string, { username: string; name: string; bot: boolean; list: PatRow[] }>();
  for (const t of report.personal) {
    const owner = report.owners[t.user_id];
    const username = owner?.username ?? `#${t.user_id}`;
    const key = `${username}\u0000${t.name}`;
    const g = out.get(key) ?? { username, name: t.name, bot: !!owner?.bot, list: [] };
    g.list.push(t);
    out.set(key, g);
  }
  return out;
}

export function compareTokens(source: TokenReport, target: TokenReport): TokenCompareRow[] {
  const s = group(source);
  const t = group(target);
  const rows: TokenCompareRow[] = [];
  for (const key of new Set([...s.keys(), ...t.keys()])) {
    const a = s.get(key);
    const b = t.get(key);
    const src = a ? summarize(a.list) : null;
    const dst = b ? summarize(b.list) : null;
    const srcOn = !!src?.active;
    const dstOn = !!dst?.active;
    const status: TokenCompareStatus = srcOn
      ? !dstOn
        ? "reissue"
        : src!.scopes.join() === dst!.scopes.join()
          ? "same"
          : "scopes"
      : dstOn
        ? "targetOnly"
        : "inactive";
    const base = (a ?? b)!;
    rows.push({ key, username: base.username, name: base.name, bot: base.bot, source: src, target: dst, status });
  }
  const order: Record<TokenCompareStatus, number> = { reissue: 0, scopes: 1, targetOnly: 2, same: 3, inactive: 4 };
  return rows.sort(
    (x, y) => order[x.status] - order[y.status] || x.username.localeCompare(y.username) || x.name.localeCompare(y.name),
  );
}
