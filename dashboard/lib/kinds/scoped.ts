import { eachEntry, type Ctx, type KindModule, type Scope } from "../context";
import { fieldChanges, pairByKey, statusOf } from "../diff-core";
import { enc, mapLimit, type GitLab } from "../gitlab";

/** 그룹·프로젝트 양쪽에 같은 모양으로 있는 리소스(라벨·마일스톤·변수·멤버·배포 키)의 공통 처리 */
export type Spec<T> = {
  list(gl: GitLab, type: Scope["type"], base: string): Promise<T[]>;
  keyOf(t: T): string;
  /** 프로젝트에만 있는 리소스(배포 키)면 그룹 범위는 읽지 않는다 */
  projectOnly?: boolean;
  /** 화면 제목. 없으면 짝 맞춤 키 */
  titleOf?(t: T): string;
  /** 비교에서 뺄 항목(원본, 대상에만 있으면 대상 기준). 예: 만료된 배포 키 */
  ignore?(t: T): boolean;
  fields(t: T): Record<string, unknown>;
  secret?: ReadonlySet<string>;
  /** 대상 값을 읽을 수 없어 비교에서 빼는 필드 */
  unreadable?(dest: T): string[];
  /** 동기화할 수 없으면 사유를 돌려준다 */
  blocker?(ctx: Ctx, origin: T, dest: T | undefined): Promise<string | undefined>;
  create(ctx: Ctx, destBase: string, origin: T): Promise<void>;
  update(ctx: Ctx, destBase: string, origin: T, dest: T): Promise<void>;
};

type Payload<T> = { destBase: string; origin?: T; dest?: T };

const baseOf = (s: Scope, id: number) => `/${s.type}s/${id}`;

export function scopedKind<T>(spec: Spec<T>): KindModule<Payload<T>> {
  return {
    async plan(ctx) {
      // focus는 항목 키의 범위 부분("group:경로"·"project:경로")
      const scopes = (await ctx.originScopes()).filter(
        (s) => (!spec.projectOnly || s.type === "project") && (!ctx.focus || ctx.focus.has(`${s.type}:${s.rel}`)),
      );
      const perScope = await mapLimit(scopes, 6, async (s) => {
        // 양쪽은 서로 다른 서버라 함께 읽는다
        const [origin, dest] = await Promise.all([
          spec.list(ctx.origin, s.type, baseOf(s, s.originId!)),
          s.destId ? spec.list(ctx.dest, s.type, baseOf(s, s.destId)) : Promise.resolve([]),
        ]);
        const destBase = s.destId ? baseOf(s, s.destId) : "";
        return Promise.all(
          pairByKey(origin, dest, spec.keyOf)
            .filter((p) => !spec.ignore?.((p.origin ?? p.dest)!))
            .map(async (p) => {
            const skip = p.dest ? (spec.unreadable?.(p.dest) ?? []) : [];
            const changes =
              p.origin && p.dest
                ? fieldChanges(spec.fields(p.origin), spec.fields(p.dest), spec.secret).filter((c) => !skip.includes(c.field))
                : [];
            const status = statusOf(p, changes);
            let note: string | undefined;
            if (!s.destId) note = `대상에 ${s.type === "group" ? "그룹" : "프로젝트"} 없음: 먼저 생성 필요`;
            else if (p.origin && status !== "same") note = await spec.blocker?.(ctx, p.origin, p.dest);
            return {
              item: {
                key: `${s.type}:${s.rel}::${p.key}`,
                scope: s.label,
                scopeRel: s.rel,
                title: spec.titleOf ? spec.titleOf((p.origin ?? p.dest)!) : p.key,
                status,
                changes,
                syncable: !note && status !== "extra",
                note,
              },
              payload: { destBase, origin: p.origin, dest: p.dest },
              snap: p.origin && { origin: spec.fields(p.origin), dest: p.dest && spec.fields(p.dest) },
            };
          }),
        );
      });
      return perScope.flat();
    },
    apply(ctx, entries) {
      return eachEntry(entries, async ({ payload: p }) => {
        if (p.dest) {
          await spec.update(ctx, p.destBase, p.origin!, p.dest);
          return "갱신";
        }
        await spec.create(ctx, p.destBase, p.origin!);
        return "생성";
      });
    },
  };
}

// ── 라벨 ────────────────────────────────────────────────
type Label = { id: number; name: string; color: string; description: string | null; is_project_label?: boolean };

export const labels = scopedKind<Label>({
  // 프로젝트 목록에는 상위 그룹 라벨이 섞여 나올 수 있어 is_project_label로 한 번 더 거른다
  list: async (gl, type, base) => {
    const all = await gl.getAll<Label>(`${base}/labels`, {
      include_ancestor_groups: false,
      only_group_labels: type === "group" ? true : undefined,
    });
    return type === "project" ? all.filter((l) => l.is_project_label !== false) : all;
  },
  keyOf: (l) => l.name,
  fields: (l) => ({ color: l.color, description: l.description }),
  create: async (ctx, base, o) => {
    await ctx.dest.post(`${base}/labels`, { name: o.name, color: o.color, description: o.description ?? undefined });
  },
  update: async (ctx, base, o, d) => {
    await ctx.dest.put(`${base}/labels/${d.id}`, { color: o.color, description: o.description ?? "" });
  },
});

// ── 마일스톤 ────────────────────────────────────────────
type Milestone = {
  id: number;
  title: string;
  description: string | null;
  start_date: string | null;
  due_date: string | null;
  state: string;
};

export const milestones = scopedKind<Milestone>({
  list: (gl, _type, base) => gl.getAll<Milestone>(`${base}/milestones`),
  keyOf: (m) => m.title,
  fields: (m) => ({ description: m.description, start_date: m.start_date, due_date: m.due_date, state: m.state }),
  create: async (ctx, base, o) => {
    const created = await ctx.dest.post<Milestone>(`${base}/milestones`, {
      title: o.title,
      description: o.description ?? undefined,
      start_date: o.start_date ?? undefined,
      due_date: o.due_date ?? undefined,
    });
    if (o.state === "closed") await ctx.dest.put(`${base}/milestones/${created.id}`, { state_event: "close" });
  },
  update: async (ctx, base, o, d) => {
    await ctx.dest.put(`${base}/milestones/${d.id}`, {
      description: o.description ?? "",
      start_date: o.start_date ?? "",
      due_date: o.due_date ?? "",
      state_event: o.state === d.state ? undefined : o.state === "closed" ? "close" : "activate",
    });
  },
});

// ── CI/CD 변수 ──────────────────────────────────────────
type Variable = {
  key: string;
  value: string | null;
  variable_type: string;
  protected: boolean;
  masked: boolean;
  raw: boolean;
  environment_scope: string;
  description: string | null;
  hidden?: boolean;
};

const variableBody = (v: Variable) => ({
  key: v.key,
  value: v.value ?? "",
  variable_type: v.variable_type,
  protected: v.protected,
  masked: v.masked,
  raw: v.raw,
  environment_scope: v.environment_scope,
  description: v.description ?? undefined,
});

export const variables = scopedKind<Variable>({
  list: (gl, _type, base) => gl.getAll<Variable>(`${base}/variables`),
  keyOf: (v) => `${v.key} [${v.environment_scope ?? "*"}]`,
  fields: (v) => ({
    value: v.value,
    variable_type: v.variable_type,
    protected: v.protected,
    masked: v.masked,
    raw: v.raw,
    description: v.description,
  }),
  secret: new Set(["value"]),
  // 대상의 숨김 변수(EE)는 값이 null로 와 늘 달라 보이므로 값은 비교하지 않는다(다른 필드를 쓸 때는 원본 값으로 덮는다)
  unreadable: (d) => (d.hidden ? ["value"] : []),
  blocker: async (_ctx, o) => (o.hidden ? "숨김 변수: API로 값을 읽을 수 없음" : undefined),
  create: async (ctx, base, o) => {
    await ctx.dest.post(`${base}/variables`, variableBody(o));
  },
  update: async (ctx, base, o) => {
    await ctx.dest.put(`${base}/variables/${enc(o.key)}`, variableBody(o), {
      "filter[environment_scope]": o.environment_scope,
    });
  },
});

// ── 멤버 ────────────────────────────────────────────────
type Member = { id: number; username: string; access_level: number; expires_at: string | null };

const LEVELS: Record<number, string> = {
  5: "Minimal",
  10: "Guest",
  15: "Planner",
  20: "Reporter",
  30: "Developer",
  40: "Maintainer",
  50: "Owner",
};
const isTokenBot = (username: string) => /^(project|group)_\d+_bot/.test(username);

export const members = scopedKind<Member>({
  list: async (gl, _type, base) => (await gl.getAll<Member>(`${base}/members`)).filter((m) => !isTokenBot(m.username)),
  keyOf: (m) => m.username,
  fields: (m) => ({ access_level: LEVELS[m.access_level] ?? m.access_level, expires_at: m.expires_at }),
  blocker: async (ctx, o, d) =>
    d || (await ctx.destUser(o.username)) ? undefined : "대상에 사용자 없음: 사용자 먼저 동기화",
  create: async (ctx, base, o) => {
    const user = await ctx.destUser(o.username);
    await ctx.dest.post(`${base}/members`, {
      user_id: user!.id,
      access_level: o.access_level,
      expires_at: o.expires_at ?? undefined,
    });
  },
  update: async (ctx, base, o, d) => {
    await ctx.dest.put(`${base}/members/${d.id}`, { access_level: o.access_level, expires_at: o.expires_at ?? "" });
  },
});
