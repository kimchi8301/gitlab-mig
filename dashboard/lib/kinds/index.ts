import { isSelectable } from "../diff-core";
import { baselineKey, getBaseline, setBaselines, type Baseline } from "../baseline";
import { conflictReason, hashSnap } from "../conflict";
import { Ctx, STOPPED, UserError, type Entry, type KindModule } from "../context";
import { appendHistory, type RunEntry } from "../history";
import { loadConfig } from "../config";
import { runInLane, setPhase } from "../lanes";
import type { RunInfo } from "../status";
import { type DiffItem, type Kind, type Side } from "../types";
import { deployKeys } from "./deploy-keys";
import { groups } from "./groups";
import { issues } from "./issues";
import { mrs } from "./mrs";
import { repos } from "./repos";
import { labels, members, milestones, variables } from "./scoped";
import { users } from "./users";

// 종류마다 payload 타입이 달라 레지스트리에서는 unknown으로 다룬다
const MODULES = { repos, groups, users, members, labels, milestones, issues, mrs, variables, deploy_keys: deployKeys } as unknown as Record<
  Kind,
  KindModule<unknown>
>;

const sides = (ctx: Ctx): { origin: Side; dest: Side } =>
  ctx.direction === "forward" ? { origin: "source", dest: "target" } : { origin: "target", dest: "source" };

function snapshot(ctx: Ctx, entry: Entry<unknown>): Baseline | undefined {
  if (!entry.snap?.dest) return undefined;
  const { origin, dest } = sides(ctx);
  return { [origin]: hashSnap(entry.snap.origin), [dest]: hashSnap(entry.snap.dest) };
}

/** 비교 결과에 충돌 표시를 붙인다. "동일"로 확인된 항목은 그 상태를 기준선으로 남긴다. */
async function plan(ctx: Ctx, kind: Kind): Promise<Entry<unknown>[]> {
  const observedAt = Date.now();
  const entries = await MODULES[kind].plan(ctx);
  const { origin, dest } = sides(ctx);
  const fresh: [string, Baseline][] = [];
  for (const e of entries) {
    const snap = snapshot(ctx, e);
    if (!snap) continue;
    const key = baselineKey(ctx.mapping, kind, e.item.key);
    const base = getBaseline(key);
    if (e.item.status === "same") {
      // 양쪽이 같아졌으면 기준선을 지금 값으로 맞춘다(옛 기준선이 남으면 이후 한쪽만 바뀌어도 "양쪽에서 수정됨"이 된다)
      fresh.push([key, snap]);
    } else if (e.item.status === "different") {
      const reason = conflictReason(snap[origin]!, snap[dest]!, base?.[origin], base?.[dest], e.stamps);
      if (reason) e.item.conflict = reason;
    }
  }
  setBaselines(fresh, "gitlab", observedAt);
  return entries;
}

export async function runDiff(ctx: Ctx, kind: Kind): Promise<DiffItem[]> {
  return (await plan(ctx, kind)).map((e) => e.item);
}

// 대상에만 있는 항목은 충돌로 표시된 저장소 ref(삭제·되감기)만 쓸 수 있고, 충돌이라 사람이 직접 고른 수동 실행에서만 쓴다
const writable = isSelectable;

// 범위로 좁혀 비교할 수 있는 종류. 키의 "::" 앞이 범위다(소스·이슈·MR은 "프로젝트 경로::…", 라벨 등은 "group:경로::…"·"project:경로::…").
// 라벨 등은 루트 그룹 키가 "group:::이름"이라 종류 접두어의 ":" 뒤부터 찾는다(경로에는 ":"가 없다).
// 그룹·사용자는 키에 범위가 없어 전체를 비교한다
const FOCUSABLE = new Set<Kind>(["repos", "issues", "mrs", "labels", "milestones", "members", "variables", "deploy_keys"]);
const TYPED_SCOPE = new Set<Kind>(["labels", "milestones", "members", "variables", "deploy_keys"]);
export function focusOf(kind: Kind, keys: Iterable<string>): Set<string> | undefined {
  if (!FOCUSABLE.has(kind)) return undefined;
  const out = new Set<string>();
  for (const k of keys) {
    const i = k.indexOf("::", TYPED_SCOPE.has(kind) ? k.indexOf(":") + 1 : 0);
    // 형식이 다른 키가 섞이면 좁히지 않는다(빠뜨리는 것보다 전체 비교가 낫다)
    if (i < 0) return undefined;
    out.add(k.slice(0, i));
  }
  return out;
}

// 대상에 그룹·프로젝트를 만들 수 있는 종류. 쓴 뒤에는 함께 쓰는 그룹·프로젝트 목록을 다시 읽어야 한다
const CREATES_SCOPES = new Set<Kind>(["groups", "repos"]);

/**
 * 동기화를 실행하고 이력에 남길 내용을 돌려준다 (기록은 호출자가 한다).
 * 충돌 항목은 사람이 keys로 직접 고른 경우(manual)에만 덮어쓴다.
 * auto(스케줄러·push-relay)는 keys가 있어도 충돌 항목과 강제 push를 건너뛴다.
 * full(화면의 전체 동기화)은 화면에 보인 항목을 keys로 보내지만 고른 것이 아니므로, 비교 뒤 새로 생긴 충돌 항목은 건너뛴다.
 */
export function execute(ctx: Ctx, kind: Kind, keys?: string[], trigger: "manual" | "auto" = "manual", group?: string, full = false) {
  if (!ctx.cfg.options.syncEnabled) {
    throw new UserError("동기화가 꺼져 있습니다. 상단의 동기화 스위치를 켠 뒤 실행하세요.");
  }
  // 분기된 브랜치·태그를 덮어쓰는 강제 push는 사람이 확인하고 실행할 때만 한다
  if (trigger === "auto") ctx.cfg.options.allowForcePush = false;
  // GitLab 구역은 한 번에 하나(git 캐시·그룹 생성 순서를 공유). Jenkins·Nexus 실행과는 서로 기다리지 않는다
  return runInLane(
    "gitlab",
    "gitlab",
    // 전체 그룹 모드는 "전체 3/21 · 그룹"처럼 진행 위치를 넘긴다
    { kind, group: group ?? ctx.mapping.source, direction: ctx.direction, trigger, mapping: ctx.mapping },
    (r) => run(ctx, kind, r, keys, trigger, full),
    () => {
      const now = loadConfig().options;
      // 차례를 기다리는 동안 스위치를 껐으면 쓰지 않는다
      if (!now.syncEnabled) throw new UserError("대기하는 동안 동기화가 꺼져 실행하지 않았습니다.");
      // 기다리는 동안 강제 push 허용을 껐으면 따른다(비교는 이 뒤에 돌므로 대상 전용 ref 삭제·되감기·분기 덮어쓰기 항목이 쓸 수 없는 항목이 된다).
      // 켜는 쪽은 반영하지 않는다(자동 실행은 꺼진 채로 둔다)
      if (!now.allowForcePush) ctx.cfg.options.allowForcePush = false;
    },
  );
}

async function run(ctx: Ctx, kind: Kind, r: RunInfo, keys?: string[], trigger: "manual" | "auto" = "manual", full = false) {
  const step = (phase: RunInfo["phase"], items: number) => setPhase(r, phase, items);
  const mod = MODULES[kind];
  const wanted = keys ? new Set(keys) : null;
  // 선택 동기화는 고른 항목의 범위만 다시 비교한다(1건을 골라도 전체 프로젝트를 비교해 오래 걸리지 않게)
  if (wanted) ctx.focus = focusOf(kind, wanted);
  // 충돌 항목은 사람이 직접 고른 경우에만 쓴다(자동 실행·전체 동기화는 keys가 있어도 건너뜀)
  const picked = !!wanted && trigger === "manual" && !full;
  const candidates = (await plan(ctx, kind)).filter((e) => writable(e.item) && (!wanted || wanted.has(e.item.key)));
  const chosen = candidates.filter((e) => !e.item.conflict || picked);
  // 충돌이라 건너뛴 항목 수. 실패가 없어도 "완료"로만 보이지 않게 결과·상단에 함께 보인다
  const conflicts = candidates.length - chosen.length;
  step("write", chosen.length);
  const results = await mod.apply(ctx, chosen);
  // 실패한 항목도 그룹·프로젝트를 일부 만들었을 수 있어 쓰기를 시도했으면 비운다(검증·다음 종류가 방금 만든 것을 "대상에 없음"으로 보지 않게)
  if (chosen.length && CREATES_SCOPES.has(kind)) ctx.share.scopes = undefined;
  const done = new Set(results.filter((r) => r.ok).map((r) => r.key));
  if (done.size) {
    step("verify", chosen.length);
    // 쓴 뒤 양쪽을 다시 읽어 실제로 맞춰진 상태를 기준선으로 남긴다.
    // 기준선은 성공한 항목에만 남기므로 그 항목들의 범위만 다시 비교한다. 그룹·프로젝트 목록은 비교 때 읽은 것을 함께 쓴다
    const verifiedAt = Date.now();
    const after = new Ctx(ctx.cfg, ctx.direction, ctx.mapping);
    after.share = ctx.share;
    after.focus = focusOf(kind, done);
    try {
      const updates: [string, Baseline][] = [];
      for (const e of await mod.plan(after)) {
        const snap = done.has(e.item.key) ? snapshot(after, e) : undefined;
        if (snap) updates.push([baselineKey(after.mapping, kind, e.item.key), snap]);
      }
      setBaselines(updates, "gitlab", verifiedAt);
    } catch (e) {
      // 이미 쓴 결과는 그대로 돌려주고 이력에 남긴다. 기준선은 다음 비교에서 "동일"로 확인될 때 맞춰진다
      results.push({ key: "verify", title: "쓰기 후 검증", ok: false, action: "검증 실패", message: (e as Error).message });
    }
  }
  const ok = done.size;
  const stopped = results.filter((x) => x.action === STOPPED).length;
  return {
    direction: ctx.direction,
    mapping: ctx.mapping,
    kind,
    total: results.length,
    ok,
    failed: results.length - ok - stopped,
    stopped: stopped || undefined,
    // 고른 뒤 다시 비교해 보니 이미 맞춰졌거나 쓸 수 없게 된 항목 수
    skipped: keys ? Math.max(0, wanted!.size - chosen.length) : 0,
    conflicts,
    results,
  };
}

export async function runSync(ctx: Ctx, kind: Kind, keys?: string[], trigger: "manual" | "auto" = "manual", full = false): Promise<RunEntry> {
  const entry = await execute(ctx, kind, keys, trigger, undefined, full);
  return appendHistory(trigger === "auto" ? { ...entry, trigger } : entry);
}
