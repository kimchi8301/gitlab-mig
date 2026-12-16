import { joinPath, STOPPED, type Ctx, type Entry, type KindModule, type ProjectInfo, type ProjectPair } from "../context";
import { isStopped, reportRun } from "../lanes";
import { pairByKey, refRelation } from "../diff-core";
import { fetchOrigin, lsRemote, pushRefs, syncLfs, usesLfs } from "../git";
import { GitLabError, mapLimit, type GitLab } from "../gitlab";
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

export const repos: KindModule<Payload> = {
  async plan(ctx) {
    const { projects: all } = await ctx.scopes();
    const projects = ctx.focus ? all.filter((p) => ctx.focus!.has(p.rel)) : all;
    const force = ctx.cfg.options.allowForcePush;
    const perProject = await mapLimit(projects, 4, async (pair): Promise<Entry<Payload>[]> => {
      if (!pair.origin) {
        return [
          {
            item: { key: `${pair.rel}::project`, scope: pair.rel, title: "프로젝트", status: "extra", changes: [], syncable: false },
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
          const relation =
            r.kind === "tag"
              ? "diverged"
              : refRelation(
                  p.origin.sha,
                  p.dest.sha,
                  await mergeBase(ctx.origin, pair.origin!.id, p.origin.sha, p.dest.sha),
                  await mergeBase(ctx.dest, pair.dest!.id, p.origin.sha, p.dest.sha),
                );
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
        reportRun(0, `${rel} · git fetch`);
        const dir = await fetchOrigin(
          `${ctx.direction}-${origin.id}`,
          ctx.origin.gitUrl(origin.path_with_namespace),
          ctx.origin.gitAuthEnv(),
        );
        const refs = whole ? [] : group.map((e) => ({ ...e.payload.ref!, full: fullRef(e.payload.ref!.kind, e.payload.ref!.name) }));
        const refspecs = whole ? ["refs/heads/*:refs/heads/*", "refs/tags/*:refs/tags/*"] : refs.map((r) => `${r.full}:${r.full}`);
        // 강제 push는 비교 때 본 커밋이 대상에 그대로 있을 때만 통과한다 (그 사이 올라온 커밋을 지우지 않는다)
        const leases = refs.filter((r) => r.force && r.destSha).map((r) => `${r.full}:${r.destSha}`);
        // LFS를 쓰는 프로젝트는 객체를 먼저 올린다(없으면 대상이 push를 거부함).
        // 통계는 늦게 갱신되어 0일 수 있으므로 .gitattributes로 먼저 판단하고, 거기 없을 때(LFS를 끈 뒤 이력에만 남은 경우)만 통계를 본다
        const lfs =
          (await usesLfs(dir, refs.map((r) => r.full))) ||
          ((await ctx.origin.get<{ statistics?: { lfs_objects_size?: number } }>(`/projects/${origin.id}?statistics=true`))?.statistics?.lfs_objects_size ?? 0) > 0;
        if (lfs) {
          reportRun(0, `${rel} · LFS 전송`);
          await syncLfs(
            dir,
            { url: ctx.origin.gitUrl(origin.path_with_namespace), auth: ctx.origin.gitAuthEnv() },
            { url: ctx.dest.gitUrl(destPath), auth: ctx.dest.gitAuthEnv() },
            refs.map((r) => r.full),
          );
        }
        reportRun(0, `${rel} · git push`);
        const pushed = await pushRefs(dir, ctx.dest.gitUrl(destPath), ctx.dest.gitAuthEnv(), refspecs, leases);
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
        for (const e of group) {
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
