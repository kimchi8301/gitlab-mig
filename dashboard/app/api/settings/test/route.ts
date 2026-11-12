import { handle } from "@/lib/api";
import { loadConfig } from "@/lib/config";
import { enc, GitLab } from "@/lib/gitlab";
import type { ConnectionTest, Side } from "@/lib/types";

export const dynamic = "force-dynamic";

export const POST = handle(async () => {
  const cfg = loadConfig();
  const test = async (side: Side): Promise<ConnectionTest> => {
    const { url, token } = cfg[side];
    const result: ConnectionTest = { side, url, ok: false, warnings: [] };
    if (!url || !token) return { ...result, error: "URL 또는 토큰이 설정되지 않았습니다." };
    const gl = new GitLab(side, url, token);
    try {
      const [version, user, pat] = await Promise.all([
        gl.get<{ version: string }>("/version"),
        gl.get<{ username: string; is_admin?: boolean }>("/user"),
        gl.get<{ scopes: string[] }>("/personal_access_tokens/self"),
      ]);
      result.ok = true;
      result.version = version.version;
      result.username = user.username;
      result.isAdmin = !!user.is_admin;
      result.scopes = pat.scopes;
      if (!user.is_admin) result.warnings.push("관리자 토큰이 아님: 사용자 동기화·이메일 조회·iid 지정이 제한됩니다.");
      if (!pat.scopes.includes("api")) result.warnings.push("토큰에 api 범위가 없습니다.");
      if (cfg.options.preserveAuthor && !pat.scopes.includes("sudo")) {
        result.warnings.push("토큰에 sudo 범위가 없어 작성자를 유지하지 못합니다(토큰 사용자 명의로 생성).");
      }
      for (const m of cfg.groupMappings) {
        if (!(await gl.getOrNull(`/groups/${enc(m[side])}`, { with_projects: false }))) {
          result.warnings.push(`그룹 '${m[side]}' 없음`);
        }
      }
    } catch (e) {
      result.error = (e as Error).message;
    }
    return result;
  };
  return Promise.all([test("source"), test("target")]);
});
