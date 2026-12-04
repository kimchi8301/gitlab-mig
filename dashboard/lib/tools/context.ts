import type { Config } from "../config";
import type { Entry } from "../context";
import type { RunInfo } from "../status";
import type { Direction, Side, SyncResult, Tool, ToolPair } from "../types";
import { ToolHttp } from "./http";

/** 도구 하나의 연결 쌍과 방향. forward면 origin=source, dest=target (GitLab Ctx와 같은 모델) */
export class ToolCtx {
  origin: ToolHttp;
  dest: ToolHttp;
  /** 동기화 실행 중이면 진행 표시(쓴 건수)를 올린다 */
  run?: RunInfo;

  constructor(
    public cfg: Config,
    public tool: Tool,
    public direction: Direction,
    public pair: ToolPair,
  ) {
    const source = new ToolHttp("source", pair.source);
    const target = new ToolHttp("target", pair.target);
    const forward = direction === "forward";
    this.origin = forward ? source : target;
    this.dest = forward ? target : source;
  }

  sides(): { origin: Side; dest: Side } {
    return this.direction === "forward" ? { origin: "source", dest: "target" } : { origin: "target", dest: "source" };
  }
}

export type ToolModule<P> = {
  /** only가 있으면 그 키의 항목만 정확히 비교하면 된다(쓴 뒤 확인용). 다른 항목은 빠져도 된다 */
  plan(ctx: ToolCtx, only?: ReadonlySet<string>): Promise<Entry<P>[]>;
  apply(ctx: ToolCtx, entries: Entry<P>[]): Promise<SyncResult[]>;
};
