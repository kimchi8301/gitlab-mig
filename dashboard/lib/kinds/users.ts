import { eachEntry, type KindModule } from "../context";
import { fieldChanges, pairByKey, statusOf } from "../diff-core";
import { GitLabError, mapLimit, type GitLab } from "../gitlab";

type Identity = { provider: string; extern_uid: string; saml_provider_id?: number | null };
type User = {
  id: number;
  username: string;
  name: string;
  email?: string;
  state: string;
  bot?: boolean;
  /** 관리자 토큰으로 조회할 때만 온다 */
  external?: boolean;
  identities?: Identity[];
};
type SshKey = { title: string; key: string; expires_at: string | null };
type Payload = { origin?: User; dest?: User; missingKeys: SshKey[] };

const SYSTEM_USERS = new Set(["root", "ghost"]);

async function humans(gl: GitLab) {
  const all = await gl.getAll<User>("/users", { exclude_internal: true, without_project_bots: true });
  return all.filter((u) => !u.bot && !SYSTEM_USERS.has(u.username));
}

// 키 본문에서 종류와 공개키만 비교한다(뒤의 주석은 무시)
const keyId = (k: SshKey) => k.key.trim().split(/\s+/).slice(0, 2).join(" ");

// SSH 키 조회는 사용자마다 한 번씩 불러야 하고 GitLab이 분당 120회로 제한한다(사용자가 많으면 비교가 분 단위로 걸린다).
// 화면을 다시 열거나 동기화 직후, 다음 자동 회차에서 같은 조회를 반복하지 않도록 10분 동안 결과를 재사용한다.
// 이 도구가 대상에 키를 넣으면 그 사용자 캐시만 지운다(apply). 서버에서 직접 바꾼 키는 최대 10분 늦게 보인다
const KEYS_TTL_MS = 10 * 60_000;
const keyStore = globalThis as typeof globalThis & { __dxUserKeys?: Map<string, { at: number; keys: Promise<SshKey[]> }> };
const keyCache = (keyStore.__dxUserKeys ??= new Map());

function keysOf(gl: GitLab, id: number): Promise<SshKey[]> {
  const cacheKey = `${gl.side}:${gl.url}:${id}`;
  const hit = keyCache.get(cacheKey);
  if (hit && Date.now() - hit.at < KEYS_TTL_MS) return hit.keys;
  const keys = gl.getAll<SshKey>(`/users/${id}/keys`);
  keyCache.set(cacheKey, { at: Date.now(), keys });
  // 실패한 조회는 남겨 두지 않는다
  keys.catch(() => keyCache.delete(cacheKey));
  return keys;
}

const forgetKeys = (gl: GitLab, id: number) => keyCache.delete(`${gl.side}:${gl.url}:${id}`);

/**
 * 인스턴스 단위 인증 연동(LDAP/AD, OmniAuth). LDAP은 provider가 `ldapmain` 같은 서버 ID, extern_uid가 DN이다.
 * 그룹 SAML·SCIM 연동은 대상 그룹의 설정에 묶여 있어 옮기지 않는다.
 */
const linked = (u: User) =>
  (u.identities ?? []).filter((i) => !i.saml_provider_id && !i.provider.startsWith("group_"));

// LDAP에서 비활성화된 사용자는 ldap_blocked 로 나온다. 대상에서는 차단(blocked)으로 맞추고,
// 대상에 LDAP이 연결되면 GitLab이 로그인·동기화 때 스스로 ldap_blocked 로 바꾼다.
const stateOf = (u: { state: string }) => (u.state === "ldap_blocked" ? "blocked" : u.state);

/** 대상에 만들 수 있는 원본 상태. 만든 뒤 차단·비활성화를 적용한다(banned·blocked_pending_approval 등은 만들지 않는다) */
const CREATABLE = new Set(["active", "blocked", "deactivated"]);

/**
 * 원본 상태로 맞추는 API 동작(순서대로 호출). 지원하지 않는 전환이면 null.
 * from은 대상의 실제 상태(ldap_blocked 그대로). 차단된 사용자는 바로 비활성화할 수 없어(403) 차단을 푼 뒤 비활성화한다
 */
export function stateAction(from: string, to: string): string[] | null {
  if (from === "ldap_blocked") return null;
  if (to === "blocked") return ["block"];
  if (to === "deactivated") return from === "blocked" ? ["unblock", "deactivate"] : ["deactivate"];
  if (to === "active") return from === "blocked" ? ["unblock"] : from === "deactivated" ? ["activate"] : null;
  return null;
}

/** 만료일이 지난 SSH 키. GitLab이 만료된 키 등록을 거부하므로 비교·쓰기에서 뺀다 */
const expired = (k: SshKey, now: number) => !!k.expires_at && Date.parse(k.expires_at) <= now;

/**
 * 만들기가 409(이메일·username 사용 중)로 거부됐을 때 대상에서 그 값을 쓰는 사용자를 찾는다.
 * 비교 목록은 기본 이메일로만 짝짓으므로, 보조 이메일로 쓰이거나 목록에서 뺀 사용자(봇·root 등)가 가진 경우다
 */
async function takenBy(gl: GitLab, o: User): Promise<string> {
  const [byEmail, byName] = await Promise.all([
    o.email ? gl.get<User[]>("/users", { search: o.email }) : Promise.resolve([]),
    gl.get<User[]>("/users", { username: o.username }),
  ]);
  const who = [...new Map([...byEmail, ...byName].map((u) => [u.id, u])).values()];
  if (!who.length) return "대상에서 이 이메일을 쓰는 사용자를 찾지 못함(보조 이메일일 수 있음) → 대상 관리자 화면에서 이메일로 검색 필요";
  return `대상 사용자 ${who.map((u) => `${u.username}(id ${u.id}, ${u.state}, 기본 이메일 ${u.email ?? "미노출"})`).join(", ")}가 이미 사용 중 → 같은 사람이면 대상 계정의 기본 이메일을 원본과 맞추고, 다른 사람이면 한쪽 이메일을 정리 필요`;
}

/** 이 이메일을 보조 이메일로 가진 대상 계정. 검색은 보조 이메일까지 찾지만 부분 일치가 섞일 수 있어 계정의 이메일 목록으로 다시 확인한다 */
async function secondaryOwner(gl: GitLab, email: string): Promise<User | undefined> {
  const want = email.toLowerCase();
  const found = await gl.get<User[]>("/users", { search: email });
  for (const u of found) {
    if (u.email?.toLowerCase() === want) continue;
    const emails = await gl.get<{ email: string }[]>(`/users/${u.id}/emails`);
    if (emails.some((e) => e.email.toLowerCase() === want)) return u;
  }
  return undefined;
}

export const users: KindModule<Payload> = {
  async plan(ctx) {
    const [origin, dest] = await Promise.all([humans(ctx.origin), humans(ctx.dest)]);
    const keyOf = (u: User) => (u.email || u.username).toLowerCase();
    const fields = (u: User) => ({
      username: u.username,
      name: u.name,
      state: stateOf(u),
      "외부 사용자": !!u.external,
      ...Object.fromEntries(linked(u).map((i) => [`인증 연동(${i.provider})`, i.extern_uid])),
    });
    return mapLimit(pairByKey(origin, dest, keyOf), 8, async (p) => {
      const changes = p.origin && p.dest ? fieldChanges(fields(p.origin), fields(p.dest)) : [];
      let missingKeys: SshKey[] = [];
      if (p.origin) {
        // 양쪽은 서로 다른 서버라 함께 읽는다
        const [allKeys, dKeys] = await Promise.all([keysOf(ctx.origin, p.origin.id), p.dest ? keysOf(ctx.dest, p.dest.id) : []]);
        const now = Date.now();
        const oKeys = allKeys.filter((k) => !expired(k, now));
        const have = new Set(dKeys.map(keyId));
        missingKeys = oKeys.filter((k) => !have.has(keyId(k)));
        if (p.dest && missingKeys.length) {
          changes.push({ field: "SSH 키", from: `${oKeys.length}개`, to: `${dKeys.length}개 (누락 ${missingKeys.length})` });
        }
      }
      const status = statusOf(p, changes);
      const badState =
        p.origin && p.dest && stateOf(p.origin) !== stateOf(p.dest) && !stateAction(p.dest.state, stateOf(p.origin))
          ? `상태 전환 미지원: ${p.dest.state} → ${p.origin.state}` +
            (p.dest.state === "ldap_blocked" ? " (LDAP에서 사용자를 다시 활성화하면 풀린다)" : "")
          : p.origin && !p.dest && !CREATABLE.has(stateOf(p.origin))
            ? `원본 상태(${p.origin.state})로는 대상에 만들 수 없음: 활성 계정이 생기지 않게 건너뜀`
            : undefined;
      // 원본 기본 이메일을 대상의 다른 계정이 보조 이메일로 갖고 있으면 새로 만들지 않는다(GitLab이 409로 거부하고, 같은 사람일 수 있음)
      const owner = status === "missing" && p.origin?.email ? await secondaryOwner(ctx.dest, p.origin.email) : undefined;
      const secondary = owner && `대상 계정 ${owner.username}(id ${owner.id})의 보조 이메일로 쓰임 → 새로 만들지 않음. 같은 사람이면 그대로 두고, 다른 사람이면 대상에서 보조 이메일을 정리한 뒤 다시 비교`;
      const links = p.origin ? linked(p.origin).length : 0;
      const extras = [
        status === "missing" && missingKeys.length ? `SSH 키 ${missingKeys.length}개 포함` : "",
        status === "missing" && links ? `인증 연동 ${links}개 포함` : "",
      ].filter(Boolean);
      const u = (p.origin ?? p.dest)!;
      return {
        item: {
          key: `user:${p.key}`,
          scope: "",
          title: `${u.username} <${u.email ?? "이메일 미노출"}>`,
          status,
          changes,
          syncable: status !== "extra" && !badState && !secondary,
          note: badState ?? secondary ?? (extras.join(", ") || undefined),
        },
        payload: { origin: p.origin, dest: p.dest, missingKeys },
        snap: p.origin && { origin: fields(p.origin), dest: p.dest && fields(p.dest) },
      };
    });
  },
  apply(ctx, entries) {
    return eachEntry(entries, async ({ payload: p }) => {
      const o = p.origin!;
      const want = linked(o);
      const have = new Map(p.dest ? linked(p.dest).map((i) => [i.provider, i.extern_uid]) : []);
      let id = p.dest?.id;
      // 대상의 실제 상태(ldap_blocked 그대로). 비교는 stateOf로 한다
      let destState = p.dest ? p.dest.state : "active";
      if (!p.dest) {
        // 비밀번호는 서버가 임의로 만든다. LDAP 연동 사용자는 LDAP으로, 그 외에는 '비밀번호 찾기'로 로그인한다.
        const created = await ctx.dest
          .post<User>("/users", {
          email: o.email,
          username: o.username,
          name: o.name,
          external: !!o.external,
          force_random_password: true,
          skip_confirmation: true,
          // 만들 때는 연동을 하나만 받는다. 나머지는 아래에서 붙인다
          ...(want[0] && { provider: want[0].provider, extern_uid: want[0].extern_uid }),
          })
          .catch(async (e) => {
            throw e instanceof GitLabError && e.status === 409 ? new GitLabError(e.side, 409, `${e.message} — ${await takenBy(ctx.dest, o)}`) : e;
          });
        id = created.id;
        destState = created.state;
        if (want[0]) have.set(want[0].provider, want[0].extern_uid);
      } else if (o.username !== p.dest.username || o.name !== p.dest.name || !!o.external !== !!p.dest.external) {
        await ctx.dest.put(`/users/${id}`, { username: o.username, name: o.name, external: !!o.external });
      }
      // 같은 provider는 값이 바뀌고, 다른 provider는 추가된다 (대상에만 있는 연동은 지우지 않는다)
      const changed = want.filter((i) => have.get(i.provider) !== i.extern_uid);
      for (const i of changed) {
        await ctx.dest.put(`/users/${id}`, { provider: i.provider, extern_uid: i.extern_uid });
      }
      if (stateOf(o) !== stateOf({ state: destState })) {
        for (const action of stateAction(destState, stateOf(o)) ?? []) await ctx.dest.post(`/users/${id}/${action}`);
      }
      try {
        for (const k of p.missingKeys) {
          await ctx.dest.post(`/users/${id}/keys`, { title: k.title, key: k.key, expires_at: k.expires_at ?? undefined });
        }
      } finally {
        // 넣은 뒤에 지운다(넣는 도중 다른 비교가 옛 목록을 다시 캐시하지 않게). 일부만 넣고 실패해도 지운다
        if (p.missingKeys.length) forgetKeys(ctx.dest, id!);
      }
      const keys = p.missingKeys.length ? ` + SSH 키 ${p.missingKeys.length}개` : "";
      const ids = (p.dest ? changed : want).length;
      return (p.dest ? "갱신" : "생성") + keys + (ids ? ` + 인증 연동 ${ids}개` : "");
    });
  },
};
