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
  /** 쓰는 도중 함께 만든 항목(Jenkins 상위 폴더)의 쓴 직후 상태. 실행기가 기준선으로 남긴다 */
  extraAfter: { key: string; after: NonNullable<Entry<unknown>["after"]> }[] = [];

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
  /** 이 항목을 쓰면 대상에 함께 만드는 상위 항목 키(Jenkins 상위 폴더). 실행기가 "대상에서 삭제됨" 상위가 있는지 본다 */
  createsWith?(payload: P): string[];
  /** 이번에 쓸 항목(chosen)에서, 쓰지 않는 다른 항목(planned 중 나머지) 때문에 미뤄야 할 것을 뺀다(Nexus 메타데이터) */
  hold?(chosen: Entry<P>[], planned: Entry<P>[]): Entry<P>[];
};
