import { createHash } from "node:crypto";
import type { Ctx } from "../context";
import { GitLabError } from "../gitlab";
import { scopedKind } from "./scoped";

/**
 * 프로젝트 배포 키(deploy keys). 공개키 지문(SHA256)으로 짝짓고 제목·push 허용만 비교한다.
 * 공식 API: https://docs.gitlab.com/api/deploy_keys/ (17.x·19.x 공통)
 */
export type DeployKey = {
  id: number;
  title: string;
  key: string;
  can_push: boolean;
  expires_at: string | null;
  fingerprint_sha256?: string | null;
};

/**
 * 공개키 본문("타입 base64 [주석]")에서 OpenSSH 형식 SHA256 지문을 계산한다(주석·공백 차이는 무시됨).
 * 본문을 해석할 수 없으면 GitLab이 준 지문, 그것도 없으면 본문 그대로를 키로 쓴다
 */
export function keyFingerprint(k: Pick<DeployKey, "key" | "fingerprint_sha256">): string {
  const blob = k.key.trim().split(/\s+/)[1];
  if (blob && /^[A-Za-z0-9+/]+={0,2}$/.test(blob)) {
    return `SHA256:${createHash("sha256").update(Buffer.from(blob, "base64")).digest("base64").replace(/=+$/, "")}`;
  }
  return k.fingerprint_sha256 ? `SHA256:${k.fingerprint_sha256.replace(/^SHA256:/, "")}` : k.key.trim();
}

export const isExpired = (k: Pick<DeployKey, "expires_at">, now = Date.now()) => !!k.expires_at && Date.parse(k.expires_at) <= now;

const deployKeyBody = (o: DeployKey) => ({ title: o.title, can_push: o.can_push });

/** GET /keys?fingerprint= 응답(관리자 전용). 배포 키면 deploy_keys_projects가 있다 */
type InstanceKey = { id: number; deploy_keys_projects?: unknown[] };

/**
 * 대상 프로젝트에 배포 키를 붙인다.
 * 1) POST /projects/:id/deploy_keys: 새 키를 만들거나, 토큰 사용자가 접근할 수 있는 같은 키가 인스턴스에 있으면 그 키를 연결한다
 * 2) 같은 공개키가 접근할 수 없는 다른 프로젝트에 있어 1)이 400이면 지문으로 키 id를 찾아 POST …/deploy_keys/:key_id/enable로 연결한다
 * 기존 키에 연결된 경우 제목·push 허용이 원본과 다를 수 있어 PUT으로 맞춘다
 */
async function attach(ctx: Ctx, base: string, o: DeployKey) {
  let id: number;
  let current: { title?: string; can_push?: boolean } = {};
  try {
    const created = await ctx.dest.post<DeployKey>(`${base}/deploy_keys`, {
      title: o.title,
      key: o.key,
      can_push: o.can_push,
      expires_at: o.expires_at ?? undefined,
    });
    id = created.id;
    current = created;
  } catch (e) {
    if (!(e instanceof GitLabError && e.status === 400)) throw e;
    const found = await ctx.dest.getOrNull<InstanceKey>("/keys", { fingerprint: keyFingerprint(o) });
    if (!found) throw e;
    if (!found.deploy_keys_projects) {
      throw new Error("대상 인스턴스에 같은 공개키가 사용자 SSH 키로 등록돼 있어 배포 키로 추가할 수 없음");
    }
    await ctx.dest.post(`${base}/deploy_keys/${found.id}/enable`);
    id = found.id;
  }
  if (current.title !== o.title || current.can_push !== o.can_push) {
    await ctx.dest.put(`${base}/deploy_keys/${id}`, deployKeyBody(o));
  }
}

export const deployKeys = scopedKind<DeployKey>({
  projectOnly: true,
  list: (gl, _type, base) => gl.getAll<DeployKey>(`${base}/deploy_keys`),
  keyOf: keyFingerprint,
  titleOf: (k) => `${k.title} (${keyFingerprint(k).slice(0, 19)}…)`,
  // 만료된 원본 키(대상에만 있으면 대상 키)는 비교·쓰기에서 뺀다
  ignore: (k) => isExpired(k),
  fields: (k) => ({ title: k.title, can_push: k.can_push }),
  // 원본은 유효한데 대상의 같은 키가 만료됐으면 제목·push 허용을 맞춰도 쓸 수 없다(만료일은 API로 바꿀 수 없음)
  blocker: async (_ctx, _o, d) => (d && isExpired(d) ? "대상 키가 만료됨: 대상에서 키를 지우고 다시 동기화" : undefined),
  create: (ctx, base, o) => attach(ctx, base, o),
  update: async (ctx, base, o, d) => {
    await ctx.dest.put(`${base}/deploy_keys/${d.id}`, deployKeyBody(o));
  },
});
