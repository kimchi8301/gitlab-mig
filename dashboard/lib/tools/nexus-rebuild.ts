import { createHash } from "node:crypto";
import { isStopped, reportRun } from "../lanes";
import type { SyncResult } from "../types";
import type { ToolCtx } from "./context";
import { ToolError, type ToolHttp } from "./http";

/**
 * maven SNAPSHOT 파일을 경로 PUT 으로 올린 뒤 대상 maven-metadata.xml 이 원본과 맞지 않으면
 * `repository.maven.rebuild-metadata` 태스크(Repair - Rebuild Maven repository metadata)를 그 GAV 범위로 만들어 실행·완료 대기 후 지운다.
 * docs/migration-scripts/nexus/server/05-copy.sh 의 run_rebuild_metadata 와 같은 태스크(그 스크립트는 메타데이터를 옮기지 않아 저장소 전체를 다시 만든다).
 * - 필요 판단: 같은 실행에서 SNAPSHOT 내용 파일을 올렸고, 그 버전 디렉터리의 메타데이터를 이번에 쓰지 못했으며, 대상 메타데이터가 원본과 다를(없을) 때만.
 *   대시보드는 원본 메타데이터를 그대로 옮기므로 보통은 필요 없다(쓰지 못한 경우: 충돌·실패·미룸·원본에 메타데이터 없음)
 * - 태스크 생성 REST(`POST /v1/tasks`)는 3.70부터다. 없으면(404·405) 수동 실행 안내로 실패 처리한다
 */

export const REBUILD_TASK_TYPE = "repository.maven.rebuild-metadata";
/** 태스크 대기 간격·상한(테스트에서 줄인다) */
export const rebuildTiming = { pollMs: 3000, maxMs: 30 * 60_000 };

export type Written = { repo: string; path: string };

const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
const JSON_HEADERS = { Accept: "application/json", "Content-Type": "application/json" };

/** SNAPSHOT 버전 디렉터리(.../<artifactId>/<x-SNAPSHOT>/파일)의 GAV. 아니면 undefined */
export function snapshotGav(path: string): { groupId: string; artifactId: string; baseVersion: string; dir: string } | undefined {
  const parts = path.split("/");
  if (parts.length < 4 || !parts.at(-2)!.endsWith("-SNAPSHOT") || /(^|\/)maven-metadata\.xml$/.test(path)) return undefined;
  return { groupId: parts.slice(0, -3).join("."), artifactId: parts.at(-3)!, baseVersion: parts.at(-2)!, dir: dirOf(path) };
}

async function sha1Of(http: ToolHttp, url: string): Promise<string | null> {
  const res = await http.request("GET", url, { allow404: true });
  return res ? createHash("sha1").update(new Uint8Array(await res.arrayBuffer())).digest("hex") : null;
}

const metaUrl = (repo: string, dir: string) => `/repository/${encodeURIComponent(repo)}/${[...dir.split("/"), "maven-metadata.xml"].map(encodeURIComponent).join("/")}`;

type Task = { id: string; name?: string; currentState?: string; lastRun?: string | null; lastRunResult?: string | null };

/** 태스크 하나를 만들어 실행하고 끝날 때까지 기다린 뒤 지운다. 결과 문자열(OK 등) */
async function runTask(http: ToolHttp, name: string, properties: Record<string, string>): Promise<string> {
  const listed = await http.json<{ items?: Task[] }>(`/service/rest/v1/tasks?type=${encodeURIComponent(REBUILD_TASK_TYPE)}`);
  const remove = (id: string) => http.request("DELETE", `/service/rest/v1/tasks/${encodeURIComponent(id)}`, { allow404: true }).catch(() => null);
  // 앞 실행이 끊겨 남은 같은 이름 태스크는 지운다
  for (const t of listed.items ?? []) if (t.name === name) await remove(t.id);
  let id: string | undefined;
  try {
    const res = await http.request("POST", "/service/rest/v1/tasks", {
      body: JSON.stringify({ type: REBUILD_TASK_TYPE, name, enabled: true, notificationCondition: "FAILURE", frequency: { schedule: "manual" }, properties }),
      headers: JSON_HEADERS,
    });
    id = ((await res?.json().catch(() => ({}))) as { id?: string }).id;
  } catch (e) {
    if (e instanceof ToolError && (e.status === 404 || e.status === 405)) {
      throw new Error("대상에 태스크 생성 REST가 없음(3.70 미만): 대상 관리 화면에서 'Repair - Rebuild Maven repository metadata' 태스크를 이 저장소·GAV로 수동 실행하세요");
    }
    throw e;
  }
  id ??= (await http.json<{ items?: Task[] }>(`/service/rest/v1/tasks?type=${encodeURIComponent(REBUILD_TASK_TYPE)}`)).items?.find((t) => t.name === name)?.id;
  if (!id) throw new Error("만든 태스크의 id를 찾지 못함");
  try {
    const before = (await http.json<Task>(`/service/rest/v1/tasks/${encodeURIComponent(id)}`)).lastRun ?? null;
    await http.request("POST", `/service/rest/v1/tasks/${encodeURIComponent(id)}/run`);
    const started = Date.now();
    for (;;) {
      await new Promise((r) => setTimeout(r, rebuildTiming.pollMs));
      if (isStopped()) throw new Error("동기화 스위치를 꺼 태스크 완료를 기다리지 않음(대상에서 결과 확인)");
      const t = await http.json<Task>(`/service/rest/v1/tasks/${encodeURIComponent(id)}`);
      if (t.currentState !== "RUNNING" && (t.lastRun ?? null) !== before) return t.lastRunResult ?? "알 수 없음";
      if (Date.now() - started > rebuildTiming.maxMs) throw new Error(`${rebuildTiming.maxMs / 60_000}분 안에 끝나지 않음(대상에서 결과 확인)`);
    }
  } finally {
    await remove(id);
  }
}

/**
 * 이번 실행에서 쓴 파일(written)로 재빌드가 필요한 SNAPSHOT 버전을 찾아 태스크를 돌린다. 결과는 버전마다 한 줄.
 * 원본에는 메타데이터 GET 만 보낸다
 */
export async function rebuildSnapshots(ctx: ToolCtx, written: Written[]): Promise<SyncResult[]> {
  const metaWritten = new Set(written.filter((w) => /(^|\/)maven-metadata\.xml$/.test(w.path)).map((w) => `${w.repo}/${dirOf(w.path)}`));
  const targets = new Map<string, { repo: string; gav: NonNullable<ReturnType<typeof snapshotGav>> }>();
  for (const w of written) {
    const gav = snapshotGav(w.path);
    const k = gav && `${w.repo}/${gav.dir}`;
    if (gav && k && !metaWritten.has(k) && !targets.has(k)) targets.set(k, { repo: w.repo, gav });
  }
  const out: SyncResult[] = [];
  for (const [k, { repo, gav }] of targets) {
    if (isStopped()) break;
    const key = `task:rebuild-metadata:${k}`;
    const title = `${repo} · ${gav.groupId}:${gav.artifactId}:${gav.baseVersion} 메타데이터 재빌드`;
    try {
      // 대상 메타데이터가 원본과 같으면(원본 메타데이터를 이미 옮긴 상태) 다시 만들지 않는다
      const url = metaUrl(repo, gav.dir);
      const [o, d] = await Promise.all([sha1Of(ctx.origin, url), sha1Of(ctx.dest, url)]);
      if (o && o === d) continue;
      reportRun(0, title, key);
      const result = await runTask(ctx.dest, `dx-sync-rebuild-${repo}-${gav.artifactId}-${gav.baseVersion}`.slice(0, 200), {
        repositoryName: repo,
        groupId: gav.groupId,
        artifactId: gav.artifactId,
        baseVersion: gav.baseVersion,
        rebuildChecksums: "false",
        cascadeRebuild: "false",
      });
      out.push({ key, title, ok: result === "OK", action: "메타데이터 재빌드", message: result === "OK" ? undefined : `태스크 결과: ${result}` });
    } catch (e) {
      out.push({ key, title, ok: false, action: "메타데이터 재빌드", message: (e as Error).message });
    }
  }
  return out;
}
