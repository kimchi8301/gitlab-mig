import type { Change, DiffItem, Status, Summary } from "./types";

/** 비교용 정규화: null·빈값 통일, 배열 정렬, 개행 통일 */
export function norm(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map(norm).sort().join(", ");
  if (typeof v === "string") return v.replace(/\r\n/g, "\n").trimEnd();
  return String(v);
}

export function fieldChanges(
  origin: Record<string, unknown>,
  dest: Record<string, unknown>,
  secret: ReadonlySet<string> = new Set(),
): Change[] {
  const out: Change[] = [];
  for (const field of Object.keys(origin)) {
    const from = norm(origin[field]);
    const to = norm(dest[field]);
    if (from === to) continue;
    out.push(secret.has(field) ? { field, from: "(값 숨김)", to: "(값 다름)" } : { field, from, to });
  }
  return out;
}

export type Pair<T> = { key: string; origin?: T; dest?: T };

/** 키로 짝을 맞춘다. 원본 순서를 유지하고 대상에만 있는 항목을 뒤에 붙인다. */
export function pairByKey<T>(origin: T[], dest: T[], keyOf: (t: T) => string): Pair<T>[] {
  const destMap = new Map(dest.map((d) => [keyOf(d), d]));
  const pairs: Pair<T>[] = [];
  const seen = new Set<string>();
  for (const o of origin) {
    const key = keyOf(o);
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push({ key, origin: o, dest: destMap.get(key) });
  }
  for (const [key, d] of destMap) if (!seen.has(key)) pairs.push({ key, dest: d });
  return pairs;
}

export function statusOf(pair: { origin?: unknown; dest?: unknown }, changes: Change[]): Status {
  if (!pair.dest) return "missing";
  if (!pair.origin) return "extra";
  return changes.length ? "different" : "same";
}

export type RefRelation = "same" | "fast-forward" | "dest-ahead" | "diverged";

/**
 * 브랜치 관계 판정.
 * baseInOrigin: 원본 저장소에서 구한 두 SHA의 merge-base (원본에 대상 SHA가 없으면 null)
 * baseInDest: 대상 저장소에서 구한 merge-base (대상에 원본 SHA가 없으면 null)
 */
export function refRelation(
  originSha: string,
  destSha: string,
  baseInOrigin: string | null,
  baseInDest: string | null,
): RefRelation {
  if (originSha === destSha) return "same";
  if (baseInOrigin === destSha) return "fast-forward";
  if (baseInDest === originSha) return "dest-ahead";
  return "diverged";
}

export type MrLike = { iid: number; title: string; source_branch: string; target_branch: string };

/**
 * MR 짝 맞춤: iid와 브랜치가 같으면 우선(번호가 어긋난 것으로 보이면 제외), 남은 것은 (브랜치, 제목)으로 맞춘다.
 * 그래도 못 맞춘 것은 같은 브랜치 쌍 중 knownPair(기준선 등으로 같은 MR임이 확인됨)를 만족하는 대상이 하나뿐일 때만 맞춘다
 * (원본 제목만 바뀐 MR이 missing+extra로 갈라져 새로 만들어지지 않게).
 */
export function matchMrs<T extends MrLike>(
  origin: T[],
  dest: T[],
  knownPair?: (o: T, d: T) => boolean,
): { pairs: [T, T | undefined][]; extras: T[] } {
  const sig = (m: MrLike) => `${m.source_branch}\n${m.target_branch}`;
  const free = new Map(dest.map((d) => [d.iid, d]));
  const result = new Map<T, T | undefined>();
  // iid·브랜치 쌍이 같아도 제목이 다르면, 같은 브랜치 쌍에 원본 제목과 같은 다른 대상 MR이 있거나
  // 대상 제목과 같은 다른 원본 MR이 있을 때는 번호가 어긋난 것으로 보고 이 단계에서 짝짓지 않는다(아래 브랜치·제목 단계로 넘김)
  const misnumbered = (o: T, d: T) =>
    d.title !== o.title &&
    (dest.some((x) => x !== d && sig(x) === sig(o) && x.title === o.title) ||
      origin.some((x) => x !== o && sig(x) === sig(d) && x.title === d.title));
  for (const o of origin) {
    const d = free.get(o.iid);
    if (d && sig(d) === sig(o) && !misnumbered(o, d)) {
      result.set(o, d);
      free.delete(o.iid);
    }
  }
  for (const o of origin) {
    if (result.has(o)) continue;
    const d = [...free.values()].find((x) => sig(x) === sig(o) && x.title === o.title);
    if (d) free.delete(d.iid);
    result.set(o, d);
  }
  if (knownPair) {
    for (const o of origin) {
      if (result.get(o)) continue;
      const found = [...free.values()].filter((x) => sig(x) === sig(o) && knownPair(o, x));
      if (found.length !== 1) continue;
      free.delete(found[0].iid);
      result.set(o, found[0]);
    }
  }
  return { pairs: origin.map((o) => [o, result.get(o)]), extras: [...free.values()] };
}

export type NoteDelta = { kind: "same" } | { kind: "append"; from: number } | { kind: "conflict" };

/**
 * 대상 댓글이 원본 댓글의 앞부분과 (순서와 무관하게) 같은 내용이면 나머지만 추가한다.
 * 순서는 보지 않는다: 작성자 명의(sudo)로 쓴 댓글은 GitLab이 created_at을 버려 쓴 시각으로, 관리자 명의로 쓴 댓글은
 * 원래 시각으로 남아 대상의 시각순 목록이 원본과 어긋날 수 있다
 */
export function noteDelta(origin: string[], dest: string[]): NoteDelta {
  if (dest.length > origin.length) return { kind: "conflict" };
  const sorted = (xs: string[]) => xs.map(norm).sort();
  const head = sorted(origin.slice(0, dest.length));
  const have = sorted(dest);
  if (head.some((x, i) => x !== have[i])) return { kind: "conflict" };
  return origin.length === dest.length ? { kind: "same" } : { kind: "append", from: dest.length };
}

export function isActionable(i: DiffItem) {
  return i.syncable && !i.conflict && (i.status === "missing" || i.status === "different");
}

/**
 * 충돌 항목까지 포함해, 사람이 직접 골라 동기화할 수 있는 항목.
 * 대상에만 있는 항목은 충돌로 표시된 경우(강제 push를 켠 저장소 ref: 대상에서 삭제·되감기)만 고를 수 있다
 */
export function isSelectable(i: DiffItem) {
  return i.syncable && (i.status === "missing" || i.status === "different" || (i.status === "extra" && !!i.conflict));
}

export function summarize(items: DiffItem[]): Summary {
  const s: Summary = { same: 0, missing: 0, different: 0, extra: 0, syncable: 0, conflict: 0 };
  for (const i of items) {
    s[i.status]++;
    if (isActionable(i)) s.syncable++;
    if (i.conflict) s.conflict++;
  }
  return s;
}
