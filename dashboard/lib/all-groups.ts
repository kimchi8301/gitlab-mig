import type { DiffItem, GroupMapping, Kind, SyncResult } from "./types";

/**
 * "전체 그룹" 모드: 설정한 매핑 대신 원본 인스턴스의 최상위 그룹을 모두 같은 경로끼리 짝지어 비교·동기화한다.
 * 백업·복원으로 옮겨 source와 target의 그룹 경로가 같다는 전제다.
 * 여기에는 GitLab을 부르지 않는 순수 함수만 둔다(실행은 kinds/all.ts).
 */
export const ALL = "all";

/** 인스턴스 전체를 한 번에 비교하는 종류. 매핑마다 돌리지 않고 한 번만 돌린다 */
export const INSTANCE_KINDS: readonly Kind[] = ["users"];

/** 매핑과 무관한 종류(사용자)를 전체 모드로 돌릴 때 쓰는 매핑. 이력과 기준선 키에 이 값이 남는다 */
export const ALL_MAPPING: GroupMapping = { source: "*", target: "*" };

/** 그룹 경로에 쓸 수 없는 문자라서 매핑 루트와 항목 키를 가르는 데 쓴다 */
const SEP = "|";

/** 원본·대상 최상위 그룹 경로를 같은 경로끼리 짝짓는다. 대상에만 있는 경로는 따로 돌려준다 */
export function pairTopGroups(origin: string[], dest: string[]): { mappings: GroupMapping[]; destOnly: string[] } {
  const o = [...new Set(origin)].sort((a, b) => a.localeCompare(b));
  const have = new Set(o);
  return {
    mappings: o.map((p) => ({ source: p, target: p })),
    destOnly: [...new Set(dest)].filter((p) => !have.has(p)).sort((a, b) => a.localeCompare(b)),
  };
}

export const prefixKey = (root: string, key: string) => `${root}${SEP}${key}`;

/** 접두사 붙은 키를 매핑 루트별로 나눈다. 접두사가 없는 키는 받지 않는다 */
export function splitKeys(keys: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const k of keys) {
    const at = k.indexOf(SEP);
    if (at <= 0) throw new Error(`전체 그룹 모드의 키에 그룹 접두사가 없습니다: ${k}`);
    const root = k.slice(0, at);
    const list = out.get(root) ?? [];
    list.push(k.slice(at + 1));
    out.set(root, list);
  }
  return out;
}

const ROOT_LABEL = "(루트 그룹)";

/** 매핑 하나의 비교 항목을 전체 목록에 넣을 수 있게 키는 루트 접두사, 범위는 루트 포함 경로로 바꾼다 */
export function scopeItem(root: string, item: DiffItem): DiffItem {
  const rel = item.scopeRel ?? item.scope;
  const scope = rel ? `${root}/${rel}` : root;
  return { ...item, key: prefixKey(root, item.key), scope, scopeRel: scope };
}

/** 동기화 결과의 키·제목에 그룹 경로를 붙인다 */
export function scopeResult(root: string, r: SyncResult): SyncResult {
  const title = r.title.startsWith(ROOT_LABEL) ? root + r.title.slice(ROOT_LABEL.length) : `${root}/${r.title}`;
  return { ...r, key: prefixKey(root, r.key), title };
}

/** 대상에만 있는 최상위 그룹을 그룹 종류 목록에 "대상에만"으로 보이게 한다 */
export function destOnlyGroupItem(root: string): DiffItem {
  return {
    key: prefixKey(root, "group:"),
    scope: root,
    scopeRel: root,
    title: ROOT_LABEL,
    status: "extra",
    changes: [],
    syncable: false,
    note: "원본에 없는 최상위 그룹",
  };
}

export const mappingLabel = (m: GroupMapping) =>
  m.source === ALL_MAPPING.source ? "전체 그룹" : m.source === m.target ? m.source : `${m.source} ↔ ${m.target}`;
