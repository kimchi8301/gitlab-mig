import { handle } from "@/lib/api";
import { loadConfig } from "@/lib/config";
import { UserError } from "@/lib/context";
import { isTool } from "@/lib/tools";
import { ToolHttp } from "@/lib/tools/http";
import { testJenkins } from "@/lib/tools/jenkins";
import { testNexus } from "@/lib/tools/nexus";
import type { Side, ToolConnectionTest } from "@/lib/types";

export const dynamic = "force-dynamic";

/** 도구의 모든 연결 쌍에 대해 양쪽 접속·인증을 확인한다 */
export const POST = handle(async (req) => {
  const body = (await req.json()) as { tool?: unknown };
  if (!isTool(body?.tool)) throw new UserError("tool은 jenkins 또는 nexus");
  const tool = body.tool;
  const tests: ToolConnectionTest[] = [];
  for (const pair of loadConfig()[tool]) {
    for (const side of ["source", "target"] as Side[]) {
      const result: ToolConnectionTest = { pair: pair.name, side, url: pair[side].url, ok: false, warnings: [] };
      try {
        const http = new ToolHttp(side, pair[side]);
        const r = tool === "jenkins" ? await testJenkins(http) : await testNexus(http);
        const warnings = [...r.warnings];
        if (pair[side].url.startsWith("http://")) warnings.push("http(평문)로 계정·토큰을 보냅니다. 가능하면 https 주소를 쓰세요.");
        Object.assign(result, { ok: true, version: r.version, username: r.username ?? pair[side].user, warnings });
      } catch (e) {
        result.error = (e as Error).message;
      }
      tests.push(result);
    }
  }
  return tests;
});
