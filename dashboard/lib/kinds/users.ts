import { eachEntry, type KindModule } from "../context";
import { fieldChanges, pairByKey, statusOf } from "../diff-core";
import { mapLimit, type GitLab } from "../gitlab";

type User = { id: number; username: string; name: string; email?: string; state: string; bot?: boolean };
type SshKey = { title: string; key: string; expires_at: string | null };
type Payload = { origin?: User; dest?: User; missingKeys: SshKey[] };

const SYSTEM_USERS = new Set(["root", "ghost"]);

async function humans(gl: GitLab) {
  const all = await gl.getAll<User>("/users", { exclude_internal: true, without_project_bots: true });
  return all.filter((u) => !u.bot && !SYSTEM_USERS.has(u.username));
}

// 키 본문에서 종류와 공개키만 비교한다(뒤의 주석은 무시)
const keyId = (k: SshKey) => k.key.trim().split(/\s+/).slice(0, 2).join(" ");
const keysOf = (gl: GitLab, id: number) => gl.getAll<SshKey>(`/users/${id}/keys`);

/** 원본 상태로 맞추는 API 동작. 지원하지 않는 전환이면 null */
function stateAction(from: string, to: string): string | null {
  if (to === "blocked") return "block";
  if (to === "deactivated") return "deactivate";
  if (to === "active") return from === "blocked" ? "unblock" : from === "deactivated" ? "activate" : null;
  return null;
}

export const users: KindModule<Payload> = {
  async plan(ctx) {
    const [origin, dest] = await Promise.all([humans(ctx.origin), humans(ctx.dest)]);
    const keyOf = (u: User) => (u.email || u.username).toLowerCase();
    const fields = (u: User) => ({ username: u.username, name: u.name, state: u.state });
    return mapLimit(pairByKey(origin, dest, keyOf), 8, async (p) => {
      const changes = p.origin && p.dest ? fieldChanges(fields(p.origin), fields(p.dest)) : [];
      let missingKeys: SshKey[] = [];
      if (p.origin) {
        const oKeys = await keysOf(ctx.origin, p.origin.id);
        const dKeys = p.dest ? await keysOf(ctx.dest, p.dest.id) : [];
        const have = new Set(dKeys.map(keyId));
        missingKeys = oKeys.filter((k) => !have.has(keyId(k)));
        if (p.dest && missingKeys.length) {
          changes.push({ field: "SSH 키", from: `${oKeys.length}개`, to: `${dKeys.length}개 (누락 ${missingKeys.length})` });
        }
      }
      const status = statusOf(p, changes);
      const badState =
        p.origin && p.dest && p.origin.state !== p.dest.state && !stateAction(p.dest.state, p.origin.state)
          ? `상태 전환 미지원: ${p.dest.state} → ${p.origin.state}`
          : undefined;
      const u = (p.origin ?? p.dest)!;
      return {
        item: {
          key: `user:${p.key}`,
          scope: "",
          title: `${u.username} <${u.email ?? "이메일 미노출"}>`,
          status,
          changes,
          syncable: status !== "extra" && !badState,
          note: badState ?? (status === "missing" && missingKeys.length ? `SSH 키 ${missingKeys.length}개 포함` : undefined),
        },
        payload: { origin: p.origin, dest: p.dest, missingKeys },
        snap: p.origin && { origin: fields(p.origin), dest: p.dest && fields(p.dest) },
      };
    });
  },
  apply(ctx, entries) {
    return eachEntry(entries, async ({ payload: p }) => {
      const o = p.origin!;
      let id = p.dest?.id;
      let destState = p.dest?.state ?? "active";
      if (!p.dest) {
        // 비밀번호는 서버가 임의로 만든다. 사용자는 '비밀번호 찾기'로 재설정한다.
        const created = await ctx.dest.post<User>("/users", {
          email: o.email,
          username: o.username,
          name: o.name,
          force_random_password: true,
          skip_confirmation: true,
        });
        id = created.id;
        destState = created.state;
      } else if (o.username !== p.dest.username || o.name !== p.dest.name) {
        await ctx.dest.put(`/users/${id}`, { username: o.username, name: o.name });
      }
      if (o.state !== destState) {
        const action = stateAction(destState, o.state);
        if (action) await ctx.dest.post(`/users/${id}/${action}`);
      }
      for (const k of p.missingKeys) {
        await ctx.dest.post(`/users/${id}/keys`, { title: k.title, key: k.key, expires_at: k.expires_at ?? undefined });
      }
      const keys = p.missingKeys.length ? ` + SSH 키 ${p.missingKeys.length}개` : "";
      return (p.dest ? "갱신" : "생성") + keys;
    });
  },
};
