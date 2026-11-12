import { NextResponse, type NextRequest } from "next/server";
import { makeCtx, UserError } from "./context";
import { GitLabError } from "./gitlab";
import { KINDS, type Direction, type Kind } from "./types";

/** route handler 공통 오류 변환 */
export function handle(fn: (req: NextRequest) => Promise<unknown>) {
  return async (req: NextRequest) => {
    try {
      return NextResponse.json(await fn(req));
    } catch (e) {
      const status = e instanceof UserError ? 400 : e instanceof GitLabError ? 502 : 500;
      return NextResponse.json({ error: (e as Error).message }, { status });
    }
  };
}

export function parseTarget(input: { kind?: unknown; mapping?: unknown; direction?: unknown }) {
  const kind = input.kind as Kind;
  if (!KINDS.includes(kind)) throw new UserError(`알 수 없는 종류: ${String(input.kind)}`);
  const direction = input.direction as Direction;
  if (direction !== "forward" && direction !== "reverse") throw new UserError("direction은 forward 또는 reverse");
  const mapping = Number(input.mapping ?? 0);
  if (!Number.isInteger(mapping) || mapping < 0) throw new UserError("mapping은 0 이상의 정수");
  return { kind, ctx: makeCtx(mapping, direction) };
}
