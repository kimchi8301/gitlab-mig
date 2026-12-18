import { eachEntry, type Ctx, type Entry, type KindModule, type ProjectPair } from "../context";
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

/**
 * 번호(iid)를 지정해 만들지 못한 대상 프로젝트(서버 cacheId|프로젝트 id). 토큰 권한이 모자란 경우라
 * 같은 프로세스에서 다시 만들면 매번 다른 번호로 생겨 중복이 쌓이므로 더 만들지 않는다
 */
const iidLocked = new Set<string>();

/** 잘못된 번호로 만든 이슈를 지운다. 실패하면 결과 메시지에 붙일 안내를 돌려준다 */
async function discardIssue(ctx: Ctx, projectId: number, iid: number): Promise<string> {
  try {
    await ctx.dest.del(`/projects/${projectId}/issues/${iid}`);
    return "";
  } catch (e) {
    return ` (잘못된 번호로 만든 대상 #${iid}을 지우지 못함, 수동 삭제 필요: ${(e as Error).message})`;
  }
}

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
        const lockKey = `${ctx.dest.cacheId}|${projectId}`;
        if (iidLocked.has(lockKey)) {
          throw new Error("이 대상 프로젝트는 번호(iid)를 지정해 이슈를 만들 수 없어 중복을 막으려고 생성을 멈춤(토큰이 관리자·Owner인지 확인 후 서버 재시작)");
        }
        const create = (sudo?: string) =>
          ctx.dest.post<Issue>(
            `/projects/${projectId}/issues`,
            { ...body, iid: o.iid, created_at: o.created_at, issue_type: o.issue_type },
            sudo,
          );
        let viaSudo = false;
        let created = await asAuthor(ctx, o.author.username, (sudo) => {
          viaSudo = !!sudo;
          return create(sudo);
        });
        let action = "생성";
        // GitLab은 관리자·Owner가 아닌 사용자(sudo)가 보낸 iid·created_at을 버리고 새 번호를 준다.
        // 다른 번호로 남기면 다음 비교에서 원본 번호가 또 없어 매 회차 중복이 쌓이므로, 지우고 토큰(관리자) 명의로 다시 만든다
        if (created.iid !== o.iid && viaSudo) {
          action += await discardIssue(ctx, projectId, created.iid);
          created = await create();
          action += " (작성자 명의로는 번호를 지정할 수 없어 관리자 명의로 만듦)";
        }
        if (created.iid !== o.iid) {
          iidLocked.add(lockKey);
          throw new Error(`번호(iid)를 지정할 수 없어 #${created.iid}로 만들어짐${await discardIssue(ctx, projectId, created.iid) || " → 지움"}. 이 프로젝트의 이슈 생성을 멈춤`);
        }
        // iid를 원본과 같게 만들므로 짝의 항목 키는 그대로다
        recordCreated(ctx, "issues", item.key, fields(o), fields(created));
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
