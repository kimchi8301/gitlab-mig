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
  recordCreated,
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
  /** 소스 브랜치 끝(head)·병합·squash 커밋 */
  sha?: string | null;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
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

// 기준선 스냅숏 필드(비교의 snap과 생성 직후 기준선이 같은 형식을 쓴다)
const snapOf = (m: Mr) => ({ ...fields(m), state: m.state });

const sig = (m: Mr) => `${m.source_branch}\n${m.target_branch}`;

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
        // 항목 키(= 기준선 키)는 방향과 무관하게 source 쪽 iid로 짓는다. API로 만든 MR은 iid를 정할 수 없어
        // 원본 쪽 iid로 지으면 정방향·역방향이 서로 다른 짝의 기준선을 읽는다. 역방향에서 source에 짝이 없는 MR은 target iid로 따로 짓는다
        const forward = ctx.direction === "forward";
        const keyOf = (o: Mr, d?: Mr) => {
          const src = forward ? o : d;
          return src ? `${pair.rel}::!${src.iid}` : `${pair.rel}::target!${o.iid}`;
        };
        // 원본 제목이 바뀌어 iid·제목으로 못 맞춘 MR은, 마지막으로 맞춘 때(기준선)의 대상 제목이 지금 대상 제목과 같으면 같은 MR로 본다.
        // 역방향은 기준선이 대상(source) MR 쪽에 묶여 "그 MR이 마지막으로 맞춘 뒤 그대로"까지만 알 수 있으므로,
        // 같은 브랜치에 짝 없는 원본 MR이 둘 이상이면 어느 것이 옛 짝인지 몰라 맞추지 않는다
        const destSide = forward ? "target" : "source";
        const loose = new Map<string, number>();
        if (!forward) {
          for (const [o, d] of matchMrs(origin, dest).pairs) if (!d) loose.set(sig(o), (loose.get(sig(o)) ?? 0) + 1);
        }
        const knownPair = (o: Mr, d: Mr) => {
          if ((loose.get(sig(o)) ?? 0) > 1) return false;
          const prev = getBaseline(baselineKey(ctx.mapping, "mrs", keyOf(o, d)))?.[destSide]?.title;
          return !!prev && prev === hashSnap({ title: d.title }).title;
        };
        const { pairs, extras } = matchMrs(origin, dest, knownPair);
        // 브랜치는 하나씩 검색 쿼리로 찾고 이름이 정확히 같은지 본다.
        // 경로에 이름(/ 는 %2F)을 넣으면 앞단 프록시가 %2F를 풀거나 302로 돌려보내 있는 브랜치도 "없음"이 되는 서버가 있다
        const hasBranch = async (client: typeof ctx.dest, id: number, name: string) =>
          (await client.getAll<{ name: string }>(`/projects/${id}/repository/branches`, { search: `^${name}` })).some((b) => b.name === name);
        const destHasBranch = (name: string) => hasBranch(ctx.dest, pair.dest!.id, name);
        // 병합 결과 커밋(병합 → squash → fast-forward면 head)이 원본의 어느 브랜치·태그에도 없으면 병합 내용이 이력에서 사라진 MR이다
        // (대상 브랜치 삭제·force push). 커밋은 MR 전용 ref로 서버에 남아 있을 수 있어 존재가 아니라 브랜치·태그 포함 여부로 본다
        const mergedGoneAtOrigin = async (o: Mr) => {
          const sha = o.merge_commit_sha || o.squash_commit_sha || o.sha;
          if (!sha) return false;
          const refs = await ctx.origin.getOrNull<unknown[]>(`/projects/${pair.origin!.id}/repository/commits/${sha}/refs`, { type: "all" });
          return !refs?.length;
        };
        const entries = await mapLimit(pairs, 6, async ([o, d]): Promise<Entry<Payload>> => {
          const item = { key: keyOf(o, d), scope: pair.rel, title: `!${o.iid} ${o.title}` };
          if (!d) {
            let note: string | undefined;
            if (!pair.dest) note = "대상에 프로젝트 없음: 소스 싱크 먼저";
            else if (o.state === "merged" || o.state === "locked") {
              note = (await mergedGoneAtOrigin(o))
                ? "불필요(원본 브랜치에 커밋 없음): 병합 커밋이 원본의 어느 브랜치·태그에도 없음(대상 브랜치 삭제·force push). 기록만 필요하면 merged-mr 스크립트로 옮김"
                : "병합된 MR은 API로 만들 수 없음: docs/migration-scripts/gitlab/merged-mr 스크립트로 옮김";
            }
            else if (o.source_project_id !== o.target_project_id) note = "포크에서 온 MR: 수동 처리";
            else {
              const lacking = [];
              for (const b of [o.source_branch, o.target_branch]) if (!(await destHasBranch(b))) lacking.push(b);
              if (lacking.length) {
                // 원본에서도 지운 브랜치면 소스 싱크로는 생기지 않는다(GitLab은 소스 브랜치 없는 MR을 API로 만들 수 없음)
                const goneAtOrigin = [];
                for (const b of lacking) if (!(await hasBranch(ctx.origin, pair.origin!.id, b))) goneAtOrigin.push(b);
                note = goneAtOrigin.length
                  ? `불필요(원본에 브랜치 없음): ${goneAtOrigin.join(", ")} 브랜치가 원본에서 지워져 옮길 수 없고 옮길 필요도 없음`
                  : `대상에 브랜치 없음(${lacking.join(", ")}): 소스 싱크 먼저`;
              }
            }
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
            snap: { origin: snapOf(o), dest: snapOf(d) },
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
        // 만든 뒤의 짝 키는 source 쪽 iid(역방향이면 방금 만든 MR)다(plan의 keyOf)
        recordCreated(ctx, "mrs", `${p.pair.rel}::!${ctx.direction === "forward" ? o.iid : destIid}`, snapOf(o), snapOf(created));
        let action = destIid === o.iid ? "생성" : `생성 (대상 번호 !${destIid})`;
        // 생성 뒤 닫기·댓글이 실패해도 성공으로 돌린다(기준선은 위에서 남겼다). 남은 상태·댓글 차이는 다음 실행에서 갱신으로 다시 쓴다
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
