import { baselineKey, setBaselines } from "../baseline";
import { hashSnap } from "../conflict";
import type { Ctx } from "../context";
import { noteDelta } from "../diff-core";
import { GitLabError, remember, type GitLab } from "../gitlab";
import type { Change } from "../types";

// internal: 내부 노트(프로젝트 멤버 일부만 봄). 대상에도 내부 노트로 만들어야 공개 댓글로 새지 않는다
export type Note = { body: string; system: boolean; internal?: boolean; created_at: string; author: { username: string } };
export type UserRef = { username: string };

export async function userNotes(gl: GitLab, base: string): Promise<Note[]> {
  const all = await gl.getAll<Note>(`${base}/notes`, { sort: "asc", order_by: "created_at" });
  return all.filter((n) => !n.system);
}

export type NotePlan = { change?: Change; appendFrom?: number; conflict: boolean };

/** 댓글을 가진 이슈·MR(목록 API 응답) */
export type Noteable = { updated_at: string; user_notes_count: number };

/**
 * 댓글 본문 캐시. 키: 서버·이슈/MR 경로·updated_at·user_notes_count.
 * 근거(GitLab 17.1·19.5 소스 app/models/note.rb): 댓글을 저장(작성·수정)하면 after_save touch_noteable이 이슈·MR의 updated_at을 바꾸고,
 * 삭제는 user_notes_count가 바뀐다. 단 이슈·MR의 touch는 ThrottledTouch로 직전 갱신 1분 안이면 건너뛰므로,
 * updated_at이 목록을 읽기 시작한 시각보다 NOTE_SETTLE_MS(서버 시계 차이 여유 포함) 넘게 지난 항목만 캐시한다
 * (그 뒤의 수정은 1분 제한에 걸리지 않아 반드시 updated_at이 바뀐다). 시스템 노트는 비교하지 않는다.
 * 이 대시보드가 댓글을 쓰면(appendNotes) 그 이슈·MR의 캐시를 바로 지운다
 */
const NOTE_SETTLE_MS = 10 * 60_000;
const NOTE_CACHE_MAX = 5000;
const noteCache = new Map<string, string[]>();
const notePrefix = (gl: GitLab, base: string) => `${gl.cacheId}|${base}|`;

async function noteBodies(gl: GitLab, base: string, n: Noteable, listedAt: number): Promise<string[]> {
  const key = `${notePrefix(gl, base)}${n.updated_at}|${n.user_notes_count}`;
  const hit = noteCache.get(key);
  if (hit) return hit;
  const bodies = (await userNotes(gl, base)).map((x) => x.body);
  if (listedAt - Date.parse(n.updated_at) > NOTE_SETTLE_MS) remember(noteCache, key, bodies, NOTE_CACHE_MAX);
  return bodies;
}

function forgetNotes(gl: GitLab, base: string) {
  const prefix = notePrefix(gl, base);
  for (const k of noteCache.keys()) if (k.startsWith(prefix)) noteCache.delete(k);
}

/**
 * 댓글 차이를 계산한다. 양쪽 모두 댓글이 없으면 API를 호출하지 않는다.
 * listedAt: 이슈·MR 목록을 읽기 시작한 시각(캐시 판정용)
 */
export async function planNotes(
  ctx: Ctx,
  originBase: string,
  destBase: string,
  origin: Noteable,
  dest: Noteable,
  listedAt: number,
): Promise<NotePlan> {
  if (origin.user_notes_count === 0 && dest.user_notes_count === 0) return { conflict: false };
  const [o, d] = await Promise.all([
    noteBodies(ctx.origin, originBase, origin, listedAt),
    noteBodies(ctx.dest, destBase, dest, listedAt),
  ]);
  const delta = noteDelta(o, d);
  if (delta.kind === "same") return { conflict: false };
  const change = { field: "댓글", from: `${o.length}개`, to: `${d.length}개` };
  return delta.kind === "append" ? { change, appendFrom: delta.from, conflict: false } : { change, conflict: true };
}

/** 원본 작성자 명의(sudo)로 시도하고, 권한이 없으면 토큰 사용자 명의로 다시 한다 */
/**
 * 방금 만든 항목의 기준선을 생성 응답으로 바로 남긴다. 쓰기 후 검증이 예외로 끝나도 다음 비교에서
 * 기준선 없음("대상이 더 최근에 수정됨") 거짓 충돌로 자동 동기화에서 빠지지 않게 한다. 검증이 성공하면 그 값으로 다시 덮인다.
 * itemKey: 만든 뒤 짝이 맞춰졌을 때의 항목 키. origin·dest: 비교(plan)의 snap과 같은 필드
 */
export function recordCreated(
  ctx: Ctx,
  kind: "issues" | "mrs",
  itemKey: string,
  origin: Record<string, unknown>,
  dest: Record<string, unknown>,
) {
  const [o, d] = ctx.direction === "forward" ? ["source", "target"] : ["target", "source"];
  setBaselines([[baselineKey(ctx.mapping, kind, itemKey), { [o]: hashSnap(origin), [d]: hashSnap(dest) }]]);
}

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
  try {
    for (const n of notes) {
      await asAuthor(ctx, n.author.username, (sudo) =>
        ctx.dest.post(`${destBase}/notes`, { body: n.body, created_at: n.created_at, internal: n.internal }, sudo),
      );
    }
  } finally {
    // 댓글 수가 바뀌어 키도 달라지지만, 쓴 범위는 바로 지운다(일부만 쓰고 실패해도)
    if (notes.length) forgetNotes(ctx.dest, destBase);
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
