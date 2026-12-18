import { baselineKey, getBaseline } from "../baseline";
import { hashSnap } from "../conflict";
import { eachEntry, type Entry, type KindModule, type ProjectPair } from "../context";
import { fieldChanges, matchMrs } from "../diff-core";
import { mapLimit, type GitLab } from "../gitlab";
import {
  appendNotes,
  asAuthor,
  destMilestoneId,
  destUserIds,
  planNotes,
  unsendableFields,
  usernames,
  type UserRef,
} from "./shared";

type Mr = {
  iid: number;
  title: string;
  description: string | null;
  state: string; // opened | closed | merged | locked
  labels: string[];
  assignees: UserRef[];
  reviewers?: UserRef[];
  milestone: { title: string } | null;
  source_branch: string;
  target_branch: string;
  source_project_id: number;
  target_project_id: number;
  user_notes_count: number;
  author: UserRef;
  created_at: string;
  updated_at: string;
};

type Payload = { pair: ProjectPair; origin?: Mr; dest?: Mr; appendFrom?: number; stateEvent?: "close" | "reopen" };

const fields = (m: Mr) => ({
  title: m.title,
  description: m.description,
  labels: m.labels,
  assignees: usernames(m.assignees),
  reviewers: usernames(m.reviewers),
  milestone: m.milestone?.title,
});

const listMrs = (gl: GitLab, id: number) =>
  gl.getAll<Mr>(`/projects/${id}/merge_requests`, { scope: "all", state: "all", order_by: "created_at", sort: "asc" });

function stateEventFor(origin: string, dest: string): "close" | "reopen" | undefined {
  if (origin === "closed" && dest === "opened") return "close";
  if (origin === "opened" && dest === "closed") return "reopen";
  return undefined;
}

export const mrs: KindModule<Payload> = {
  async plan(ctx) {
    const { projects } = await ctx.scopes();
    const perProject = await mapLimit(
      projects.filter((p) => p.origin && (!ctx.focus || ctx.focus.has(p.rel))),
      4,
      async (pair) => {
        // 댓글 캐시 판정 기준 시각(lib/kinds/shared.ts noteBodies)
        const listedAt = Date.now();
        const [origin, dest] = await Promise.all([
          listMrs(ctx.origin, pair.origin!.id),
          pair.dest ? listMrs(ctx.dest, pair.dest.id) : [],
        ]);
        // 원본 제목이 바뀌어 iid·제목으로 못 맞춘 MR은, 마지막으로 맞춘 때(기준선)의 대상 제목이 지금 대상 제목과 같으면 같은 MR로 본다.
        const destSide = ctx.direction === "forward" ? "target" : "source";
        const knownPair = (o: Mr, d: Mr) => {
          const prev = getBaseline(baselineKey(ctx.mapping, "mrs", `${pair.rel}::!${o.iid}`))?.[destSide]?.title;
          return !!prev && prev === hashSnap({ title: d.title }).title;
        };
        const { pairs, extras } = matchMrs(origin, dest, knownPair);
        // 브랜치 목록 API는 캐시로 늦게 갱신될 수 있어 브랜치를 하나씩 직접 조회한다
        const destHasBranch = async (name: string) =>
          !!(await ctx.dest.getOrNull(`/projects/${pair.dest!.id}/repository/branches/${encodeURIComponent(name)}`));
        const entries = await mapLimit(pairs, 6, async ([o, d]): Promise<Entry<Payload>> => {
          const item = { key: `${pair.rel}::!${o.iid}`, scope: pair.rel, title: `!${o.iid} ${o.title}` };
          if (!d) {
            let note: string | undefined;
            if (!pair.dest) note = "대상에 프로젝트 없음: 소스 싱크 먼저";
            else if (o.state === "merged" || o.state === "locked") note = "병합된 MR은 API로 만들 수 없음: docs/migration-scripts/gitlab/merged-mr 스크립트로 옮김";
            else if (o.source_project_id !== o.target_project_id) note = "포크에서 온 MR: 수동 처리";
            else if (!(await destHasBranch(o.source_branch)) || !(await destHasBranch(o.target_branch)))
              note = "대상에 브랜치 없음: 소스 싱크 먼저";
            return {
              item: { ...item, status: "missing", changes: [], syncable: !note, note },
              payload: { pair, origin: o },
            };
          }
          const changes = fieldChanges(fields(o), fields(d));
          const unsendable = await unsendableFields(
            ctx,
            pair.dest!.id,
            changes,
            { assignees: o.assignees, reviewers: o.reviewers ?? [] },
            o.milestone?.title,
          );
          // 보낼 수 없는 값만 다르면 써도 차이가 남으므로 동기화 대상으로 세지 않는다
          let fixable = changes.length > unsendable.length;
          let note = unsendable.length ? `대상에 없는 사용자·마일스톤이라 보낼 수 없음 (${unsendable.join(", ")})` : undefined;
          let stateEvent: Payload["stateEvent"];
          if (o.state !== d.state) {
            changes.push({ field: "state", from: o.state, to: d.state });
            stateEvent = stateEventFor(o.state, d.state);
            if (stateEvent) fixable = true;
            else note = "병합 상태는 소스 싱크 후 GitLab이 자동 반영";
          }
          const base = (id: number, iid: number) => `/projects/${id}/merge_requests/${iid}`;
          const notes = await planNotes(
            ctx,
            base(pair.origin!.id, o.iid),
            base(pair.dest!.id, d.iid),
            o,
            d,
            listedAt,
          );
          if (notes.change) changes.push(notes.change);
          if (notes.appendFrom !== undefined) fixable = true;
          if (notes.conflict) note = "댓글 내용 불일치: 수동 확인";
          return {
            item: { ...item, status: changes.length ? "different" : "same", changes, syncable: fixable, note },
            payload: { pair, origin: o, dest: d, appendFrom: notes.appendFrom, stateEvent },
            snap: { origin: { ...fields(o), state: o.state }, dest: { ...fields(d), state: d.state } },
            stamps: {
              originUpdated: o.updated_at,
              destUpdated: d.updated_at,
              originCreated: o.created_at,
              destCreated: d.created_at,
              titleDiffers: o.title !== d.title,
            },
          };
        });
        const extraEntries = extras.map((d): Entry<Payload> => ({
          item: {
            key: `${pair.rel}::dest!${d.iid}`,
            scope: pair.rel,
            title: `!${d.iid} ${d.title}`,
            status: "extra",
            changes: [],
            syncable: false,
          },
          payload: { pair, dest: d },
        }));
        return [...entries, ...extraEntries];
      },
    );
    return perProject.flat();
  },

  apply(ctx, entries) {
    return eachEntry(entries, async ({ payload: p }) => {
      const o = p.origin!;
      const projectId = p.pair.dest!.id;
      const list = `/projects/${projectId}/merge_requests`;
      const originBase = `/projects/${p.pair.origin!.id}/merge_requests/${o.iid}`;
      const body = {
        title: o.title,
        description: o.description ?? "",
        labels: o.labels.join(","),
        assignee_ids: await destUserIds(ctx, o.assignees),
        reviewer_ids: await destUserIds(ctx, o.reviewers ?? []),
        milestone_id: await destMilestoneId(ctx, projectId, o.milestone?.title),
      };
      if (!p.dest) {
        const created = await asAuthor(ctx, o.author.username, (sudo) =>
          ctx.dest.post<Mr>(list, { ...body, source_branch: o.source_branch, target_branch: o.target_branch }, sudo),
        );
        const destIid = created.iid;
        let action = destIid === o.iid ? "생성" : `생성 (대상 번호 !${destIid})`;
        // 생성 뒤 닫기·댓글이 실패해도 성공으로 돌려 기준선을 남긴다(실패로 두면 다음 비교에서 거짓 충돌로 자동 동기화에서 빠진다).
        // 남은 상태·댓글 차이는 다음 실행에서 갱신으로 다시 쓴다
        try {
          if (o.state === "closed") await ctx.dest.put(`${list}/${destIid}`, { state_event: "close" });
          if (o.user_notes_count > 0) {
            const n = await appendNotes(ctx, originBase, `${list}/${destIid}`, 0);
            if (n) action += ` + 댓글 ${n}개`;
          }
        } catch (e) {
          action += ` (이후 단계 실패, 다음 실행에서 다시 시도: ${(e as Error).message})`;
        }
        return action;
      }
      const destIid = p.dest.iid;
      await ctx.dest.put(`${list}/${destIid}`, { ...body, state_event: p.stateEvent });
      let action = "갱신";
      if (p.appendFrom !== undefined) {
        const n = await appendNotes(ctx, originBase, `${list}/${destIid}`, p.appendFrom);
        if (n) action += ` + 댓글 ${n}개`;
      }
      return action;
    });
  },
};
