import { handle } from "@/lib/api";
import { loadConfig } from "@/lib/config";
import { UserError } from "@/lib/context";
import { GitLab, GitLabError } from "@/lib/gitlab";
import type { DeployTokenRow, PatRow, Side, TokenOwner, TokenReport } from "@/lib/types";

export const dynamic = "force-dynamic";

/**
 * 토큰 현황을 읽기만 한다. 어떤 쓰기도 하지 않으며, 토큰 값은 GitLab API가 돌려주지 않아 응답에 없다.
 * 전 사용자 토큰을 보려면 관리자(api) 토큰이 필요하다.
 */
export const GET = handle(async (req) => {
  const sideParam = new URL(req.url).searchParams.get("side");
  const side: Side = sideParam === "target" ? "target" : "source";
  const conn = loadConfig()[side];
  if (!conn.url || !conn.token) {
    throw new UserError(`${side} 연결이 설정되지 않았습니다. 설정 화면에서 URL과 토큰을 입력하세요.`);
  }
  const gl = new GitLab(side, conn.url, conn.token);

  let personalRaw: (PatRow & Record<string, unknown>)[];
  try {
    personalRaw = await gl.getAll<PatRow & Record<string, unknown>>("/personal_access_tokens");
  } catch (e) {
    if (e instanceof GitLabError && (e.status === 401 || e.status === 403)) {
      throw new UserError(`${side} 토큰에 관리자 권한이 없어 전체 토큰을 볼 수 없습니다 (api 범위의 관리자 토큰 필요).`);
    }
    throw e;
  }

  const personal: PatRow[] = personalRaw.map((t) => ({
    id: t.id,
    name: t.name,
    scopes: t.scopes ?? [],
    active: t.active,
    revoked: t.revoked,
    expires_at: t.expires_at,
    last_used_at: t.last_used_at ?? null,
    created_at: t.created_at ?? null,
    user_id: t.user_id,
  }));

  // 인스턴스 전체 deploy token (관리자 전용). 권한이 없거나 없으면 빈 목록.
  const deploy = await gl.getAll<DeployTokenRow>("/deploy_tokens").catch(() => [] as DeployTokenRow[]);

  // 토큰 주인 정보만 추린다
  const ids = new Set(personal.map((t) => t.user_id));
  const owners: Record<number, TokenOwner> = {};
  if (ids.size) {
    const users = await gl.getAll<TokenOwner>("/users");
    for (const u of users) {
      if (ids.has(u.id)) owners[u.id] = { id: u.id, username: u.username, name: u.name, state: u.state, bot: u.bot };
    }
  }

  return {
    side,
    url: conn.url,
    generatedAt: new Date().toISOString(),
    personal,
    deploy,
    owners,
  } satisfies TokenReport;
});
