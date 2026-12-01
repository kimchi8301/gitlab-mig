export type Side = "source" | "target";
export type Direction = "forward" | "reverse";
export type Status = "same" | "missing" | "different" | "extra";

export type Change = { field: string; from: string; to: string };

export type DiffItem = {
  key: string;
  scope: string;
  /** 매핑 루트 기준 범위 경로(링크용). 없으면 scope가 곧 경로다 */
  scopeRel?: string;
  title: string;
  status: Status;
  changes: Change[];
  syncable: boolean;
  note?: string;
  /** 덮어쓰면 대상 쪽 수정이 사라지는 사유. 있으면 전체·자동 동기화에서 빠지고 직접 고른 경우에만 쓴다 */
  conflict?: string;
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

/** 앞 단계가 끝나야 뒤 단계가 되는 순서 (README의 권장 동기화 순서와 같다). 자동 동기화가 이 순서로 돈다 */
export const SYNC_ORDER: Kind[] = ["users", "groups", "repos", "members", "labels", "milestones", "issues", "mrs", "variables"];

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

export type Summary = Record<Status, number> & { syncable: number; conflict: number };

export type GroupMapping = { source: string; target: string };

export type SidePublic = { url: string; tokenSet: boolean; tokenHint: string; fromEnv: boolean };

export const MAX_INTERVAL_MINUTES = 1440;

export type Options = {
  /** 꺼져 있으면 어느 방향으로도 쓰지 않고 비교만 한다 */
  syncEnabled: boolean;
  /** 화면에서 고른 비교·수동 동기화 방향. 자동 동기화는 항상 source → target 이다 */
  direction: Direction;
  /** source → target 자동 동기화 주기(분). 0이면 버튼을 누를 때만 실행한다 */
  intervalMinutes: number;
  allowForcePush: boolean;
  preserveAuthor: boolean;
  /** 자동 동기화에 넣을 종류. 수동 비교·동기화와는 무관하다 */
  autoKinds: Kind[];
  /** 자동 동기화 범위. mappings: 설정한 그룹 매핑, all: 원본(source)의 최상위 그룹 전체(같은 경로끼리) */
  autoScope: AutoScope;
};

export const AUTO_SCOPES = ["mappings", "all"] as const;
export type AutoScope = (typeof AUTO_SCOPES)[number];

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
  /** 주기 실행이 남긴 기록에만 붙는다 */
  trigger?: "auto";
  total: number;
  ok: number;
  failed: number;
  /** 요청했지만 실행 시점에 대상이 아니어서 쓰지 않은 항목 수 */
  skipped?: number;
  results: SyncResult[];
};

/** 토큰 현황(읽기 전용). 토큰 값 자체는 API가 돌려주지 않아 포함하지 않는다. */
export type TokenOwner = { id: number; username: string; name: string; state: string; bot: boolean };

export type PatRow = {
  id: number;
  name: string;
  scopes: string[];
  active: boolean;
  revoked: boolean;
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string | null;
  user_id: number;
};

export type DeployTokenRow = {
  id: number;
  name: string;
  username: string;
  scopes: string[];
  expires_at: string | null;
  revoked: boolean;
  expired: boolean;
};

export type TokenReport = {
  side: Side;
  url: string;
  generatedAt: string;
  personal: PatRow[];
  deploy: DeployTokenRow[];
  owners: Record<number, TokenOwner>;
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
