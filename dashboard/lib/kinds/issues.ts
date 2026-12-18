import { eachEntry, type Entry, type KindModule, type ProjectPair } from "../context";
import { fieldChanges, statusOf } from "../diff-core";
import { mapLimit } from "../gitlab";
import {
  appendNotes,
  asAuthor,
  destMilestoneId,
  destUserIds,
  planNotes,
  recordCreated,
  unsendableFields,
  usernames,
  type UserRef,
} from "./shared";

type Issue = {
  iid: number;
  title: string;
  description: string | null;
  state: string;
  labels: string[];
  assignees: UserRef[];
  milestone: { title: string } | null;
  confidential: boolean;
  due_date: string | null;
  user_notes_count: number;
  author: UserRef;
  created_at: string;
  updated_at: string;
  issue_type?: string;
};

type Payload = { pair: ProjectPair; origin?: Issue; dest?: Issue; appendFrom?: number };

const fields = (i: Issue) => ({
  title: i.title,
  description: i.description,
  state: i.state,
  labels: i.labels,
  assignees: usernames(i.assignees),
  milestone: i.milestone?.title,
  confidential: i.confidential,
  due_date: i.due_date,
});

export const issues: KindModule<Payload> = {
  async plan(ctx) {
    const { projects } = await ctx.scopes();
    const perProject = await mapLimit(
      projects.filter((p) => p.origin && (!ctx.focus || ctx.focus.has(p.rel))),
      4,
      async (pair) => {
        const list = (gl: typeof ctx.origin, id: number) =>
          gl.getAll<Issue>(`/projects/${id}/issues`, { scope: "all", order_by: "created_at", sort: "asc" });
        // 댓글 캐시 판정 기준 시각(lib/kinds/shared.ts noteBodies)
        const listedAt = Date.now();
        const [origin, dest] = await Promise.all([
          list(ctx.origin, pair.origin!.id),
          pair.dest ? list(ctx.dest, pair.dest.id) : [],
        ]);
        const destByIid = new Map(dest.map((d) => [d.iid, d]));
        const entries = await mapLimit(origin, 6, async (o): Promise<Entry<Payload>> => {
          const d = destByIid.get(o.iid);
          destByIid.delete(o.iid);
          const changes = d ? fieldChanges(fields(o), fields(d)) : [];
          const unsendable = d
            ? await unsendableFields(ctx, pair.dest!.id, changes, { assignees: o.assignees }, o.milestone?.title)
            : [];
          const fieldDiffs = changes.length - unsendable.length;
          let appendFrom: number | undefined;
          let note: string | undefined;
          if (!pair.dest) note = "대상에 프로젝트 없음: 소스 싱크 먼저";
          if (unsendable.length) note = `대상에 없는 사용자·마일스톤이라 보낼 수 없음 (${unsendable.join(", ")})`;
          if (d) {
            const base = (id: number) => `/projects/${id}/issues/${o.iid}`;
            const notes = await planNotes(ctx, base(pair.origin!.id), base(pair.dest!.id), o, d, listedAt);
            if (notes.change) changes.push(notes.change);
            appendFrom = notes.appendFrom;
            if (notes.conflict) note = "댓글 내용 불일치: 수동 확인";
          }
          const status = statusOf({ origin: o, dest: d }, changes);
          return {
            item: {
              key: `${pair.rel}::#${o.iid}`,
              scope: pair.rel,
              title: `#${o.iid} ${o.title}`,
              status,
              changes,
              // 댓글만 어긋났거나 보낼 수 없는 값만 다른 경우는 고칠 수 있는 것이 없다
              syncable: !!pair.dest && (!d || fieldDiffs > 0 || appendFrom !== undefined),
              note,
            },
            payload: { pair, origin: o, dest: d, appendFrom },
            snap: { origin: fields(o), dest: d && fields(d) },
            stamps: d && {
              originUpdated: o.updated_at,
              destUpdated: d.updated_at,
              originCreated: o.created_at,
              destCreated: d.created_at,
              titleDiffers: o.title !== d.title,
            },
          };
        });
        const extras = [...destByIid.values()].map((d): Entry<Payload> => ({
          item: {
            key: `${pair.rel}::dest#${d.iid}`,
            scope: pair.rel,
            title: `#${d.iid} ${d.title}`,
            status: "extra",
            changes: [],
            syncable: false,
          },
          payload: { pair, dest: d },
        }));
        return [...entries, ...extras];
      },
    );
    return perProject.flat();
  },

  apply(ctx, entries) {
    return eachEntry(entries, async ({ item, payload: p }) => {
      const o = p.origin!;
      const projectId = p.pair.dest!.id;
      const destBase = `/projects/${projectId}/issues/${o.iid}`;
      const originBase = `/projects/${p.pair.origin!.id}/issues/${o.iid}`;
      const body = {
        title: o.title,
        description: o.description ?? "",
        labels: o.labels.join(","),
        assignee_ids: await destUserIds(ctx, o.assignees),
        milestone_id: await destMilestoneId(ctx, projectId, o.milestone?.title),
        confidential: o.confidential,
        due_date: o.due_date ?? "",
      };
      if (!p.dest) {
        const created = await asAuthor(ctx, o.author.username, (sudo) =>
          ctx.dest.post<Issue>(
            `/projects/${projectId}/issues`,
            { ...body, iid: o.iid, created_at: o.created_at, issue_type: o.issue_type },
            sudo,
          ),
        );
        // iid를 원본과 같게 만들므로 짝의 항목 키는 그대로다
        recordCreated(ctx, "issues", item.key, fields(o), fields(created));
        let action = "생성";
        // 생성 뒤 닫기·댓글이 실패해도 성공으로 돌린다(기준선은 위에서 남겼다). 남은 상태·댓글 차이는 다음 실행에서 갱신으로 다시 쓴다
        try {
          if (o.state === "closed") await ctx.dest.put(destBase, { state_event: "close" });
          if (o.user_notes_count > 0) {
            const n = await appendNotes(ctx, originBase, destBase, 0);
            if (n) action += ` + 댓글 ${n}개`;
          }
        } catch (e) {
          action += ` (이후 단계 실패, 다음 실행에서 다시 시도: ${(e as Error).message})`;
        }
        return action;
      }
      const stateEvent = o.state === p.dest.state ? undefined : o.state === "closed" ? "close" : "reopen";
      await ctx.dest.put(destBase, { ...body, state_event: stateEvent });
      let action = "갱신";
      if (p.appendFrom !== undefined) {
        const n = await appendNotes(ctx, originBase, destBase, p.appendFrom);
        if (n) action += ` + 댓글 ${n}개`;
      }
      return action;
    });
  },
};
