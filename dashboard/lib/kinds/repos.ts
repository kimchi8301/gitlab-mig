import { joinPath, STOPPED, type Ctx, type Entry, type KindModule, type ProjectInfo, type ProjectPair } from "../context";
import { isStopped, reportRun } from "../lanes";
import { isSelectable, pairByKey, refRelation } from "../diff-core";
import { diagnoseLfs, fetchCommits, fetchOrigin, initOriginCache, lfsHrefRewrite, localRefs, lsRemote, MR_CACHE_PREFIX, pushLfs, pushRefs, cacheFreeBytes, clearOriginCaches, diskShortage, removeOriginCache, syncLfs, usesLfs, type LfsRemote } from "../git";
import { GitLabError, mapLimit, remember, type GitLab } from "../gitlab";
import { dlog } from "../debug-log";
import type { DiffItem, SyncResult } from "../types";

/** mr: MR 하나에서 대상에 없는 커밋들(name은 iid). 대상에는 보관 태그로 올린다 */
type RefKind = "branch" | "tag" | "mr";
type Ref = { kind: RefKind; name: string; sha: string; peeled?: string };
/** MR 커밋 하나. role: head·merge·squash·base·start(merged-mr 스크립트가 대상에 있는지 보는 커밋). destSha: 대상 보관 태그가 다른 커밋을 가리킬 때 그 SHA */
type MrCommit = { role: string; sha: string; destSha?: string };
/** ref가 없으면 프로젝트 전체(생성 + 모든 브랜치·태그) */
type Payload = {
  pair: ProjectPair;
  /** destSha: 비교할 때 본 대상 커밋. 강제 push는 대상이 그대로일 때만 한다 */
  ref?: { kind: RefKind; name: string; force: boolean; destSha?: string; remove?: boolean; commits?: MrCommit[] };
  refCount?: number;
  /** 원본 저장소 크기(바이트). 쓰기는 작은 프로젝트부터 한다. 쓸 항목이 있는 프로젝트만 읽는다 */
  size?: number;
  /** 원본 LFS 객체 크기(바이트). size와 같은 응답에서 읽어 쓰기 단계의 LFS 판정에 다시 쓴다 */
  lfsSize?: number;
};

const short = (sha: string) => sha.slice(0, 10);
const STOP_MSG = "동기화 스위치를 꺼 쓰는 도중 중지함";
const fullRef = (kind: RefKind, name: string) => `refs/${kind === "branch" ? "heads" : "tags"}/${name}`;
const KIND_LABEL: Record<RefKind, string> = { branch: "브랜치", tag: "태그", mr: "MR 커밋" };
/**
 * MR 커밋을 올릴 대상 태그 접두어(mr-archive/<iid>/<role>). GitLab은 refs/merge-requests/*를 읽기 전용(hidden ref)으로 두어 push를 거부하고,
 * heads·tags 밖의 이름(refs/archive/… 등)은 화면·기본 clone·보호 규칙에서 보이지 않아 태그로 둔다
 */
const ARCHIVE_TAG = "mr-archive/";
const isArchiveTag = (r: Ref) => r.kind === "tag" && r.name.startsWith(ARCHIVE_TAG);
const archiveRef = (iid: string, role: string) => `refs/tags/${ARCHIVE_TAG}${iid}/${role}`;
const mrCacheRef = (iid: string, role: string) => `${MR_CACHE_PREFIX}${iid}/${role}`;

const lfsRejected = (r: { ok: boolean; summary: string }) => !r.ok && /LFS objects are missing/i.test(r.summary);

/**
 * LFS 전송에 쓸 원격. GitLab이 알려 주는 저장소 주소(http_url_to_repo, external_url 기준)가 연결 설정 주소와 다르면
 * LFS href를 연결 설정 주소로 바꿔 보내게 한다(이관 중 external_url을 컷오버 도메인으로 둔 경우)
 */
async function lfsRemote(gl: GitLab, id: number, push: boolean): Promise<LfsRemote> {
  // 경로(%2F 인코딩)로 조회하면 앞단 프록시가 경로를 풀어 302로 돌려보내는 서버가 있어 숫자 id로 조회한다
  const p = await gl.get<{ path_with_namespace: string; http_url_to_repo?: string }>(`/projects/${id}`);
  const path = p.path_with_namespace;
  const suffix = `${path}.git`;
  const base = gl.gitUrl(path).slice(0, -suffix.length);
  const external = p.http_url_to_repo?.endsWith(suffix) ? p.http_url_to_repo.slice(0, -suffix.length) : undefined;
  const rewrite = lfsHrefRewrite(base, external, push);
  if (rewrite.length) dlog("lfs.href-rewrite", { project: path, from: external, to: base });
  return { url: gl.gitUrl(path), auth: gl.gitAuthEnv(), rewrite };
}
const LFS_MISSING_HINT =
  "LFS 전송은 오류 없이 끝났는데도 대상이 거부함: data/logs/debug.log의 lfs fetch·push 줄에서 받은·올린 객체 수를 확인하세요. 원본에 포인터만 커밋된 객체가 있으면 원본에서 `git lfs fsck`로 확인하고, 파일을 가진 PC에서 `git lfs push --all` 하세요";

type CommitInfo = { id: string; title: string; author_name: string; committed_date: string };

/**
 * 불변 결과 캐시(프로세스 메모리, 크기 상한). 충돌로 남은 ref는 다시 비교할 때마다 같은 조회를 반복하므로 재사용한다.
 * 커밋 내용·조상 관계는 SHA가 같으면 바뀌지 않지만, 한 저장소에 그 커밋이 "있는지"는 gc로 바뀔 수 있다.
 * 그래서 그 저장소의 현재 ref가 가리키는 커밋(또는 그 조상)에 대한 결과만 넣고, 없음·오류는 넣지 않는다
 */
const IMMUTABLE_CACHE_MAX = 5000;
const commitCache = new Map<string, CommitInfo>();
const baseCache = new Map<string, string>();
const isSha = (s: string) => /^[0-9a-f]{40,64}$/.test(s);

/**
 * 충돌 팝업에 보여줄 커밋 정보. 표시용이라 못 읽으면 비워 둔다.
 * current: ref가 이 저장소의 현재 ref가 가리키는 커밋 SHA면 true(캐시함). 존재 확인용 조회는 캐시하지 않는다.
 * 이름(%2F 인코딩)으로 조회하면 앞단 프록시가 302로 돌려보내는 서버가 있어 SHA로만 조회한다
 */
async function commitInfo(gl: GitLab, projectId: number, ref: string, current = false): Promise<CommitInfo | undefined> {
  const cacheable = current && isSha(ref);
  const key = `${gl.cacheId}|${projectId}|${ref}`;
  const hit = cacheable ? commitCache.get(key) : undefined;
  if (hit) return hit;
  const c = await gl.get<CommitInfo>(`/projects/${projectId}/repository/commits/${encodeURIComponent(ref)}`).catch(() => undefined);
  if (c && cacheable) remember(commitCache, key, c, IMMUTABLE_CACHE_MAX);
  return c;
}
const fmtCommit = (c?: CommitInfo) =>
  c ? `${short(c.id)} ${c.title} (${c.author_name}, ${new Date(c.committed_date).toLocaleString("ko-KR", { hour12: false })})` : "(읽지 못함)";

/**
 * 저장소 크기(git + LFS, 바이트)와 LFS 크기. 그룹 프로젝트 목록 API는 statistics를 주지 않아 프로젝트마다 읽는다.
 * statistics가 없으면(권한 등) 크기는 모름, LFS는 0으로 둔다
 */
async function projectStats(gl: GitLab, id: number): Promise<{ size?: number; lfsSize: number }> {
  const p = await gl.get<{ statistics?: { repository_size?: number; lfs_objects_size?: number } }>(`/projects/${id}?statistics=true`);
  const s = p?.statistics;
  return { size: s ? (s.repository_size ?? 0) + (s.lfs_objects_size ?? 0) : undefined, lfsSize: s?.lfs_objects_size ?? 0 };
}

const listRefs = (gl: GitLab, project: ProjectInfo, mergeRequests = false): Promise<Ref[]> =>
  lsRemote(gl.gitUrl(project.path_with_namespace), gl.gitAuthEnv(), mergeRequests);

/**
 * 저장소에 두 커밋이 모두 있으면 merge-base, 하나라도 없거나 공통 조상이 없으면 null.
 * 권한·요청 제한 같은 다른 오류를 "커밋 없음"으로 읽으면 분기로 오판해 강제 push 대상이 되므로 그대로 던진다.
 * own: 이 저장소의 현재 ref 커밋, other: 상대 서버 커밋.
 * 결과가 other면(other가 own의 조상) own이 남아 있는 한 바뀌지 않아 캐시한다. 그 밖의 결과는 other가 gc되면 없음으로 바뀔 수 있어 캐시하지 않는다
 */
async function mergeBase(gl: GitLab, projectId: number, own: string, other: string): Promise<string | null> {
  const key = `${gl.cacheId}|${projectId}|${own}|${other}`;
  const hit = baseCache.get(key);
  if (hit) return hit;
  try {
    const base = await gl.get<{ id: string }>(`/projects/${projectId}/repository/merge_base?refs[]=${own}&refs[]=${other}`);
    if (base?.id && base.id === other) remember(baseCache, key, base.id, IMMUTABLE_CACHE_MAX);
    return base?.id ?? null;
  } catch (e) {
    const missing = e instanceof GitLabError && (e.status === 404 || (e.status === 400 && /Could not find ref/.test(e.message)));
    if (missing) return null;
    throw e;
  }
}

type MergedMr = { iid: number; merge_commit_sha?: string | null; squash_commit_sha?: string | null };
type MrRefs = { merge?: string; squash?: string; base?: string; start?: string; head?: string };
/** 병합된 MR의 커밋은 바뀌지 않아 캐시한다(MR 목록 API는 diff_refs를 주지 않아 MR마다 읽음) */
const mergedMrCache = new Map<string, MrRefs>();
const MERGED_MR_CACHE_MAX = 50_000;

/** 원본 병합 MR별 병합·squash 커밋과 diff의 base·start·head 커밋(merged-mr 스크립트가 대상에서 확인하는 커밋) */
async function mergedMrCommits(gl: GitLab, projectId: number): Promise<Map<string, MrRefs>> {
  const list = await gl.getAll<MergedMr>(`/projects/${projectId}/merge_requests`, { state: "merged" });
  const out = new Map<string, MrRefs>();
  await mapLimit(list, 4, async (m) => {
    const key = `${gl.cacheId}|${projectId}|${m.iid}`;
    let refs = mergedMrCache.get(key);
    if (!refs) {
      const d = await gl.get<{ diff_refs?: { base_sha?: string; start_sha?: string; head_sha?: string } | null }>(`/projects/${projectId}/merge_requests/${m.iid}`);
      refs = {
        merge: m.merge_commit_sha ?? undefined,
        squash: m.squash_commit_sha ?? undefined,
        base: d.diff_refs?.base_sha ?? undefined,
        start: d.diff_refs?.start_sha ?? undefined,
        head: d.diff_refs?.head_sha ?? undefined,
      };
      remember(mergedMrCache, key, refs, MERGED_MR_CACHE_MAX);
    }
    out.set(String(m.iid), refs);
  });
  return out;
}

/**
 * 커밋이 대상 저장소에 있는지(어느 ref로든). 기본 브랜치의 조상이면 merge-base 캐시(불변 규칙)로 다시 묻지 않고, 아니면 커밋 API로 본다(없음·오류는 캐시하지 않음).
 * 404만 없음으로 읽는다. 다른 오류를 없음으로 읽으면 보관 태그를 잘못 만들므로 그대로 던진다
 */
async function commitInDest(gl: GitLab, projectId: number, sha: string, defaultTip?: string): Promise<boolean> {
  if (defaultTip && (await mergeBase(gl, projectId, defaultTip, sha)) === sha) return true;
  try {
    await gl.get(`/projects/${projectId}/repository/commits/${sha}`);
    return true;
  } catch (e) {
    if (e instanceof GitLabError && e.status === 404) return false;
    throw e;
  }
}

const ROLE_ORDER = ["head", "merge", "squash", "base", "start"] as const;

/**
 * MR별로 대상에 없는 커밋을 "MR 커밋" 항목으로 만든다. 커밋: 모든 MR의 head(ls-remote의 refs/merge-requests/<iid>/head),
 * 병합 MR의 병합·squash 커밋과 diff base·start·head(API). squash 병합 뒤 브랜치 삭제·fork MR·대상 브랜치 이력 재작성으로 원본 브랜치·태그에서 닿지 않는 커밋이다.
 * 원본 브랜치·태그 끝과 같은 커밋은 그 ref 항목이 옮기므로 빼고, 대상 브랜치·태그 끝과 같거나 대상 저장소에 있는 커밋도 뺀다.
 * 대상 보관 태그가 같은 커밋이면 같음, 다른 커밋을 가리키면 다름(강제 push 허용 시 골라서 덮어씀), 원본에 그 MR이 없으면 대상 전용(건드리지 않음)
 */
async function mrArchiveEntries(ctx: Ctx, pair: ProjectPair, heads: Ref[], originRefs: Ref[], destRefs: Ref[]): Promise<Entry<Payload>[]> {
  const archive = !!ctx.cfg.options.archiveMrRefs;
  const force = ctx.cfg.options.allowForcePush;
  const destId = pair.dest!.id;
  const byIid = new Map<string, MrRefs>(await mergedMrCommits(ctx.origin, pair.origin!.id));
  for (const h of heads) byIid.set(h.name, { ...byIid.get(h.name), head: h.sha });
  // 대상 보관 태그: iid → role → 태그
  const tags = new Map<string, Map<string, Ref>>();
  for (const t of destRefs.filter(isArchiveTag)) {
    const [iid, role] = t.name.slice(ARCHIVE_TAG.length).split("/");
    if (!iid || !role) continue;
    tags.set(iid, (tags.get(iid) ?? new Map()).set(role, t));
  }
  const tips = (refs: Ref[]) => new Set(refs.flatMap((r) => (r.peeled ? [r.sha, r.peeled] : [r.sha])));
  const originTips = tips(originRefs);
  const destTips = tips(destRefs);
  const destDefault = destRefs.find((r) => r.kind === "branch" && r.name === pair.dest!.default_branch)?.sha;
  // 같은 커밋을 여러 MR이 가리키면(base·start 등) 한 번만 묻는다
  const known = new Map<string, Promise<boolean>>();
  const inDest = (sha: string) => {
    if (destTips.has(sha)) return Promise.resolve(true);
    let p = known.get(sha);
    if (!p) known.set(sha, (p = commitInDest(ctx.dest, destId, sha, destDefault)));
    return p;
  };
  const item = (iid: string, status: DiffItem["status"]): DiffItem => ({
    key: `${pair.rel}::mr::${iid}`,
    scope: pair.rel,
    title: `MR !${iid} 커밋`,
    type: KIND_LABEL.mr,
    status,
    changes: [],
    syncable: false,
  });
  const off = "설정에서 MR 커밋 보관을 켜야 함(merged-mr 스크립트 전에 켜고 동기화 필요)";
  const found = await mapLimit([...byIid], 6, async ([iid, refs]): Promise<Entry<Payload> | undefined> => {
    const own = tags.get(iid);
    const commits: MrCommit[] = [];
    const seen = new Set<string>();
    for (const role of ROLE_ORDER) {
      const sha = refs[role];
      if (!sha || seen.has(sha) || originTips.has(sha)) continue;
      seen.add(sha);
      if (await inDest(sha)) continue;
      const tag = own?.get(role);
      commits.push({ role, sha, ...(tag && { destSha: tag.sha }) });
    }
    if (!commits.length) {
      // 보관 태그로 대상에 모두 있으면 같음으로 보여 준다
      if (!own) return undefined;
      const it = item(iid, "same");
      it.note = `보관 태그 ${ARCHIVE_TAG}${iid}/…로 대상에 있음`;
      return { item: it, payload: { pair, ref: { kind: "mr", name: iid, force: false, commits: [] } } };
    }
    const overwrite = commits.some((c) => c.destSha);
    const it = item(iid, overwrite ? "different" : "missing");
    it.changes = commits.map((c) => ({ field: c.role, from: short(c.sha), to: c.destSha ? short(c.destSha) : "없음" }));
    const head = `MR !${iid}: 대상에 없는 커밋 ${commits.length}개(${commits.map((c) => c.role).join("·")})`;
    if (overwrite) {
      it.syncable = archive && force;
      it.conflict = "덮어쓰면 보관 태그가 가리키던 커밋이 바뀜";
      it.note = `${head}, 같은 이름의 보관 태그가 다른 커밋을 가리킴` + (!archive ? `: ${off}` : force ? ": 골라서 덮어씀" : ": 설정에서 강제 push 허용 필요");
    } else {
      it.syncable = archive;
      it.note = archive ? `${head} → 보관 태그 ${ARCHIVE_TAG}${iid}/<종류>로 올림` : `${head}: ${off}`;
    }
    return { item: it, payload: { pair, ref: { kind: "mr", name: iid, force: overwrite, commits } } };
  });
  const destOnly = [...tags].filter(([iid]) => !byIid.has(iid)).map(([iid, roles]): Entry<Payload> => {
    const it = item(iid, "extra");
    it.changes = [...roles].map(([role, t]) => ({ field: role, from: "없음", to: short(t.sha) }));
    it.note = "대상에만 있는 보관 태그: 건드리지 않음";
    return { item: it, payload: { pair, ref: { kind: "mr", name: iid, force: false, commits: [] } } };
  });
  return [...found.filter((e): e is Entry<Payload> => !!e), ...destOnly];
}

/**
 * 충돌 원인 추정(화면 팝업용). 대상에서 고치지 않았는데도 충돌이 나는 경우를 가려 보여 준다.
 * - 브랜치: 원본에도 대상 커밋이 있으면 대상이 아니라 원본 이력이 바뀐 것(force push·rebase)
 * - 태그: 양쪽 태그가 같은 커밋을 가리키면 태그 객체만 다른 것(주석 태그를 다시 만듦)
 */
async function explainConflict(
  ctx: Ctx,
  pair: ProjectPair,
  r: Ref,
  originRef: Ref,
  destRef: Ref,
  baseInOrigin: string | null,
  baseInDest: string | null,
): Promise<NonNullable<DiffItem["conflictDetail"]>> {
  const o = pair.origin!.id;
  const d = pair.dest!.id;
  const originSha = originRef.sha;
  const destSha = destRef.sha;
  // 주석 태그는 비교 때 받은 가리키는 커밋(peeled)으로 읽는다. 가벼운 태그는 sha가 곧 커밋이다
  const [oc, dc] = await Promise.all([
    commitInfo(ctx.origin, o, originRef.peeled ?? originSha, true),
    commitInfo(ctx.dest, d, destRef.peeled ?? destSha, true),
  ]);
  const rows = [{ field: "커밋", from: fmtCommit(oc), to: fmtCommit(dc) }];
  let cause: string;
  if (r.kind === "tag") {
    rows.unshift({ field: "태그 객체", from: short(originSha), to: short(destSha) });
    if (oc && dc && oc.id === dc.id)
      cause = "양쪽 태그가 같은 커밋을 가리키고 태그 객체(메시지·작성 시각)만 다름 → 원본이나 이관 과정에서 주석 태그를 다시 만든 것으로 보임. 덮어써도 코드는 같음";
    else if (dc && (await commitInfo(ctx.origin, o, dc.id)))
      cause = "대상 태그의 커밋이 원본에도 있음 → 원본에서 태그를 지우고 다른 커밋에 다시 만든 것으로 보임(대상 수정 아님)";
    else cause = "대상 태그의 커밋이 원본에 없음 → 대상에서 태그를 다시 만들었거나 원본에서 그 커밋이 지워짐";
  } else if (baseInOrigin) {
    rows.push({ field: "공통 조상", from: short(baseInOrigin), to: baseInDest ? short(baseInDest) : "-" });
    cause = `대상 커밋 ${short(destSha)}이 원본에도 있음 → 원본 브랜치를 force push·rebase로 되돌리거나 고쳐 쓴 것으로 보임(대상 수정 아님). 덮어쓰면 원본과 같아짐`;
  } else if (baseInDest || !(await commitInfo(ctx.origin, o, destSha))) {
    // 원본 merge-base가 없으면 원본에 대상 커밋이 없거나 공통 조상이 없는 것이라, 원본에 그 커밋이 있는지로 가른다
    cause = `대상 커밋 ${short(destSha)}이 원본에 없음 → 대상에 직접 push했거나, 원본에서 force push 뒤 옛 커밋이 정리(gc)됨`;
  } else {
    cause = "두 커밋의 공통 조상이 없음 → 한쪽 브랜치를 전혀 다른 이력으로 바꿈";
  }
  return { rows, cause };
}

export const repos: KindModule<Payload> = {
  async plan(ctx) {
    const { projects: all } = await ctx.scopes();
    const projects = ctx.focus ? all.filter((p) => ctx.focus!.has(p.rel)) : all;
    const force = ctx.cfg.options.allowForcePush;
    const perProject = await mapLimit(projects, 4, async (pair): Promise<Entry<Payload>[]> => {
      if (!pair.origin) {
        return [
          {
            item: { key: `${pair.rel}::project`, scope: pair.rel, title: "프로젝트", type: "프로젝트", status: "extra", changes: [], syncable: false, note: "원본에 없는 프로젝트: 프로젝트 삭제는 대시보드에서 하지 않음(필요하면 대상 GitLab에서 직접 삭제)" },
            payload: { pair },
          },
        ];
      }
      // 양쪽은 서로 다른 서버라 함께 읽는다. 원본은 같은 ls-remote로 MR head도 읽는다(대상이 있을 때만 비교)
      const [originAll, destAll] = await Promise.all([
        listRefs(ctx.origin, pair.origin, !!pair.dest),
        pair.dest ? listRefs(ctx.dest, pair.dest) : Promise.resolve([]),
      ]);
      // MR 보관 태그는 브랜치·태그 비교에서 빼고 MR 커밋 항목에서 다룬다(대상에만 있는 보관 태그를 삭제 후보로 보이지 않게)
      const mrHeads = originAll.filter((r) => r.kind === "mr");
      const originRefs = originAll.filter((r) => r.kind !== "mr" && !isArchiveTag(r));
      const destRefs = destAll.filter((r) => !isArchiveTag(r));
      if (!pair.dest) {
        // 없는 프로젝트는 통째로 쓸 항목이라 크기를 읽는다
        const { size, lfsSize } = await projectStats(ctx.origin, pair.origin.id);
        const count = (k: RefKind) => originRefs.filter((r) => r.kind === k).length;
        return [
          {
            item: {
              key: `${pair.rel}::project`,
              scope: pair.rel,
              title: "프로젝트 전체",
              type: "프로젝트",
              status: "missing",
              changes: [{ field: "refs", from: `브랜치 ${count("branch")}개, 태그 ${count("tag")}개`, to: "프로젝트 없음" }],
              syncable: true,
              size,
            },
            payload: { pair, refCount: originRefs.length, size, lfsSize },
          },
        ];
      }
      const pairs = pairByKey(originRefs, destRefs, (r) => `${r.kind}::${r.name}`);
      const refEntries = await mapLimit(pairs, 6, async (p): Promise<Entry<Payload>> => {
        const r = (p.origin ?? p.dest)!;
        const item: DiffItem = {
          key: `${pair.rel}::${p.key}`,
          scope: pair.rel,
          title: `${KIND_LABEL[r.kind]} ${r.name}`,
          type: KIND_LABEL[r.kind],
          status: "same",
          changes: [],
          syncable: false,
        };
        let needForce = false;
        let remove = false;
        if (!p.origin) {
          // 원본에서 지운 브랜치·태그. 강제 push를 켜면 직접 골라 대상에서도 지울 수 있다(전체·자동 동기화에서는 충돌로 빠짐)
          item.status = "extra";
          item.changes = [{ field: "commit", from: "없음", to: short(p.dest!.sha) }];
          if (r.kind === "branch" && r.name === pair.dest!.default_branch) {
            item.note = "원본에 없음: 대상 기본 브랜치라 삭제할 수 없음";
          } else if (force) {
            remove = true;
            item.syncable = true;
            item.conflict = `원본에 없는 ${KIND_LABEL[r.kind]} → 고르면 대상에서 삭제됨`;
            item.note = "원본에 없음: 골라서 동기화하면 대상에서 삭제";
          } else {
            item.note = "원본에 없음: 설정에서 강제 push 허용 시 골라서 삭제 가능";
          }
        } else if (!p.dest) {
          item.status = "missing";
          item.syncable = true;
          item.changes = [{ field: "commit", from: short(p.origin.sha), to: "없음" }];
        } else if (p.origin.sha !== p.dest.sha) {
          item.changes = [{ field: "commit", from: short(p.origin.sha), to: short(p.dest.sha) }];
          const baseInOrigin = r.kind === "tag" ? null : await mergeBase(ctx.origin, pair.origin!.id, p.origin.sha, p.dest.sha);
          // 빨리감기(원본 쪽 공통 조상이 대상 커밋)면 대상 쪽 결과와 관계없이 판정이 정해져 대상 조회를 건너뛴다(refRelation)
          const baseInDest =
            r.kind === "tag" || baseInOrigin === p.dest.sha ? null : await mergeBase(ctx.dest, pair.dest!.id, p.dest.sha, p.origin.sha);
          const relation = r.kind === "tag" ? "diverged" : refRelation(p.origin.sha, p.dest.sha, baseInOrigin, baseInDest);
          if (relation === "fast-forward") {
            item.status = "different";
            item.syncable = true;
            item.note = "빨리감기 가능";
          } else if (relation === "dest-ahead") {
            // 원본에서 되돌린 브랜치일 수 있다. 강제 push를 켜면 직접 골라 원본 커밋으로 되감을 수 있다
            item.status = "extra";
            needForce = true;
            item.syncable = force;
            if (force) item.conflict = "되감으면 대상에만 있는 커밋이 사라짐";
            item.note = force ? "대상이 앞섬: 골라서 동기화하면 원본 커밋으로 되감음" : "대상이 앞섬: 설정에서 강제 push 허용 시 골라서 되감기 가능";
          } else {
            needForce = true;
            item.status = "different";
            item.syncable = force;
            // 이슈·MR 충돌처럼 전체 동기화에서 빼고, 직접 골라야만 덮어쓴다
            item.conflict = r.kind === "tag" ? "덮어쓰면 대상 태그가 가리키던 커밋이 바뀜" : "덮어쓰면 대상에만 있는 커밋이 사라짐";
            item.note =
              (r.kind === "tag" ? "태그가 다른 커밋을 가리킴" : "분기됨") +
              (force ? ": 강제 push로 덮어씀" : ": 설정에서 강제 push 허용 필요");
            item.conflictDetail = await explainConflict(ctx, pair, r, p.origin, p.dest, baseInOrigin, baseInDest);
          }
        }
        return { item, payload: { pair, ref: { kind: r.kind, name: r.name, force: needForce, destSha: p.dest?.sha, ...(remove && { remove }) } } };
      });
      const entries = [...refEntries, ...(await mrArchiveEntries(ctx, pair, mrHeads, originRefs, destAll))];
      // 크기(쓰기 순서·디스크 확인·LFS 판정용)는 원본을 받아야 하는 쓸 항목(되감기 포함, 삭제 제외)이 있는 프로젝트만 읽는다. 모두 같은 프로젝트는 화면에 크기를 비워 둔다
      if (entries.some((e) => isSelectable(e.item) && !e.payload.ref?.remove)) {
        const { size, lfsSize } = await projectStats(ctx.origin, pair.origin.id);
        for (const e of entries) {
          e.item.size = size;
          e.payload.size = size;
          e.payload.lfsSize = lfsSize;
        }
      }
      return entries;
    });
    return perProject.flat();
  },

  async apply(ctx, entries) {
    const byProject = new Map<string, Entry<Payload>[]>();
    for (const e of entries) {
      const list = byProject.get(e.payload.pair.rel) ?? [];
      list.push(e);
      byProject.set(e.payload.pair.rel, list);
    }
    const results: SyncResult[] = [];
    // 상단 상태 줄의 처리 건수: 프로젝트 하나를 마칠 때마다 그 프로젝트 항목 수만큼 올린다
    let counted = 0;
    const report = (detail?: string) => {
      reportRun(results.length - counted, detail);
      counted = results.length;
    };
    // 작은 프로젝트부터 쓴다(큰 저장소 하나가 나머지를 오래 붙잡지 않게). 크기를 모르면 맨 뒤
    clearOriginCaches();
    const ordered = [...byProject].sort(([, a], [, b]) => (a[0].payload.size ?? Infinity) - (b[0].payload.size ?? Infinity));
    for (const [rel, group] of ordered) {
      report(`${rel} · 준비`);
      // 스위치를 끄면 남은 프로젝트는 쓰지 않는다
      if (isStopped()) {
        for (const e of group) results.push({ key: e.item.key, title: `${rel} · ${e.item.title}`, ok: false, action: STOPPED, message: "동기화 스위치를 꺼 쓰지 않음" });
        continue;
      }
      const pair = group[0].payload.pair;
      const origin = pair.origin!;
      if (!Number.isInteger(origin.id)) throw new Error(`프로젝트 id가 숫자가 아닙니다: ${String(origin.id)}`);
      const title = (e: Entry<Payload>) => `${rel} · ${e.item.title}`;
      let cacheKey: string | undefined;
      try {
        const whole = group.find((e) => !e.payload.ref);
        let created = false;
        let destId = pair.dest?.id;
        if (!pair.dest) {
          destId = await createProject(ctx, rel, origin);
          created = true;
        }
        const destPath = joinPath(ctx.destRoot, rel);
        if (whole && whole.payload.refCount === 0) {
          results.push({ key: whole.item.key, title: title(whole), ok: true, action: "빈 프로젝트 생성" });
          continue;
        }
        // 대상 ref 삭제만 하면 원본을 받을 필요가 없다(큰 저장소를 받지 않게)
        const removeOnly = !whole && group.every((e) => e.payload.ref!.remove);
        // 프로젝트 하나씩 받고 → push하고 → 지운다. 받기 전에 그 프로젝트가 들어갈 자리가 있는지 본다(자동 동기화가 디스크를 채우지 않게). 삭제만 하면 받지 않으므로 보지 않는다
        const short = removeOnly ? undefined : diskShortage(cacheFreeBytes(), group[0].payload.size);
        if (short) {
          dlog("repos.disk-short", { project: rel, detail: short });
          for (const e of group) results.push({ key: e.item.key, title: title(e), ok: false, action: "실패", message: short });
          continue;
        }
        cacheKey = `${ctx.direction}-${origin.id}`;
        if (!removeOnly) reportRun(0, `${rel} · git fetch`);
        const originUrl = ctx.origin.gitUrl(origin.path_with_namespace);
        const { dir, skipped } = removeOnly
          ? { dir: await initOriginCache(cacheKey), skipped: [] as string[] }
          : await fetchOrigin(cacheKey, originUrl, ctx.origin.gitAuthEnv());
        // MR 커밋은 브랜치·태그에서 닿지 않아 SHA로 받는다. 안 되면 MR head는 MR ref로, 그 밖은 keep-around ref로 다시 받는다
        const mrGroup = group.filter((e) => e.payload.ref?.kind === "mr");
        const mrCommits = mrGroup.flatMap((e) => (e.payload.ref!.commits ?? []).map((c) => ({ iid: e.payload.ref!.name, ...c, local: mrCacheRef(e.payload.ref!.name, c.role) })));
        const unfetched = await fetchCommits(
          dir,
          originUrl,
          ctx.origin.gitAuthEnv(),
          mrCommits.map((c) => ({ local: c.local, sources: [c.sha, ...(c.role === "head" ? [`refs/merge-requests/${c.iid}/head`] : []), `refs/keep-around/${c.sha}`] })),
        );
        const caseMsg = (refs: string[]) =>
          `대소문자만 다른 ref와 겹치거나 Windows에서 못 쓰는 문자(" < > |)가 들어 이 서버에서 받을 수 없음(git 2.45 이상이면 받음) → push하지 않음: ${refs.join(", ")}`;
        // 비교한 뒤 원본에서 지워진 ref(병합 후 삭제된 hotfix 브랜치 등)는 받은 저장소에 없다.
        // 하나라도 섞이면 git push가 "src refspec ... does not match any"로 나머지 ref까지 통째로 거부하므로 빼고 올린다
        const have = await localRefs(dir);
        const live = whole ? group : group.filter((e) => e.payload.ref!.kind !== "mr" && (e.payload.ref!.remove || have.has(fullRef(e.payload.ref!.kind, e.payload.ref!.name))));
        for (const e of group) {
          if (live.includes(e) || mrGroup.includes(e)) continue;
          const full = fullRef(e.payload.ref!.kind, e.payload.ref!.name);
          results.push({ key: e.item.key, title: title(e), ok: false, action: "건너뜀", message: skipped.includes(full) ? caseMsg([full]) : "비교 후 원본에서 없어짐(삭제·이름 변경) → push하지 않음. 다시 비교 필요" });
        }
        if (!live.length && !mrGroup.length) continue;
        // 받은 ref가 없으면 glob push가 "No refs in common"으로 실패하므로 push하지 않는다
        if (whole && !have.size) {
          results.push({
            key: whole.item.key,
            title: title(whole),
            ok: !skipped.length,
            action: created ? "프로젝트 생성(ref 없음)" : "건너뜀",
            message: skipped.length ? caseMsg(skipped) : "비교 후 원본의 브랜치·태그가 모두 없어짐 → push하지 않음",
          });
          continue;
        }
        const refs = whole ? [] : live.map((e) => ({ ...e.payload.ref!, full: fullRef(e.payload.ref!.kind, e.payload.ref!.name) }));
        // 삭제는 ":<ref>" refspec. 원본 커밋이 필요 없어 LFS 판정·전송 대상에서도 뺀다
        const refspecs = whole ? ["refs/heads/*:refs/heads/*", "refs/tags/*:refs/tags/*"] : refs.map((r) => (r.remove ? `:${r.full}` : `${r.full}:${r.full}`));
        // MR 커밋은 받은 것만 올린다. ci.skip을 붙여 따로 push한다(태그 파이프라인의 배포 작업이 돌지 않게)
        const mrSend = mrCommits.filter((c) => have.has(c.local));
        const sent = [...refs.filter((r) => !r.remove).map((r) => r.full), ...mrSend.map((c) => c.local)];
        // 받은 뒤 push할 ref가 원본에서 모두 없어져 삭제만 남았으면 LFS를 보내지 않는다(빈 sent는 syncLfs·usesLfs에서 "전체"를 뜻함)
        const noSend = !whole && !sent.length;
        // 강제 push·삭제는 비교 때 본 커밋이 대상에 그대로 있을 때만 통과한다 (그 사이 올라온 커밋을 지우지 않는다)
        const leases = refs.filter((r) => (r.force || r.remove) && r.destSha).map((r) => `${r.full}:${r.destSha}`);
        // LFS를 쓰는 프로젝트는 객체를 먼저 올린다(없으면 대상이 push를 거부함).
        // 통계는 늦게 갱신되어 0일 수 있으므로 .gitattributes로 먼저 판단하고, 거기 없을 때(LFS를 끈 뒤 이력에만 남은 경우)만 비교 때 읽은 통계를 본다.
        // 통계가 틀려도 대상이 LFS 객체 없음으로 거부하면 아래에서 전체 LFS를 보내고 다시 push한다
        const lfs = !noSend && ((await usesLfs(dir, whole ? [] : sent)) || (group[0].payload.lfsSize ?? 0) > 0);
        const lfsWarnings: string[] = [];
        let remotes: Promise<[LfsRemote, LfsRemote]> | undefined;
        const lfsRemotes = () =>
          (remotes ??= Promise.all([lfsRemote(ctx.origin, origin.id, false), lfsRemote(ctx.dest, destId!, true)]));
        const sendLfs = async (all: boolean) => {
          const [o, d] = await lfsRemotes();
          const w = await syncLfs(dir, o, d, all || whole ? [] : sent);
          if (w) lfsWarnings.push(w);
        };
        if (lfs) {
          reportRun(0, `${rel} · LFS 전송`);
          await sendLfs(false);
        }
        reportRun(0, `${rel} · git push`);
        const push = (specs: string[], ls: string[]) => pushRefs(dir, ctx.dest.gitUrl(destPath), ctx.dest.gitAuthEnv(), specs, ls);
        let pushed = refspecs.length ? await push(refspecs, leases) : [];
        if (pushed.some(lfsRejected)) {
          dlog("repos.lfs-rejected", { project: rel, detected: lfs, rejected: pushed.filter(lfsRejected).length });
          // LFS 판정이 없음으로 나왔으면(통계 0·권한 등) 받은 LFS 객체를 모두 올리고 다시 push한다
          if (!lfs && !noSend) {
            reportRun(0, `${rel} · LFS 전송(대상이 LFS 객체 없음으로 거부해 전체 전송)`);
            await sendLfs(true);
            reportRun(0, `${rel} · git push`);
            pushed = await push(refspecs, leases);
          }
          // 대상은 ref 하나라도 LFS 객체가 빠지면 push 전체를 거부한다. 거부된 ref를 하나씩 다시 올려 문제없는 ref는 반영한다
          const rejected = pushed.filter(lfsRejected);
          if (rejected.length > 1) {
            let i = 0;
            for (const r of rejected) {
              if (isStopped()) break;
              reportRun(0, `${rel} · ref 하나씩 push ${++i}/${rejected.length}`);
              // 이미 성공한 ref 결과를 잃지 않게 이 ref의 오류는 이 ref 결과에만 붙인다
              try {
                // 삭제 ref는 LFS 객체가 필요 없어 삭제 refspec과 그 lease로만 다시 보낸다
                const remove = refs.some((x) => x.full === r.ref && x.remove);
                // 묶어 올릴 때 빠진 객체 하나로 LFS 전송이 통째로 실패했을 수 있어, 이 ref의 LFS 객체를 먼저 올린다
                if (!remove) await pushLfs(dir, (await lfsRemotes())[1], [r.ref]);
                const [one] = await push([remove ? `:${r.ref}` : `${r.ref}:${r.ref}`], leases.filter((l) => l.startsWith(`${r.ref}:`)));
                if (one) pushed = pushed.map((p) => (p.ref === r.ref ? one : p));
              } catch (e) {
                pushed = pushed.map((p) => (p.ref === r.ref ? { ...p, summary: `${p.summary} — 하나씩 다시 push 실패: ${(e as Error).message}` } : p));
              }
            }
          }
          // 스위치를 꺼 하나씩 다시 보내기를 멈췄으면 진단·기본 브랜치 설정 없이 끝낸다(아래 catch가 STOPPED로 보고)
          if (isStopped()) throw new Error(STOP_MSG);
          // 그래도 거부된 ref가 있으면 대상에 없는 객체와 원본에서 받았는지를 직접 확인해 사유에 붙인다
          const diagnosis = pushed.some(lfsRejected) ? await diagnoseLfs(dir, { url: ctx.dest.gitUrl(destPath), auth: ctx.dest.gitAuthEnv() }) : "";
          const hint = [diagnosis, ...(lfsWarnings.length ? lfsWarnings : [LFS_MISSING_HINT])].filter(Boolean).join(" / ");
          pushed = pushed.map((r) => (lfsRejected(r) ? { ...r, summary: `${r.summary} — ${hint}` } : r));
        }
        if (mrSend.length) {
          reportRun(0, `${rel} · MR 커밋 보관 태그 push`);
          const specs = mrSend.map((c) => `${c.local}:${archiveRef(c.iid, c.role)}`);
          const mrLeases = mrSend.filter((c) => c.destSha).map((c) => `${archiveRef(c.iid, c.role)}:${c.destSha}`);
          pushed = [...pushed, ...(await pushRefs(dir, ctx.dest.gitUrl(destPath), ctx.dest.gitAuthEnv(), specs, mrLeases, ["ci.skip"]))];
        }
        // 대상 기본 브랜치를 원본에 맞춘다. 생성한 실행에서 push 전에 실패했어도 다음 실행에서 맞추도록 created가 아니라 현재 값으로 판단한다.
        // 실패해도 이미 push한 ref 결과는 그대로 두고 문구만 붙인다
        let defaultWarn: string | undefined;
        const db = origin.default_branch;
        if (db && (created || pair.dest!.default_branch !== db)) {
          if (isStopped()) throw new Error(STOP_MSG);
          try {
            // 브랜치 이름(%2F 인코딩)을 경로에 넣으면 앞단 프록시가 302로 돌려보내는 서버가 있어 검색 쿼리로 찾고 이름이 정확히 같은지 본다
            const onDest =
              pushed.some((r) => r.ok && r.ref === fullRef("branch", db)) ||
              (!created &&
                (await ctx.dest.getAll<{ name: string }>(`/projects/${destId}/repository/branches`, { search: `^${db}` })).some((b) => b.name === db));
            if (onDest) await ctx.dest.put(`/projects/${destId}`, { default_branch: db });
          } catch (e) {
            defaultWarn = `기본 브랜치(${db}) 설정 실패: ${(e as Error).message}`;
          }
        }
        // LFS 받기·올리기 경고는 push가 성공해도 결과에 남긴다(받지 못한 LFS 객체가 있는데 완료로만 보이지 않게). LFS 거부 사유에 이미 붙었으면 다시 붙이지 않는다
        const lfsNote = lfsWarnings.length ? lfsWarnings.join(" / ") : undefined;
        const withWarn = (m?: string) => [m, lfsNote && !m?.includes(lfsNote) ? lfsNote : undefined, defaultWarn].filter(Boolean).join(" / ") || undefined;
        if (whole) {
          const failed = pushed.filter((r) => !r.ok);
          results.push({
            key: whole.item.key,
            title: title(whole),
            ok: failed.length === 0 && !skipped.length,
            action: `${created ? "프로젝트 생성 + " : ""}ref ${pushed.length - failed.length}개 push`,
            message: withWarn([...failed.map((f) => `${f.ref} ${f.summary}`), ...(skipped.length ? [caseMsg(skipped)] : [])].join("; ")),
          });
          continue;
        }
        for (const e of live) {
          const r = pushed.find((x) => x.ref === fullRef(e.payload.ref!.kind, e.payload.ref!.name));
          results.push({
            key: e.item.key,
            title: title(e),
            ok: !!r?.ok,
            action: r?.ok ? (e.payload.ref!.remove ? "삭제" : "push") : "실패",
            message: withWarn(r ? r.summary : "push 결과에 없음"),
          });
        }
        for (const e of mrGroup) {
          const fails: string[] = [];
          let done = 0;
          for (const c of mrCommits.filter((x) => x.iid === e.payload.ref!.name)) {
            const label = `${c.role}(${c.sha.slice(0, 10)})`;
            const r = pushed.find((x) => x.ref === archiveRef(c.iid, c.role));
            if (!have.has(c.local)) fails.push(`${label} 원본에서 받을 수 없음: ${unfetched.get(c.local) ?? "받은 ref 없음"}`);
            else if (!r) fails.push(`${label} push 결과에 없음`);
            else if (!r.ok) fails.push(`${label} ${r.summary}`);
            else done++;
          }
          results.push({
            key: e.item.key,
            title: title(e),
            ok: !fails.length,
            action: fails.length ? "실패" : `보관 태그 ${done}개 push`,
            message: withWarn(fails.join("; ") || undefined),
          });
        }
      } catch (err) {
        // 스위치를 꺼 끊긴 git(fetch·LFS·push)도 실패가 아니라 중단으로 보고한다
        const stopped = isStopped();
        for (const e of group) {
          results.push({ key: e.item.key, title: title(e), ok: false, action: stopped ? STOPPED : "실패", message: stopped ? STOP_MSG : (err as Error).message });
        }
      } finally {
        if (cacheKey) removeOriginCache(cacheKey);
      }
    }
    report();
    return results;
  },
};

async function createProject(ctx: Ctx, rel: string, origin: ProjectInfo): Promise<number> {
  const parentRel = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
  const namespaceId = await ctx.ensureDestGroup(parentRel);
  const p = await ctx.dest.post<{ id: number }>("/projects", {
    name: origin.name,
    path: origin.path,
    namespace_id: namespaceId,
    description: origin.description ?? undefined,
    visibility: origin.visibility,
  });
  return p.id;
}
