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
  /** 크기(바이트). 소스(repos)는 원본 저장소(git + LFS, GitLab 통계 값이라 push 직후에는 늦게 반영될 수 있음), Nexus는 파일 */
  size?: number;
  /** 항목 종류(화면 필터용). 소스는 프로젝트·브랜치·태그, Jenkins는 job 클래스, Nexus는 확장자 */
  type?: string;
  /** 덮어쓰면 대상 쪽 수정이 사라지는 사유. 있으면 전체·자동 동기화에서 빠지고 직접 고른 경우에만 쓴다 */
  conflict?: string;
  /** 충돌 상세(화면 팝업용). 양쪽 값 비교 줄과 추정 원인 */
  conflictDetail?: { rows: Change[]; cause: string };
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
  "deploy_keys",
] as const;
export type Kind = (typeof KINDS)[number];

/** 앞 단계가 끝나야 뒤 단계가 되는 순서 (README의 권장 동기화 순서와 같다). 자동 동기화가 이 순서로 돈다 */
export const SYNC_ORDER: Kind[] = ["users", "groups", "repos", "members", "labels", "milestones", "issues", "mrs", "variables", "deploy_keys"];

/** GitLab 밖의 이관 도구. 그룹 매핑 대신 도구별 연결 쌍(ToolPair) 단위로 비교·동기화한다(lib/tools) */
export const TOOLS = ["jenkins", "nexus"] as const;
export type Tool = (typeof TOOLS)[number];
/** 이력·실행 상태에 남는 종류 (GitLab 종류 + 도구) */
export type AnyKind = Kind | Tool;

export const KIND_LABELS: Record<AnyKind, string> = {
  repos: "소스(브랜치·태그)",
  groups: "그룹",
  users: "사용자",
  members: "멤버",
  labels: "라벨",
  milestones: "마일스톤",
  issues: "이슈",
  mrs: "MR",
  variables: "CI/CD 변수",
  deploy_keys: "배포 키",
  jenkins: "Jenkins job",
  nexus: "Nexus 파일",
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
  /** 원본 MR ref(refs/merge-requests/<iid>/head)에만 있는 커밋을 대상 보관 태그(mr-archive/<iid>)로 올린다. 기본 꺼짐 */
  archiveMrRefs: boolean;
  /** 자동 동기화에 넣을 종류. 수동 비교·동기화와는 무관하다 */
  autoKinds: Kind[];
  /** 자동 동기화 범위. mappings: 설정한 그룹 매핑, all: 원본(source)의 최상위 그룹 전체(같은 경로끼리) */
  autoScope: AutoScope;
  /** 자동 동기화에 넣을 도구(Jenkins·Nexus). 기본은 비어 있음(수동만) */
  autoTools: Tool[];
};

/** 도구 한쪽 연결. token은 Jenkins API 토큰 또는 Nexus 비밀번호(사용자 토큰) */
export type ToolEndpoint = { url: string; user: string; token: string };
/** Nexus docker hosted 저장소 하나의 레지스트리 주소(docker 커넥터, 예: http://host:8083). 인증은 연결 쌍의 Nexus 계정을 쓴다 */
export type DockerRegistry = { repo: string; source: string; target: string };
/** from: 원본(source) proxy 저장소, to: 대상(target) hosted 저장소 */
export type ProxyCopy = { from: string; to: string };

/** 도구 연결 쌍. Jenkins는 환경별(dev·stg·prod)로 여러 개를 둘 수 있다 */
export type ToolPair = {
  name: string;
  source: ToolEndpoint;
  target: ToolEndpoint;
  /** Nexus 전용: 비교할 hosted 저장소 이름. 비어 있으면 hosted 저장소 전체 */
  repositories: string[];
  /** Nexus 전용: docker 저장소별 레지스트리 주소. 없는 저장소는 동기화 불가 안내 항목으로 보인다 */
  dockerRegistries?: DockerRegistry[];
  /** Nexus 전용: 원본 proxy 저장소의 캐시 파일을 대상 hosted 저장소로 올릴 짝(정방향만). 대상이 외부망에 못 나갈 때 씀 */
  proxyCopies?: ProxyCopy[];
  /** Nexus 전용: 대상에 새로 만드는 로컬 사용자의 초기 비밀번호(비밀번호는 옮길 수 없음). 저장만 하고 응답에 내려주지 않는다 */
  newUserPassword?: string;
};

export type ToolEndpointPublic = { url: string; user: string; tokenSet: boolean; tokenHint: string };
export type ToolPairPublic = {
  name: string;
  source: ToolEndpointPublic;
  target: ToolEndpointPublic;
  repositories: string[];
  dockerRegistries: DockerRegistry[];
  proxyCopies: ProxyCopy[];
  /** Nexus 신규 사용자 초기 비밀번호가 저장돼 있는지(값은 내려주지 않음) */
  newUserPasswordSet: boolean;
};

export const AUTO_SCOPES = ["mappings", "all"] as const;
export type AutoScope = (typeof AUTO_SCOPES)[number];

export type PublicConfig = {
  source: SidePublic;
  target: SidePublic;
  groupMappings: GroupMapping[];
  options: Options;
  jenkins: ToolPairPublic[];
  nexus: ToolPairPublic[];
};

export type HistoryEntry = {
  id: string;
  at: string;
  direction: Direction;
  /** 도구 종류는 { source: 쌍 이름, target: 쌍 이름 } */
  mapping: GroupMapping;
  kind: AnyKind;
  /** 주기 실행이 남긴 기록에만 붙는다 */
  trigger?: "auto";
  total: number;
  ok: number;
  failed: number;
  /** 요청했지만 실행 시점에 대상이 아니어서 쓰지 않은 항목 수 */
  skipped?: number;
  /** 실행당 건수·시간 상한이나 스위치 끄기로 다음 실행으로 넘긴 항목 수(Jenkins·Nexus) */
  remaining?: number;
  /** 스위치를 꺼 쓰지 않은 항목 수(실패로 세지 않음) */
  stopped?: number;
  /** 이력 파일 크기를 줄이려고 results에서 뺀 성공 항목 수 */
  omittedResults?: number;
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

/** Jenkins·Nexus 연결 테스트 결과 (연결 쌍 이름이 붙는다) */
export type ToolConnectionTest = ConnectionTest & { pair: string };
