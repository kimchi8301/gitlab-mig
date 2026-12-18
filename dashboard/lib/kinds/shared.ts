import type { Ctx } from "../context";
import { noteDelta } from "../diff-core";
import { GitLabError, type GitLab } from "../gitlab";
import type { Change } from "../types";

// internal: 내부 노트(프로젝트 멤버 일부만 봄). 대상에도 내부 노트로 만들어야 공개 댓글로 새지 않는다
export type Note = { body: string; system: boolean; internal?: boolean; created_at: string; author: { username: string } };
export type UserRef = { username: string };

export async function userNotes(gl: GitLab, base: string): Promise<Note[]> {
  const all = await gl.getAll<Note>(`${base}/notes`, { sort: "asc", order_by: "created_at" });
  return all.filter((n) => !n.system);
}

export type NotePlan = { change?: Change; appendFrom?: number; conflict: boolean };

/** 댓글 차이를 계산한다. 양쪽 모두 댓글이 없으면 API를 호출하지 않는다. */
export async function planNotes(
  ctx: Ctx,
  originBase: string,
  destBase: string,
  originCount: number,
  destCount: number,
): Promise<NotePlan> {
  if (originCount === 0 && destCount === 0) return { conflict: false };
  const [o, d] = await Promise.all([userNotes(ctx.origin, originBase), userNotes(ctx.dest, destBase)]);
  const delta = noteDelta(
    o.map((n) => n.body),
    d.map((n) => n.body),
  );
  if (delta.kind === "same") return { conflict: false };
  const change = { field: "댓글", from: `${o.length}개`, to: `${d.length}개` };
  return delta.kind === "append" ? { change, appendFrom: delta.from, conflict: false } : { change, conflict: true };
}

/** 원본 작성자 명의(sudo)로 시도하고, 권한이 없으면 토큰 사용자 명의로 다시 한다 */
export async function asAuthor<T>(ctx: Ctx, username: string, fn: (sudo?: string) => Promise<T>): Promise<T> {
  const sudo = ctx.cfg.options.preserveAuthor && (await ctx.destUser(username)) ? username : undefined;
  if (!sudo) return fn();
  try {
    return await fn(sudo);
  } catch (e) {
    if (e instanceof GitLabError && [400, 401, 403, 404].includes(e.status)) return fn();
    throw e;
  }
}

export async function appendNotes(ctx: Ctx, originBase: string, destBase: string, from: number): Promise<number> {
  const notes = (await userNotes(ctx.origin, originBase)).slice(from);
  for (const n of notes) {
    await asAuthor(ctx, n.author.username, (sudo) =>
      ctx.dest.post(`${destBase}/notes`, { body: n.body, created_at: n.created_at, internal: n.internal }, sudo),
    );
  }
  return notes.length;
}

/**
 * username → 대상 사용자 id.
 * 대상에 없는 사용자가 섞여 있으면 undefined를 돌려 그 필드를 보내지 않는다(대상의 기존 값을 지우지 않기 위해).
 */
export async function destUserIds(ctx: Ctx, users: UserRef[]): Promise<number[] | undefined> {
  const found = await Promise.all(users.map((u) => ctx.destUser(u.username)));
  return found.every((u) => u !== null) ? found.map((u) => u!.id) : undefined;
}

/**
 * 제목으로 대상 마일스톤 id를 찾는다(상위 그룹 포함).
 * 원본에 마일스톤이 없으면 0(해제), 대상에서 못 찾으면 undefined(그 필드를 보내지 않음).
 */
export async function destMilestoneId(ctx: Ctx, projectId: number, title: string | undefined): Promise<number | undefined> {
  if (!title) return 0;
  const found = await ctx.dest.get<{ id: number }[]>(`/projects/${projectId}/milestones`, {
    title,
    include_ancestors: true,
  });
  return found[0]?.id;
}

/**
 * 다른 필드 중 대상에 없는 사용자·마일스톤이라 apply가 빼고 보내는 필드.
 * 이 필드만 다르면 써도 차이가 그대로 남으므로 동기화 가능으로 세지 않는다(매 주기 같은 쓰기를 반복하지 않게).
 * users: 비교 필드 이름 → 원본 사용자 목록 (assignees·reviewers)
 */
export async function unsendableFields(
  ctx: Ctx,
  destProjectId: number,
  changes: Change[],
  users: Record<string, UserRef[]>,
  milestone: string | undefined,
): Promise<string[]> {
  const out: string[] = [];
  for (const { field } of changes) {
    if (field in users) {
      if (!(await destUserIds(ctx, users[field]))) out.push(field);
    } else if (field === "milestone" && (await destMilestoneId(ctx, destProjectId, milestone)) === undefined) {
      out.push(field);
    }
  }
  return out;
}

export const usernames = (users: UserRef[] | undefined) => (users ?? []).map((u) => u.username);
