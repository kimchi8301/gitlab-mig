import { joinPath, STOPPED, type Ctx, type Entry, type KindModule, type ProjectInfo, type ProjectPair } from "../context";
import { isStopped, reportRun } from "../lanes";
import { pairByKey, refRelation } from "../diff-core";
import { diagnoseLfs, fetchOrigin, lfsHrefRewrite, localRefs, lsRemote, pushLfs, pushRefs, cacheFreeBytes, clearOriginCaches, diskShortage, removeOriginCache, syncLfs, usesLfs, type LfsRemote } from "../git";
import { GitLabError, mapLimit, type GitLab } from "../gitlab";
import { dlog } from "../debug-log";
import type { DiffItem, SyncResult } from "../types";

type RefKind = "branch" | "tag";
type Ref = { kind: RefKind; name: string; sha: string };
/** ref가 없으면 프로젝트 전체(생성 + 모든 브랜치·태그) */
type Payload = {
  pair: ProjectPair;
  /** destSha: 비교할 때 본 대상 커밋. 강제 push는 대상이 그대로일 때만 한다 */
  ref?: { kind: RefKind; name: string; force: boolean; destSha?: string };
  refCount?: number;
  /** 원본 저장소 크기(바이트). 쓰기는 작은 프로젝트부터 한다 */
  size?: number;
};

const short = (sha: string) => sha.slice(0, 10);
const fullRef = (kind: RefKind, name: string) => `refs/${kind === "branch" ? "heads" : "tags"}/${name}`;
const KIND_LABEL: Record<RefKind, string> = { branch: "브랜치", tag: "태그" };

const lfsRejected = (r: { ok: boolean; summary: string }) => !r.ok && /LFS objects are missing/i.test(r.summary);

/**
 * LFS 전송에 쓸 원격. GitLab이 알려 주는 저장소 주소(http_url_to_repo, external_url 기준)가 연결 설정 주소와 다르면
 * LFS href를 연결 설정 주소로 바꿔 보내게 한다(이관 중 external_url을 컷오버 도메인으로 둔 경우)
 */
async function lfsRemote(gl: GitLab, path: string, push: boolean): Promise<LfsRemote> {
  const p = await gl.get<{ path_with_namespace: string; http_url_to_repo?: string }>(`/projects/${encodeURIComponent(path)}`);
  const suffix = `${p.path_with_namespace}.git`;
  const base = gl.gitUrl(p.path_with_namespace).slice(0, -suffix.length);
  const external = p.http_url_to_repo?.endsWith(suffix) ? p.http_url_to_repo.slice(0, -suffix.length) : undefined;
  const rewrite = lfsHrefRewrite(base, external, push);
  if (rewrite.length) dlog("lfs.href-rewrite", { project: path, from: external, to: base });
  return { url: gl.gitUrl(path), auth: gl.gitAuthEnv(), rewrite };
}
const LFS_MISSING_HINT =
  "LFS 전송은 오류 없이 끝났는데도 대상이 거부함: data/logs/debug.log의 lfs fetch·push 줄에서 받은·올린 객체 수를 확인하세요. 원본에 포인터만 커밋된 객체가 있으면 원본에서 `git lfs fsck`로 확인하고, 파일을 가진 PC에서 `git lfs push --all` 하세요";

type CommitInfo = { id: string; title: string; author_name: string; committed_date: string };
/** 충돌 팝업에 보여줄 커밋 정보. 표시용이라 못 읽으면 비워 둔다(판정에는 쓰지 않음) */
const commitInfo = (gl: GitLab, projectId: number, ref: string) =>
  gl.get<CommitInfo>(`/projects/${projectId}/repository/commits/${encodeURIComponent(ref)}`).catch(() => undefined);
const fmtCommit = (c?: CommitInfo) =>
  c ? `${short(c.id)} ${c.title} (${c.author_name}, ${new Date(c.committed_date).toLocaleString("ko-KR", { hour12: false })})` : "(읽지 못함)";

/** 저장소 크기(git + LFS, 바이트). 그룹 프로젝트 목록 API는 statistics를 주지 않아 프로젝트마다 읽는다 */
async function projectSize(gl: GitLab, id: number): Promise<number | undefined> {
  const p = await gl.get<{ statistics?: { repository_size?: number; lfs_objects_size?: number } }>(`/projects/${id}?statistics=true`);
  return p?.statistics ? (p.statistics.repository_size ?? 0) + (p.statistics.lfs_objects_size ?? 0) : undefined;
}

const listRefs = (gl: GitLab, project: ProjectInfo): Promise<Ref[]> =>
  lsRemote(gl.gitUrl(project.path_with_namespace), gl.gitAuthEnv());

/**
 * 저장소에 두 커밋이 모두 있으면 merge-base, 하나라도 없거나 공통 조상이 없으면 null.
 * 권한·요청 제한 같은 다른 오류를 "커밋 없음"으로 읽으면 분기로 오판해 강제 push 대상이 되므로 그대로 던진다.
 */
async function mergeBase(gl: GitLab, projectId: number, a: string, b: string): Promise<string | null> {
  try {
    const base = await gl.get<{ id: string }>(`/projects/${projectId}/repository/merge_base?refs[]=${a}&refs[]=${b}`);
    return base?.id ?? null;
  } catch (e) {
    const missing = e instanceof GitLabError && (e.status === 404 || (e.status === 400 && /Could not find ref/.test(e.message)));
    if (missing) return null;
    throw e;
  }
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
  originSha: string,
  destSha: string,
  baseInOrigin: string | null,
  baseInDest: string | null,
): Promise<NonNullable<DiffItem["conflictDetail"]>> {
  const o = pair.origin!.id;
  const d = pair.dest!.id;
  // 태그는 이름으로 읽어 태그 객체가 아닌 가리키는 커밋을 얻는다
  const [oc, dc] = await Promise.all([
    commitInfo(ctx.origin, o, r.kind === "tag" ? r.name : originSha),
    commitInfo(ctx.dest, d, r.kind === "tag" ? r.name : destSha),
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
            item: { key: `${pair.rel}::project`, scope: pair.rel, title: "프로젝트", type: "프로젝트", status: "extra", changes: [], syncable: false },
            payload: { pair },
          },
        ];
      }
      // 양쪽은 서로 다른 서버라 함께 읽는다
      const [originRefs, destRefs, size] = await Promise.all([
        listRefs(ctx.origin, pair.origin),
        pair.dest ? listRefs(ctx.dest, pair.dest) : Promise.resolve([]),
        projectSize(ctx.origin, pair.origin.id),
      ]);
      if (!pair.dest) {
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
            payload: { pair, refCount: originRefs.length, size },
          },
        ];
      }
      const pairs = pairByKey(originRefs, destRefs, (r) => `${r.kind}::${r.name}`);
      return mapLimit(pairs, 6, async (p): Promise<Entry<Payload>> => {
        const r = (p.origin ?? p.dest)!;
        const item: DiffItem = {
          key: `${pair.rel}::${p.key}`,
          scope: pair.rel,
          title: `${KIND_LABEL[r.kind]} ${r.name}`,
          type: KIND_LABEL[r.kind],
          status: "same",
          changes: [],
          syncable: false,
          size,
        };
        let needForce = false;
        if (!p.origin) {
          item.status = "extra";
        } else if (!p.dest) {
          item.status = "missing";
          item.syncable = true;
          item.changes = [{ field: "commit", from: short(p.origin.sha), to: "없음" }];
        } else if (p.origin.sha !== p.dest.sha) {
          item.changes = [{ field: "commit", from: short(p.origin.sha), to: short(p.dest.sha) }];
          const baseInOrigin = r.kind === "tag" ? null : await mergeBase(ctx.origin, pair.origin!.id, p.origin.sha, p.dest.sha);
          const baseInDest = r.kind === "tag" ? null : await mergeBase(ctx.dest, pair.dest!.id, p.origin.sha, p.dest.sha);
          const relation = r.kind === "tag" ? "diverged" : refRelation(p.origin.sha, p.dest.sha, baseInOrigin, baseInDest);
          if (relation === "fast-forward") {
            item.status = "different";
            item.syncable = true;
            item.note = "빨리감기 가능";
          } else if (relation === "dest-ahead") {
            item.status = "extra";
            item.note = "대상이 앞섬";
          } else {
            needForce = true;
            item.status = "different";
            item.syncable = force;
            // 이슈·MR 충돌처럼 전체 동기화에서 빼고, 직접 골라야만 덮어쓴다
            item.conflict = r.kind === "tag" ? "덮어쓰면 대상 태그가 가리키던 커밋이 바뀜" : "덮어쓰면 대상에만 있는 커밋이 사라짐";
            item.note =
              (r.kind === "tag" ? "태그가 다른 커밋을 가리킴" : "분기됨") +
              (force ? ": 강제 push로 덮어씀" : ": 설정에서 강제 push 허용 필요");
            item.conflictDetail = await explainConflict(ctx, pair, r, p.origin.sha, p.dest.sha, baseInOrigin, baseInDest);
          }
        }
        return { item, payload: { pair, size, ref: { kind: r.kind, name: r.name, force: needForce, destSha: p.dest?.sha } } };
      });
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
        if (!pair.dest) {
          await createProject(ctx, rel, origin);
          created = true;
        }
        const destPath = joinPath(ctx.destRoot, rel);
        if (whole && whole.payload.refCount === 0) {
          results.push({ key: whole.item.key, title: title(whole), ok: true, action: "빈 프로젝트 생성" });
          continue;
        }
        // 프로젝트 하나씩 받고 → push하고 → 지운다. 받기 전에 그 프로젝트가 들어갈 자리가 있는지 본다(자동 동기화가 디스크를 채우지 않게)
        const short = diskShortage(cacheFreeBytes(), group[0].payload.size);
        if (short) {
          dlog("repos.disk-short", { project: rel, detail: short });
          for (const e of group) results.push({ key: e.item.key, title: title(e), ok: false, action: "실패", message: short });
          continue;
        }
        reportRun(0, `${rel} · git fetch`);
        cacheKey = `${ctx.direction}-${origin.id}`;
        const dir = await fetchOrigin(
          cacheKey,
          ctx.origin.gitUrl(origin.path_with_namespace),
          ctx.origin.gitAuthEnv(),
        );
        // 비교한 뒤 원본에서 지워진 ref(병합 후 삭제된 hotfix 브랜치 등)는 받은 저장소에 없다.
        // 하나라도 섞이면 git push가 "src refspec ... does not match any"로 나머지 ref까지 통째로 거부하므로 빼고 올린다
        const have = whole ? undefined : await localRefs(dir);
        const live = whole ? group : group.filter((e) => have!.has(fullRef(e.payload.ref!.kind, e.payload.ref!.name)));
        for (const e of group) {
          if (!live.includes(e)) results.push({ key: e.item.key, title: title(e), ok: false, action: "건너뜀", message: "비교 후 원본에서 없어짐(삭제·이름 변경) → push하지 않음. 다시 비교 필요" });
        }
        if (!live.length) continue;
        const refs = whole ? [] : live.map((e) => ({ ...e.payload.ref!, full: fullRef(e.payload.ref!.kind, e.payload.ref!.name) }));
        const refspecs = whole ? ["refs/heads/*:refs/heads/*", "refs/tags/*:refs/tags/*"] : refs.map((r) => `${r.full}:${r.full}`);
        // 강제 push는 비교 때 본 커밋이 대상에 그대로 있을 때만 통과한다 (그 사이 올라온 커밋을 지우지 않는다)
        const leases = refs.filter((r) => r.force && r.destSha).map((r) => `${r.full}:${r.destSha}`);
        // LFS를 쓰는 프로젝트는 객체를 먼저 올린다(없으면 대상이 push를 거부함).
        // 통계는 늦게 갱신되어 0일 수 있으므로 .gitattributes로 먼저 판단하고, 거기 없을 때(LFS를 끈 뒤 이력에만 남은 경우)만 통계를 본다
        const lfs =
          (await usesLfs(dir, refs.map((r) => r.full))) ||
          ((await ctx.origin.get<{ statistics?: { lfs_objects_size?: number } }>(`/projects/${origin.id}?statistics=true`))?.statistics?.lfs_objects_size ?? 0) > 0;
        const lfsWarnings: string[] = [];
        let remotes: Promise<[LfsRemote, LfsRemote]> | undefined;
        const lfsRemotes = () =>
          (remotes ??= Promise.all([lfsRemote(ctx.origin, origin.path_with_namespace, false), lfsRemote(ctx.dest, destPath, true)]));
        const sendLfs = async (all: boolean) => {
          const [o, d] = await lfsRemotes();
          const w = await syncLfs(dir, o, d, all ? [] : refs.map((r) => r.full));
          if (w) lfsWarnings.push(w);
        };
        if (lfs) {
          reportRun(0, `${rel} · LFS 전송`);
          await sendLfs(false);
        }
        reportRun(0, `${rel} · git push`);
        const push = (specs: string[], ls: string[]) => pushRefs(dir, ctx.dest.gitUrl(destPath), ctx.dest.gitAuthEnv(), specs, ls);
        let pushed = await push(refspecs, leases);
        if (pushed.some(lfsRejected)) {
          dlog("repos.lfs-rejected", { project: rel, detected: lfs, rejected: pushed.filter(lfsRejected).length });
          // LFS 판정이 없음으로 나왔으면(통계 0·권한 등) 받은 LFS 객체를 모두 올리고 다시 push한다
          if (!lfs) {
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
              // 묶어 올릴 때 빠진 객체 하나로 LFS 전송이 통째로 실패했을 수 있어, 이 ref의 LFS 객체를 먼저 올린다
              await pushLfs(dir, (await lfsRemotes())[1], [r.ref]);
              const [one] = await push([`${r.ref}:${r.ref}`], leases.filter((l) => l.startsWith(`${r.ref}:`)));
              if (one) pushed = pushed.map((p) => (p.ref === r.ref ? one : p));
            }
          }
          // 그래도 거부된 ref가 있으면 대상에 없는 객체와 원본에서 받았는지를 직접 확인해 사유에 붙인다
          const diagnosis = pushed.some(lfsRejected) ? await diagnoseLfs(dir, { url: ctx.dest.gitUrl(destPath), auth: ctx.dest.gitAuthEnv() }) : "";
          const hint = [diagnosis, ...(lfsWarnings.length ? lfsWarnings : [LFS_MISSING_HINT])].filter(Boolean).join(" / ");
          pushed = pushed.map((r) => (lfsRejected(r) ? { ...r, summary: `${r.summary} — ${hint}` } : r));
        }
        if (created && origin.default_branch) {
          await ctx.dest.put(`/projects/${encodeURIComponent(destPath)}`, { default_branch: origin.default_branch });
        }
        if (whole) {
          const failed = pushed.filter((r) => !r.ok);
          results.push({
            key: whole.item.key,
            title: title(whole),
            ok: failed.length === 0,
            action: `${created ? "프로젝트 생성 + " : ""}ref ${pushed.length - failed.length}개 push`,
            message: failed.length ? failed.map((f) => `${f.ref} ${f.summary}`).join("; ") : undefined,
          });
          continue;
        }
        for (const e of live) {
          const r = pushed.find((x) => x.ref === fullRef(e.payload.ref!.kind, e.payload.ref!.name));
          results.push({
            key: e.item.key,
            title: title(e),
            ok: !!r?.ok,
            action: r?.ok ? "push" : "실패",
            message: r ? r.summary : "push 결과에 없음",
          });
        }
      } catch (err) {
        for (const e of group) {
          results.push({ key: e.item.key, title: title(e), ok: false, action: "실패", message: (err as Error).message });
        }
      } finally {
        if (cacheKey) removeOriginCache(cacheKey);
      }
    }
    report();
    return results;
  },
};

async function createProject(ctx: Ctx, rel: string, origin: ProjectInfo) {
  const parentRel = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
  const namespaceId = await ctx.ensureDestGroup(parentRel);
  await ctx.dest.post("/projects", {
    name: origin.name,
    path: origin.path,
    namespace_id: namespaceId,
    description: origin.description ?? undefined,
    visibility: origin.visibility,
  });
}
