import { randomUUID } from "node:crypto";
import {
  ALL_MAPPING,
  INSTANCE_KINDS,
  destOnlyGroupItem,
  pairTopGroups,
  prefixKey,
  scopeItem,
  scopeResult,
  splitKeys,
} from "../all-groups";
import { loadConfig, type Config } from "../config";
import { Ctx, scheduledForDeletion, UserError } from "../context";
import { mapLimit, type GitLab } from "../gitlab";
import { appendHistory, type RunEntry } from "../history";
import type { DiffItem, Direction, GroupMapping, Kind, SyncResult } from "../types";
import { execute, runDiff } from "./index";

/** 매핑(최상위 그룹)을 동시에 몇 개까지 비교할지. 매핑 안에서도 이미 병렬로 읽으므로 작게 둔다 */
const MAPPING_PARALLEL = 2;

export async function topPaths(gl: GitLab): Promise<string[]> {
  const groups = await gl.getAll<{ full_path: string } & Parameters<typeof scheduledForDeletion>[0]>("/groups", {
    top_level_only: true,
    all_available: true,
  });
  // 삭제 예약된 최상위 그룹은 곧 사라지므로 매핑을 만들지 않는다
  return groups.filter((g) => !scheduledForDeletion(g)).map((g) => g.full_path);
}

/** 원본(방향 기준) 최상위 그룹마다 같은 경로의 매핑을 만든다. withDest면 대상에만 있는 경로도 구한다 */
export async function topLevelMappings(cfg: Config, direction: Direction, withDest: boolean) {
  const probe = new Ctx(cfg, direction, ALL_MAPPING);
  const [origin, dest] = await Promise.all([topPaths(probe.origin), withDest ? topPaths(probe.dest) : Promise.resolve([])]);
  return pairTopGroups(origin, dest);
}

const isInstanceKind = (kind: Kind) => INSTANCE_KINDS.includes(kind);

/** 매핑마다 기존 Ctx로 비교해 합친다. 기준선은 매핑별 키를 그대로 쓰므로 그룹별 모드와 공유된다 */
export async function runDiffAll(cfg: Config, direction: Direction, kind: Kind): Promise<{ items: DiffItem[]; groups: string[] }> {
  if (isInstanceKind(kind)) return { items: await runDiff(new Ctx(cfg, direction, ALL_MAPPING), kind), groups: [] };
  const { mappings, destOnly } = await topLevelMappings(cfg, direction, kind === "groups");
  const per = await mapLimit(mappings, MAPPING_PARALLEL, async (m) => {
    try {
      return (await runDiff(new Ctx(cfg, direction, m), kind)).map((i) => scopeItem(m.source, i));
    } catch (e) {
      (e as Error).message = `[${m.source}] ${(e as Error).message}`;
      throw e;
    }
  });
  const items = per.flat();
  if (kind === "groups") items.push(...destOnly.map(destOnlyGroupItem));
  return { items, groups: mappings.map((m) => m.source) };
}

/**
 * keys가 있으면 접두사로 매핑별로 나누고, 없으면 원본 최상위 그룹 전체를 돈다.
 * 매핑마다 기존 execute를 불러 직렬화·syncEnabled·충돌 규칙을 그대로 따르고, 이력도 매핑별로 남긴다.
 * 돌려주는 값은 화면 표시용 합계이며 이력에는 따로 남기지 않는다. full(전체 동기화)이면 keys가 있어도 충돌 항목은 건너뛴다.
 */
export async function runSyncAll(cfg: Config, direction: Direction, kind: Kind, keys?: string[], full = false): Promise<RunEntry> {
  if (!loadConfig().options.syncEnabled) {
    throw new UserError("동기화가 꺼져 있습니다. 상단의 동기화 스위치를 켠 뒤 실행하세요.");
  }
  if (isInstanceKind(kind)) {
    return appendHistory(await execute(new Ctx(cfg, direction, ALL_MAPPING), kind, keys, "manual", "전체 그룹", full));
  }
  let jobs: [GroupMapping, string[] | undefined][];
  if (keys) {
    let split: Map<string, string[]>;
    try {
      split = splitKeys(keys);
    } catch (e) {
      throw new UserError((e as Error).message);
    }
    jobs = [...split].map(([root, ks]) => [{ source: root, target: root }, ks]);
  } else {
    jobs = (await topLevelMappings(cfg, direction, false)).mappings.map((m) => [m, undefined]);
  }
  const sum = { total: 0, ok: 0, failed: 0, skipped: 0, stopped: 0, conflicts: 0, results: [] as SyncResult[] };
  for (let i = 0; i < jobs.length; i++) {
    const [m, ks] = jobs[i];
    try {
      const entry = await execute(new Ctx(cfg, direction, m), kind, ks, "manual", `전체 ${i + 1}/${jobs.length} · ${m.source}`, full);
      // 쓸 것이 없던 그룹까지 이력에 남기면 최상위 그룹 수만큼 빈 줄이 쌓이므로 뺀다
      if (entry.total > 0 || entry.skipped || entry.conflicts) appendHistory(entry);
      sum.total += entry.total;
      sum.ok += entry.ok;
      sum.failed += entry.failed;
      sum.skipped += entry.skipped;
      sum.stopped += entry.stopped ?? 0;
      sum.conflicts += entry.conflicts;
      sum.results.push(...entry.results.map((r) => scopeResult(m.source, r)));
    } catch (e) {
      // 차례를 기다리거나 도는 동안 스위치를 껐으면 실패로 세지 않고 남은 그룹은 실행하지 않는다
      if (!loadConfig().options.syncEnabled) break;
      sum.total++;
      sum.failed++;
      sum.results.push({ key: prefixKey(m.source, "run"), title: m.source, ok: false, action: "실행 실패", message: (e as Error).message });
    }
  }
  const { stopped, ...rest } = sum;
  return { id: randomUUID(), at: new Date().toISOString(), direction, mapping: ALL_MAPPING, kind, ...rest, stopped: stopped || undefined };
}
