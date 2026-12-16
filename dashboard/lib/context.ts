import { loadConfig, type Config } from "./config";
import { isStopped, overBudget, reportRun, stopGeneration } from "./lanes";
import type { Stamps } from "./conflict";
import { enc, GitLab } from "./gitlab";
import type { Direction, DiffItem, GroupMapping, SyncResult } from "./types";

export class UserError extends Error {}

export type GroupInfo = {
  id: number;
  full_path: string;
  name: string;
  path: string;
  description: string | null;
  visibility: string;
};

export type ProjectInfo = {
  id: number;
  path_with_namespace: string;
  name: string;
  path: string;
  description: string | null;
  visibility: string;
  default_branch: string | null;
};

export type GroupPair = { rel: string; origin?: GroupInfo; dest?: GroupInfo };
export type ProjectPair = { rel: string; origin?: ProjectInfo; dest?: ProjectInfo };

/** 그룹·프로젝트 공통 범위 (라벨·멤버·변수처럼 양쪽에 다 있는 리소스용) */
export type Scope = {
  type: "group" | "project";
  rel: string;
  label: string;
  originId?: number;
  destId?: number;
};

export type Entry<P> = {
  item: DiffItem;
  payload: P;
  /** 비교한 필드 값. 양쪽에 다 있는 항목에만 dest가 있고, 충돌 판정과 기준선 기록에 쓴다 */
  snap?: { origin: Record<string, unknown>; dest?: Record<string, unknown> };
  stamps?: Stamps;
  /** 쓴 직후 다시 읽은(또는 쓴 내용으로 계산한) 양쪽 값. 도구 실행기가 이 값으로 기준선을 남긴다 */
  after?: { origin: Record<string, unknown>; dest: Record<string, unknown> };
};

export type KindModule<P> = {
  plan(ctx: Ctx): Promise<Entry<P>[]>;
  apply(ctx: Ctx, entries: Entry<P>[]): Promise<SyncResult[]>;
};

export function relPath(full: string, root: string) {
  return full === root ? "" : full.slice(root.length + 1);
}

export function joinPath(root: string, rel: string) {
  return rel ? `${root}/${rel}` : root;
}

async function listSide(gl: GitLab, root: string) {
  const rootGroup = await gl.getOrNull<GroupInfo>(`/groups/${enc(root)}`, { with_projects: false });
  if (!rootGroup) return { groups: [] as GroupInfo[], projects: [] as ProjectInfo[] };
  const [descendants, projects] = await Promise.all([
    gl.getAll<GroupInfo>(`/groups/${rootGroup.id}/descendant_groups`),
    gl.getAll<ProjectInfo>(`/groups/${rootGroup.id}/projects`, { include_subgroups: true, with_shared: false }),
  ]);
  return { groups: [rootGroup, ...descendants], projects };
}

function pairUp<T>(origin: T[], dest: T[], relOf: (t: T, side: "origin" | "dest") => string) {
  const map = new Map<string, { rel: string; origin?: T; dest?: T }>();
  for (const o of origin) map.set(relOf(o, "origin"), { rel: relOf(o, "origin"), origin: o });
  for (const d of dest) {
    const rel = relOf(d, "dest");
    const p = map.get(rel);
    if (p) p.dest = d;
    else map.set(rel, { rel, dest: d });
  }
  return [...map.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

export class Ctx {
  origin: GitLab;
  dest: GitLab;
  originRoot: string;
  destRoot: string;
  /** 정하면 이 프로젝트(상대 경로)만 비교한다. 소스 선택 동기화가 전체 비교를 하지 않게 한다(lib/kinds/repos.ts) */
  focus?: Set<string>;
  private scopesCache?: Promise<{ groups: GroupPair[]; projects: ProjectPair[] }>;
  private userCache = new Map<string, Promise<{ id: number } | null>>();

  constructor(
    public cfg: Config,
    public direction: Direction,
    public mapping: GroupMapping,
  ) {
    const source = new GitLab("source", cfg.source.url, cfg.source.token);
    const target = new GitLab("target", cfg.target.url, cfg.target.token);
    const forward = direction === "forward";
    this.origin = forward ? source : target;
    this.dest = forward ? target : source;
    this.originRoot = forward ? mapping.source : mapping.target;
    this.destRoot = forward ? mapping.target : mapping.source;
  }

  scopes() {
    this.scopesCache ??= (async () => {
      const [o, d] = await Promise.all([listSide(this.origin, this.originRoot), listSide(this.dest, this.destRoot)]);
      if (o.groups.length === 0) {
        throw new UserError(`원본(${this.origin.side})에 그룹 '${this.originRoot}'이 없습니다. 설정의 그룹 매핑을 확인하세요.`);
      }
      const rootOf = (side: "origin" | "dest") => (side === "origin" ? this.originRoot : this.destRoot);
      return {
        groups: pairUp(o.groups, d.groups, (g, side) => relPath(g.full_path, rootOf(side))),
        projects: pairUp(o.projects, d.projects, (p, side) => relPath(p.path_with_namespace, rootOf(side))),
      };
    })();
    return this.scopesCache;
  }

  /** 원본에 있는 그룹·프로젝트 범위 목록 */
  async originScopes(): Promise<Scope[]> {
    const { groups, projects } = await this.scopes();
    return [
      ...groups
        .filter((g) => g.origin)
        .map((g): Scope => ({ type: "group", rel: g.rel, label: g.rel || "(루트 그룹)", originId: g.origin!.id, destId: g.dest?.id })),
      ...projects
        .filter((p) => p.origin)
        .map((p): Scope => ({ type: "project", rel: p.rel, label: p.rel, originId: p.origin!.id, destId: p.dest?.id })),
    ];
  }

  destUser(username: string) {
    let p = this.userCache.get(username);
    if (!p) {
      p = this.dest.get<{ id: number }[]>("/users", { username }).then((r) => r[0] ?? null);
      this.userCache.set(username, p);
    }
    return p;
  }

  /** 대상에 그룹이 없으면 상위부터 만든다. 원본 그룹의 이름·설명·공개범위를 따른다. */
  async ensureDestGroup(rel: string): Promise<number> {
    const full = joinPath(this.destRoot, rel);
    const existing = await this.dest.getOrNull<GroupInfo>(`/groups/${enc(full)}`, { with_projects: false });
    if (existing) return existing.id;
    const { groups } = await this.scopes();
    const src = groups.find((g) => g.rel === rel)?.origin;
    const segments = full.split("/");
    const path = segments.pop()!;
    let parentId: number | undefined;
    if (rel) {
      parentId = await this.ensureDestGroup(rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");
    } else if (segments.length) {
      const parent = await this.dest.getOrNull<GroupInfo>(`/groups/${enc(segments.join("/"))}`);
      if (!parent) throw new UserError(`대상에 상위 그룹 '${segments.join("/")}'이 없습니다.`);
      parentId = parent.id;
    }
    const created = await this.dest.post<GroupInfo>("/groups", {
      name: src?.name ?? path,
      path,
      description: src?.description ?? undefined,
      visibility: src?.visibility ?? "private",
      parent_id: parentId,
    });
    return created.id;
  }
}

/** 양쪽 연결 URL·토큰이 있는 설정. 없으면 사용자 오류 */
export function readyConfig(): Config {
  const cfg = loadConfig();
  for (const side of ["source", "target"] as const) {
    if (!cfg[side].url || !cfg[side].token) {
      throw new UserError(`${side} URL·토큰이 설정되지 않았습니다. 설정 화면에서 입력하세요.`);
    }
  }
  return cfg;
}

export function makeCtx(mappingIndex: number, direction: Direction): Ctx {
  const cfg = readyConfig();
  const mapping = cfg.groupMappings[mappingIndex];
  if (!mapping) throw new UserError("그룹 매핑이 없습니다. 설정 화면에서 추가하세요.");
  return new Ctx(cfg, direction, mapping);
}

/** 스위치를 꺼 쓰지 않은 항목의 action. 실패로 세지 않는다 */
export const STOPPED = "중단";

/** 항목별로 순서대로 실행하고 실패를 결과로 모은다 */
export async function eachEntry<P>(
  entries: Entry<P>[],
  fn: (entry: Entry<P>) => Promise<string>,
  onEach?: () => void,
): Promise<SyncResult[]> {
  const out: SyncResult[] = [];
  // 실행 도중(비교 단계 포함) 동기화 스위치를 끄면 남은 항목은 쓰지 않는다(이미 쓰는 중인 항목 하나는 끝낸다).
  // 시간 예산을 넘기면 남은 항목은 결과 없이 두고 다음 실행에서 이어 쓴다
  const gen = stopGeneration();
  for (const entry of entries) {
    const base = { key: entry.item.key, title: `${entry.item.scope ? entry.item.scope + " · " : ""}${entry.item.title}` };
    if (isStopped(gen)) {
      out.push({ ...base, ok: false, action: STOPPED, message: "동기화 스위치를 꺼 쓰지 않음" });
      continue;
    }
    if (overBudget()) break;
    try {
      out.push({ ...base, ok: true, action: await fn(entry) });
    } catch (e) {
      // 스위치를 꺼 쓰는 도중 끊긴 항목은 실패가 아니라 중단으로 센다(다음 실행에서 다시 쓴다)
      const stopped = isStopped(gen);
      out.push({ ...base, ok: false, action: stopped ? STOPPED : "실패", message: stopped ? "동기화 스위치를 꺼 쓰는 도중 중지함" : (e as Error).message });
    }
    // 도구는 자기 진행 표시(onEach)를 넘긴다. 없으면 실행의 처리 건수를 올린다
    if (onEach) onEach();
    else reportRun(1);
  }
  return out;
}
