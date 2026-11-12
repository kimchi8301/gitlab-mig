import { eachEntry, type GroupPair, type KindModule } from "../context";
import { fieldChanges, statusOf } from "../diff-core";

const depth = (rel: string) => (rel ? rel.split("/").length : 0);

export const groups: KindModule<GroupPair> = {
  async plan(ctx) {
    const { groups } = await ctx.scopes();
    return [...groups]
      .sort((a, b) => depth(a.rel) - depth(b.rel) || a.rel.localeCompare(b.rel))
      .map((pair) => {
        // 루트 그룹은 매핑으로 경로가 다를 수 있어 이름은 비교하지 않는다
        const fields = (g: NonNullable<GroupPair["origin"]>) => ({
          ...(pair.rel ? { name: g.name } : {}),
          description: g.description,
          visibility: g.visibility,
        });
        const changes = pair.origin && pair.dest ? fieldChanges(fields(pair.origin), fields(pair.dest)) : [];
        const status = statusOf(pair, changes);
        return {
          item: {
            key: `group:${pair.rel}`,
            scope: "",
            title: pair.rel || "(루트 그룹)",
            status,
            changes,
            syncable: status !== "extra",
          },
          payload: pair,
          snap: pair.origin && { origin: fields(pair.origin), dest: pair.dest && fields(pair.dest) },
        };
      });
  },
  apply(ctx, entries) {
    return eachEntry(entries, async ({ payload: pair }) => {
      if (!pair.dest) {
        await ctx.ensureDestGroup(pair.rel);
        return "생성";
      }
      const o = pair.origin!;
      await ctx.dest.put(`/groups/${pair.dest.id}`, {
        name: pair.rel ? o.name : undefined,
        description: o.description ?? "",
        visibility: o.visibility,
      });
      return "갱신";
    });
  },
};
