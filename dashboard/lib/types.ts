export type Side = "source" | "target";
export type Direction = "forward" | "reverse";
export type Status = "same" | "missing" | "different" | "extra";

export type Change = { field: string; from: string; to: string };

export type DiffItem = {
  key: string;
  scope: string;
  title: string;
  status: Status;
  changes: Change[];
  syncable: boolean;
  note?: string;
};

export type SyncResult = {
  key: string;
  title: string;
  ok: boolean;
  action: string;
  message?: string;
};

export const KINDS = [
  "repos",
  "groups",
  "users",
  "members",
  "labels",
  "milestones",
  "issues",
  "mrs",
  "variables",
] as const;
export type Kind = (typeof KINDS)[number];

export const KIND_LABELS: Record<Kind, string> = {
  repos: "소스(브랜치·태그)",
  groups: "그룹",
  users: "사용자",
  members: "멤버",
  labels: "라벨",
  milestones: "마일스톤",
  issues: "이슈",
  mrs: "MR",
  variables: "CI/CD 변수",
};

export const STATUS_LABELS: Record<Status, string> = {
  same: "동일",
  missing: "대상에 없음",
  different: "다름",
  extra: "대상에만",
};

export type Summary = Record<Status, number> & { syncable: number };

export type GroupMapping = { source: string; target: string };

export type SidePublic = { url: string; tokenSet: boolean; tokenHint: string; fromEnv: boolean };

/** 동기화를 허용할 방향. off면 비교만 한다. */
export const SYNC_MODES = ["off", "forward", "reverse", "both"] as const;
export type SyncMode = (typeof SYNC_MODES)[number];

export const SYNC_MODE_LABELS: Record<SyncMode, string> = {
  off: "끔 (비교만)",
  forward: "source → target 만",
  reverse: "target → source 만 (롤백)",
  both: "양방향",
};

export const syncAllowed = (mode: SyncMode, direction: Direction) => mode === "both" || mode === direction;

export type Options = { syncMode: SyncMode; allowForcePush: boolean; preserveAuthor: boolean };

export type PublicConfig = {
  source: SidePublic;
  target: SidePublic;
  groupMappings: GroupMapping[];
  options: Options;
};

export type HistoryEntry = {
  id: string;
  at: string;
  direction: Direction;
  mapping: GroupMapping;
  kind: Kind;
  total: number;
  ok: number;
  failed: number;
  results: SyncResult[];
};

export type ConnectionTest = {
  side: Side;
  url: string;
  ok: boolean;
  version?: string;
  username?: string;
  isAdmin?: boolean;
  scopes?: string[];
  warnings: string[];
  error?: string;
};
