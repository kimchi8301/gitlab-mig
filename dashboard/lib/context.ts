import { loadConfig, type Config } from "./config";
import { isStopped, overBudget, reportRun, stopGeneration } from "./lanes";
import type { Stamps } from "./conflict";
import { enc, GitLab, GitLabError } from "./gitlab";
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

export type ScopeShare = { scopes?: Promise<{ groups: GroupPair[]; projects: ProjectPair[] }> };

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

/** GitLab 지연 삭제 표시(EE 17.x, 18.0부터 모든 등급). marked_for_deletion_at은 옛 이름 */
type DeletionMark = { marked_for_deletion_on?: string | null; marked_for_deletion_at?: string | null };
export const scheduledForDeletion = (x: DeletionMark) => !!(x.marked_for_deletion_on ?? x.marked_for_deletion_at);

const nullIf404 = (e: unknown) => {
  if (e instanceof GitLabError && e.status === 404) return null;
  throw e;
};

async function listSide(gl: GitLab, root: string) {
  // 그룹 id를 먼저 읽지 않고 경로로 세 목록을 함께 읽는다(왕복 한 번 줄임). 그룹이 없으면 셋 다 404다
  const g = `/groups/${enc(root)}`;
  const [rootGroup, descendants, projects] = await Promise.all([
    gl.getOrNull<GroupInfo & DeletionMark>(g, { with_projects: false }),
    gl.getAll<GroupInfo & DeletionMark>(`${g}/descendant_groups`).catch(nullIf404),
    gl.getAll<ProjectInfo & DeletionMark>(`${g}/projects`, { include_subgroups: true, with_shared: false }).catch(nullIf404),
  ]);
  // 삭제 예약(지연 삭제)된 그룹·프로젝트는 "…-deletion_scheduled-<id>"로 이름이 바뀐 채 남는다. 곧 사라질 것이라 비교에서 뺀다.
  // 루트 그룹이 예약됐으면 그룹이 없는 것으로 본다
  if (!rootGroup || !descendants || !projects || scheduledForDeletion(rootGroup)) {
    return { groups: [] as GroupInfo[], projects: [] as ProjectInfo[] };
  }
  // 예약된 그룹 아래 하위 그룹·프로젝트는 따로 표시되지 않을 수 있어 경로로도 뺀다(GitLab 경로는 대소문자 무시)
  const gone = descendants.filter(scheduledForDeletion).map((g) => `${g.full_path.toLowerCase()}/`);
  const under = (path: string) => gone.some((g) => path.toLowerCase().startsWith(g));
  return {
    groups: [rootGroup, ...descendants.filter((g) => !scheduledForDeletion(g) && !under(g.full_path))],
    projects: projects.filter((p) => !scheduledForDeletion(p) && !under(p.path_with_namespace)),
  };
}

/** 상대 경로로 짝짓는다. GitLab 경로는 대소문자를 구분하지 않으므로 소문자로 맞추고, rel은 원본(없으면 대상) 경로 그대로 둔다 */
export function pairUp<T>(origin: T[], dest: T[], relOf: (t: T, side: "origin" | "dest") => string) {
  const map = new Map<string, { rel: string; origin?: T; dest?: T }>();
  for (const o of origin) {
    const rel = relOf(o, "origin");
    map.set(rel.toLowerCase(), { rel, origin: o });
  }
  for (const d of dest) {
    const rel = relOf(d, "dest");
    const p = map.get(rel.toLowerCase());
    if (p) p.dest = d;
    else map.set(rel.toLowerCase(), { rel, dest: d });
  }
  return [...map.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

export class Ctx {
  origin: GitLab;
  dest: GitLab;
  originRoot: string;
  destRoot: string;
  /**
   * 정하면 이 범위만 비교한다(선택 동기화·쓰기 뒤 검증이 전체를 다시 비교하지 않게).
   * 값은 항목 키의 첫 "::" 앞부분: 소스·이슈·MR은 프로젝트 상대 경로, 라벨·마일스톤·멤버·변수는 "group:경로"·"project:경로"
   */
  focus?: Set<string>;
  /**
   * 그룹·프로젝트 목록. 같은 매핑의 여러 Ctx(자동 회차의 종류들, 비교와 쓰기 뒤 검증)가 같은 객체를 넘겨받아 함께 쓴다.
   * 대상에 그룹·프로젝트를 만들 수 있는 종류(groups·repos)를 쓴 뒤에는 lib/kinds/index.ts가 비운다
   */
  share: ScopeShare = {};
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
    if (this.share.scopes) return this.share.scopes;
    const p = (async () => {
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
    this.share.scopes = p;
    // 실패한 조회는 남겨 두지 않는다(함께 쓰는 다음 Ctx가 다시 읽게)
    p.catch(() => {
      if (this.share.scopes === p) this.share.scopes = undefined;
    });
    return p;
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

  /**
   * 대상에 그룹이 없으면 상위부터 만든다. 원본 그룹의 이름·설명·공개범위를 따른다.
   * 하위 그룹 경로를 %2F로 인코딩해 조회하면 일부 프록시가 302를 돌려주므로, 상위 그룹 id의 하위 그룹 목록에서 찾는다
   */
  async ensureDestGroup(rel: string): Promise<number> {
    const full = joinPath(this.destRoot, rel);
    const segments = full.split("/");
    const path = segments.pop()!;
    let parentId: number | undefined;
    if (rel) {
      parentId = await this.ensureDestGroup(rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");
    } else {
      for (const seg of segments) {
        const found = await this.destChildGroup(parentId, seg);
        if (found === undefined) throw new UserError(`대상에 상위 그룹 '${segments.join("/")}'이 없습니다.`);
        parentId = found;
      }
    }
    const existing = await this.destChildGroup(parentId, path);
    if (existing !== undefined) return existing;
    const { groups } = await this.scopes();
    const src = groups.find((g) => g.rel === rel)?.origin;
    const created = await this.dest.post<GroupInfo>("/groups", {
      name: src?.name ?? path,
      path,
      description: src?.description ?? undefined,
      visibility: src?.visibility ?? "private",
      parent_id: parentId,
    });
    return created.id;
  }

  /** 대상에서 parentId(없으면 최상위) 바로 아래 경로가 path인 그룹 id. 검색은 부분 일치라 경로로 다시 거른다 */
  private async destChildGroup(parentId: number | undefined, path: string): Promise<number | undefined> {
    const list =
      parentId === undefined
        ? await this.dest.getAll<GroupInfo>("/groups", { search: path, top_level_only: true, all_available: true })
        : await this.dest.getAll<GroupInfo>(`/groups/${parentId}/subgroups`, { search: path, all_available: true });
    return list.find((g) => g.path.toLowerCase() === path.toLowerCase())?.id;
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
