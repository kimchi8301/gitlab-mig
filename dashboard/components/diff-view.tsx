"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowRight, ArrowUp, ArrowUpDown, CircleCheck, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { useAppState, useOnSyncDone } from "@/components/app-state";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  api,
  destructiveCounts,
  diffAgeMinutes,
  failedRunAfterDiff,
  isOldDiff,
  isStaleDiff,
  useApi,
  useNow,
  useRecheckOnOpen,
  type DiffResponse,
} from "@/lib/client";
import { mappingLabel } from "@/lib/all-groups";
import { isActionable, isSelectable } from "@/lib/diff-core";
import { KIND_LABELS, STATUS_LABELS, TOOLS, type AnyKind, type DiffItem, type HistoryEntry, type Status, type Tool } from "@/lib/types";
import { laneBusy, laneOf } from "@/lib/status";
import { cn } from "@/lib/utils";

/** lib/tools/index.ts 의 NO_BASELINE 과 같은 값(서버 모듈을 클라이언트에 불러오지 않으려고 따로 둔다) */
const NO_BASELINE = "기준선 없음";

export const STATUS_STYLE: Record<Status, string> = {
  same: "border-transparent bg-muted text-muted-foreground",
  missing: "border-transparent bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
  different: "border-transparent bg-blue-100 text-blue-900 dark:bg-blue-950 dark:text-blue-200",
  extra: "border-transparent bg-violet-100 text-violet-900 dark:bg-violet-950 dark:text-violet-200",
};

const CONFLICT_STYLE = "border-transparent bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200";

const fmtSize = (n?: number) =>
  n === undefined ? "" : n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : n < 1024 ** 3 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`;
const clip = (s: string) => (s.length > 70 ? `${s.slice(0, 70)}…` : s) || "(없음)";

const allLabel = (d: DiffResponse) => (d.groups?.length ? `최상위 그룹 ${d.groups.length}개` : "인스턴스 전체");

const arrow = (d: string) => (d === "forward" ? "source → target" : "target → source");

// 전체 그룹 모드는 root가 비고 rel이 루트 포함 경로다
const scopeUrl = (side: DiffResponse["origin"], rel: string) => `${side.url}/${[side.root, rel].filter(Boolean).join("/")}`;

/** 범위(그룹·프로젝트)를 GitLab 화면으로 연다. 항목이 있는 쪽만 링크한다 */
function ScopeLinks({ item, data }: { item: DiffItem; data: DiffResponse }) {
  if (!item.scope) return null;
  const rel = item.scopeRel ?? item.scope;
  const main = item.status === "extra" ? data.dest : data.origin;
  const other = item.status === "same" || item.status === "different" ? data.dest : null;
  const cls = "hover:text-foreground underline-offset-2 hover:underline";
  return (
    <>
      <a href={scopeUrl(main, rel)} target="_blank" rel="noreferrer" className={cls} title={`${main.side}에서 열기`}>
        {item.scope}
      </a>
      {other && (
        <a href={scopeUrl(other, rel)} target="_blank" rel="noreferrer" className={cn(cls, "ml-2 text-[10px]")}>
          {other.side}↗
        </a>
      )}
    </>
  );
}

const isTool = (k: AnyKind): k is Tool => TOOLS.includes(k as Tool);

const ALL_SCOPES = "__all__";

const MB = 1024 * 1024;
/** 크기 필터 구간(저장소 크기, 바이트). 모름은 크기 통계를 읽지 못한 프로젝트 */
const SIZE_BUCKETS = [
  { value: "lt10", label: "10 MB 미만", match: (n?: number) => n !== undefined && n < 10 * MB },
  { value: "10-100", label: "10~100 MB", match: (n?: number) => n !== undefined && n >= 10 * MB && n < 100 * MB },
  { value: "100-1g", label: "100 MB~1 GB", match: (n?: number) => n !== undefined && n >= 100 * MB && n < 1024 * MB },
  { value: "ge1g", label: "1 GB 이상", match: (n?: number) => n !== undefined && n >= 1024 * MB },
  { value: "unknown", label: "크기 모름", match: (n?: number) => n === undefined },
] as const;


const STATUS_ORDER: Record<Status, number> = { missing: 0, different: 1, extra: 2, same: 3 };
const CONFLICT = "conflict";

type SortCol = "scope" | "size" | "title" | "status";
const compareBy: Record<SortCol, (a: DiffItem, b: DiffItem) => number> = {
  scope: (a, b) => a.scope.localeCompare(b.scope, "ko"),
  // 크기를 모르는 항목은 방향과 관계없이 뒤에 둔다(아래 sort에서 처리)
  size: (a, b) => (a.size ?? 0) - (b.size ?? 0),
  title: (a, b) => a.title.localeCompare(b.title, "ko", { numeric: true }),
  status: (a, b) => Number(!a.conflict) - Number(!b.conflict) || STATUS_ORDER[a.status] - STATUS_ORDER[b.status],
};

function sortItems(list: DiffItem[], sort: { col: SortCol; dir: 1 | -1 } | null) {
  if (!sort) return list;
  const cmp = compareBy[sort.col];
  return [...list].sort((a, b) => {
    if (sort.col === "size" && (a.size === undefined) !== (b.size === undefined)) return a.size === undefined ? 1 : -1;
    // 같은 값끼리는 범위·항목 순으로 둬 순서가 흔들리지 않게 한다
    return sort.dir * cmp(a, b) || a.scope.localeCompare(b.scope, "ko") || a.title.localeCompare(b.title, "ko", { numeric: true });
  });
}

/** 누르면 오름차순 → 내림차순 → 정렬 해제(서버 순서) */
function SortHead({
  col,
  sort,
  onSort,
  className,
  children,
}: {
  col: SortCol;
  sort: { col: SortCol; dir: 1 | -1 } | null;
  onSort: (s: { col: SortCol; dir: 1 | -1 } | null) => void;
  className?: string;
  children: ReactNode;
}) {
  const on = sort?.col === col;
  const Icon = !on ? ArrowUpDown : sort.dir === 1 ? ArrowUp : ArrowDown;
  return (
    <TableHead className={className} aria-sort={!on ? "none" : sort.dir === 1 ? "ascending" : "descending"}>
      <button
        type="button"
        className={cn("hover:text-foreground inline-flex items-center gap-1", on && "text-foreground")}
        onClick={() => onSort(!on ? { col, dir: 1 } : sort.dir === 1 ? { col, dir: -1 } : null)}
      >
        {children}
        <Icon className={cn("size-3", !on && "opacity-40")} />
      </button>
    </TableHead>
  );
}

/**
 * 그룹이나 방향을 바꾸면 선택과 최근 실행 결과를 비운다 (같은 키가 다른 방향에 체크된 채 남지 않게).
 * Jenkins·Nexus는 상단 그룹 대신 pair(연결 쌍 번호)를 쓴다.
 */
export function DiffView({ kind, pair = 0 }: { kind: AnyKind; pair?: number }) {
  const { mappingIndex, direction } = useAppState();
  const scope = isTool(kind) ? pair : mappingIndex;
  return <DiffTable key={`${scope}:${direction}`} kind={kind} pair={pair} />;
}

/**
 * 대상에 없음·다름인데 고를 수 없는 항목을 비고의 사유(":" 앞부분)별로 센다.
 * 상태 배지 건수와 동기화 건수가 왜 다른지 보여 준다(예: 병합된 MR은 API로 만들 수 없음)
 */
function blockedReasons(items: DiffItem[]) {
  const m = new Map<string, number>();
  for (const i of items) {
    if ((i.status !== "missing" && i.status !== "different") || isSelectable(i)) continue;
    const reason = i.note?.split(":")[0].trim() || "사유 없음";
    m.set(reason, (m.get(reason) ?? 0) + 1);
  }
  const list = [...m].sort((a, b) => b[1] - a[1]);
  return { total: list.reduce((n, [, c]) => n + c, 0), list };
}

/** 비교 표의 한 행. props가 같으면 다시 그리지 않는다(상태 폴링마다 수천 행을 다시 그리지 않게) */
const DiffRow = memo(function DiffRow({
  item,
  data,
  kind,
  sized,
  checked,
  now,
  onToggle,
  onDetail,
}: {
  item: DiffItem;
  data: DiffResponse;
  kind: AnyKind;
  sized: boolean;
  checked: boolean;
  now?: { badge: string; title?: string };
  onToggle: (key: string, on: boolean) => void;
  onDetail: (item: DiffItem) => void;
}) {
  return (
    <TableRow
      data-status={item.status}
      data-active={!!now || undefined}
      className={cn(now && "bg-sky-50 dark:bg-sky-950/40")}
    >
      <TableCell>
        <Checkbox
          aria-label={`${item.title} 선택`}
          checked={checked}
          onCheckedChange={(on) => onToggle(item.key, on === true)}
        />
      </TableCell>
      <TableCell className="text-muted-foreground font-mono text-xs">
        <ScopeLinks item={item} data={data} />
      </TableCell>
      {sized && (
        <TableCell
          className="text-muted-foreground text-right font-mono text-xs whitespace-nowrap"
          title={kind === "repos" ? "원본 저장소 크기(git + LFS)" : "파일 크기"}
        >
          {fmtSize(item.size)}
        </TableCell>
      )}
      <TableCell className="max-w-72 truncate font-medium" title={item.title}>
        {item.title}
      </TableCell>
      <TableCell>
        <Badge className={STATUS_STYLE[item.status]}>{STATUS_LABELS[item.status]}</Badge>{" "}
        {item.conflict && (
          <button type="button" title="충돌 내용 보기" onClick={() => onDetail(item)}>
            <Badge className={cn(CONFLICT_STYLE, "cursor-pointer underline-offset-2 hover:underline")}>충돌 ⓘ</Badge>
          </button>
        )}
        {now && (
          <Badge variant="outline" className="gap-1" title={now.title}>
            <Loader2 className="size-3 animate-spin" />
            {now.badge}
          </Badge>
        )}
      </TableCell>
      <TableCell className="text-xs whitespace-normal">
        {item.changes.map((c) => (
          <div key={c.field} title={`${c.from}\n→\n${c.to}`}>
            <span className="text-muted-foreground">{c.field}:</span> {clip(c.from)}{" "}
            <span className="text-muted-foreground">→</span> {clip(c.to)}
          </div>
        ))}
      </TableCell>
      <TableCell className="text-muted-foreground text-xs whitespace-normal">
        {item.conflict && <div className="text-red-700 dark:text-red-300">{item.conflict}</div>}
        {item.note}
      </TableCell>
    </TableRow>
  );
});

function DiffTable({ kind, pair }: { kind: AnyKind; pair: number }) {
  const { config, configError, mappingIndex: groupChoice, direction, status, refreshStatus } = useAppState();
  const tool = isTool(kind);
  const mappingIndex = tool ? pair : groupChoice;
  const ready = !!config && (tool ? pair < config[kind].length : mappingIndex === "all" || config.groupMappings.length > 0);
  const url = ready ? `/api/diff?kind=${kind}&mapping=${mappingIndex}&direction=${direction}` : null;
  const { data, savedAt, error, loading, reload } = useApi<DiffResponse>(url);
  // 서버가 세는 비교 진행률(상태 조회 주기마다 갱신). 같은 비교를 다른 화면이 먼저 보냈어도 보인다
  const serverPct = status?.compares?.[`${kind}|${mappingIndex}|${direction}`];
  const pct = loading ? serverPct : undefined;
  // 다른 화면(개요의 전체 다시 비교 등)이 같은 비교를 돌리고 있으면 함께 받는다. 서버는 같은 비교를 하나로 묶으므로 부하는 늘지 않는다
  // 서버 비교가 새로 시작된 순간에만 붙는다(내 비교가 막 끝난 뒤 상태 조회에 남은 값으로 다시 비교를 거듭 보내지 않게)
  const serverComparing = serverPct !== undefined;
  const wasComparing = useRef(serverComparing);
  useEffect(() => {
    if (serverComparing && !wasComparing.current && !loading) reload();
    wasComparing.current = serverComparing;
  }, [serverComparing, loading, reload]);

  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [showSame, setShowSame] = useState(false);
  // 범위(프로젝트·그룹)와 검색어로 표를 좁혀, 대상별로 골라 선택 동기화할 수 있게 한다
  const [scopeFilter, setScopeFilter] = useState(ALL_SCOPES);
  const [query, setQuery] = useState("");
  const [sizeFilter, setSizeFilter] = useState(ALL_SCOPES);
  const [typeFilter, setTypeFilter] = useState(ALL_SCOPES);
  const [statusFilter, setStatusFilter] = useState(ALL_SCOPES);
  const [detail, setDetail] = useState<DiffItem | null>(null);
  const [sort, setSort] = useState<{ col: SortCol; dir: 1 | -1 } | null>(null);
  const [confirm, setConfirm] = useState<{ keys: string[]; all: boolean } | null>(null);
  const [running, setRunning] = useState(false);
  const [requestedAt, setRequestedAt] = useState(0);
  const [lastRun, setLastRun] = useState<HistoryEntry | null>(null);

  // 자동 실행이나 다른 화면·탭의 동기화가 끝나면 표가 옛 상태로 남지 않게 다시 비교한다.
  // 이 화면에서 실행한 직후에는 이미 다시 비교하고 있으므로 겹쳐 보내지 않는다.
  // 같은 구역의 실행이 모두 끝난 뒤 한 번만 다시 비교한다(전체 그룹 자동 실행처럼 짧은 실행이 이어질 때 비교를 거듭 보내지 않게)
  useOnSyncDone(() => !loading && reload(), { kind, whenIdle: true, group: tool ? config?.[kind]?.[pair]?.name : undefined });
  // 저장해 둔 비교가 마지막 동기화보다 먼저 보낸 것이면 다시 비교한다(실행이 끝날 때 이 화면이 없었거나 서버를 다시 시작한 경우)
  const staleSaved = isStaleDiff(data, savedAt, status?.lastWrite) && !(status && laneBusy(status, laneOf(kind))) && !loading && !running;
  useEffect(() => {
    if (staleSaved) reload();
  }, [staleSaved, reload]);
  // 오래된 결과(원본의 새 커밋 등은 lastWrite로 알 수 없다)나 성공 없이 끝난 실행 뒤의 결과는 화면을 열 때 한 번 다시 비교한다
  useRecheckOnOpen({ data, savedAt, status, busy: (!!status && laneBusy(status, laneOf(kind))) || running, loading, reload });
  const now = useNow();
  const ageMin = diffAgeMinutes(data, savedAt, now);
  const old = isOldDiff(data, savedAt, now);
  const failedAfter = failedRunAfterDiff(data, savedAt, status?.recent);

  // 상태 폴링(1~3초)마다 다시 그려지므로, 수천 행의 필터·정렬·집계는 입력이 바뀔 때만 다시 계산한다
  const items = useMemo(() => data?.items ?? [], [data]);
  const base = useMemo(() => {
    const selectable = items.filter(isSelectable);
    return {
      actionable: items.filter(isActionable),
      // 충돌 항목은 전체 선택·전체 동기화에는 들어가지 않고, 하나씩 직접 골라야 한다
      selectableKeys: new Set(selectable.map((i) => i.key)),
      itemKeys: new Set(items.map((i) => i.key)),
      conflictKeys: new Set(items.filter((i) => i.conflict).map((i) => i.key)),
      noBaseline: selectable.filter((i) => i.conflict?.startsWith(NO_BASELINE)).map((i) => i.key),
      statusCounts: Object.fromEntries((["missing", "different", "extra", "same"] as const).map((st) => [st, items.filter((i) => i.status === st).length])),
      blockedReasons: blockedReasons(items),
    };
  }, [items]);
  // 상태 필터로 "동일"을 고르면 스위치와 관계없이 동일 항목을 보여준다
  const withSame = showSame || statusFilter === "same";
  const facets = useMemo(() => {
    const listed = withSame ? items : items.filter((i) => i.status !== "same");
    const count = (key: (i: DiffItem) => string | undefined) => {
      const m = new Map<string, number>();
      for (const i of listed) {
        const k = key(i);
        if (k) m.set(k, (m.get(k) ?? 0) + 1);
      }
      return m;
    };
    const scopeCounts = count((i) => i.scope);
    const typeCounts = count((i) => i.type);
    return {
      listed,
      scopeCounts,
      typeCounts,
      scopes: [...scopeCounts.keys()].sort(),
      types: [...typeCounts.keys()].sort((a, b) => a.localeCompare(b, "ko")),
      sizeCounts: SIZE_BUCKETS.map((b) => listed.filter((i) => b.match(i.size)).length),
    };
  }, [items, withSame]);
  const { listed, scopes, types } = facets;
  const scopeOn = scopeFilter !== ALL_SCOPES && facets.scopeCounts.has(scopeFilter);
  // 크기는 소스(저장소)와 Nexus(파일)만 있다. 항목 종류는 서버가 준 type(소스: 프로젝트·브랜치·태그, Jenkins: job 클래스, Nexus: 확장자)
  const sized = kind === "repos" || kind === "nexus";
  const sizeBucket = sized ? SIZE_BUCKETS.find((b) => b.value === sizeFilter) : undefined;
  const typeOn = typeFilter !== ALL_SCOPES && facets.typeCounts.has(typeFilter);
  const statusOn = statusFilter !== ALL_SCOPES;
  const q = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      sortItems(
        listed.filter(
          (i) =>
            (!scopeOn || i.scope === scopeFilter) &&
            (!sizeBucket || sizeBucket.match(i.size)) &&
            (!typeOn || i.type === typeFilter) &&
            (!statusOn || (statusFilter === CONFLICT ? !!i.conflict : i.status === statusFilter)) &&
            (!q || i.title.toLowerCase().includes(q) || i.scope.toLowerCase().includes(q)),
        ),
        sort,
      ),
    [listed, scopeOn, scopeFilter, sizeBucket, typeOn, typeFilter, statusOn, statusFilter, q, sort],
  );
  // 머리줄 체크는 보이는 항목만 고르고 푼다(필터 밖에서 고른 항목은 그대로 둔다)
  // 충돌 항목은 머리줄 전체 선택에 넣지 않는다(하나씩 직접 고름). 동일 항목도 넣지 않는다
  const visiblePickable = useMemo(() => visible.filter((i) => !i.conflict && i.status !== "same"), [visible]);
  const visibleKeys = useMemo(() => new Set(visible.map((i) => i.key)), [visible]);
  // 모든 행을 고를 수 있다. 쓸 수 없는 항목(안내·같음·대상에만 있음 등)은 서버가 건너뛰고 확인창에 건수를 보인다
  const { selectableKeys, itemKeys } = base;
  const picked = useMemo(() => [...selected].filter((k) => itemKeys.has(k)), [selected, itemKeys]);
  // 행의 체크·충돌 보기 콜백은 참조를 고정해 바뀌지 않은 행을 다시 그리지 않게 한다
  const toggle = useCallback((key: string, on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  if (configError) return null; // 사유는 상단에 표시된다
  if (config && !ready) {
    if (tool) {
      return (
        <Alert>
          <AlertTitle>{KIND_LABELS[kind]} 연결이 없습니다</AlertTitle>
          <AlertDescription>설정 화면의 {kind === "jenkins" ? "Jenkins" : "Nexus"} 연결에서 source·target 주소와 계정을 등록하세요.</AlertDescription>
        </Alert>
      );
    }
    return (
      <Alert>
        <AlertTitle>그룹 매핑이 없습니다</AlertTitle>
        <AlertDescription>설정 화면에서 source·target 연결과 그룹 매핑을 먼저 등록하세요.</AlertDescription>
      </Alert>
    );
  }

  const { actionable, conflictKeys, noBaseline } = base;
  // 표가 잘려 있으면(도구) 전체 동기화 건수는 서버 요약의 값을 쓴다
  const fullCount = tool && data?.truncated ? (data.summary.syncable ?? actionable.length) : actionable.length;
  // 강제 push를 켜고 고른 대상 전용 ref(삭제)·"대상이 앞섬" 브랜치(되감기). 확인창에서 경고한다
  const destructive = confirm ? destructiveCounts(items, confirm.keys) : { remove: 0, rewind: 0 };
  const filtered = visible.length !== listed.length || scopeOn || !!sizeBucket || typeOn || statusOn || !!q;
  const allPicked = visiblePickable.length > 0 && visiblePickable.every((i) => selected.has(i.key));
  const hiddenPicked = picked.filter((k) => !visibleKeys.has(k)).length;
  const blocked = !config?.options.syncEnabled;
  // 서버는 구역(GitLab·Jenkins·Nexus)마다 따로 실행한다. 이 표와 같은 구역(도구는 같은 연결)의 실행만 이 화면을 잠근다.
  // 새로고침했거나 다른 탭·자동 실행이 돌고 있어도 여기서 알 수 있게 한다
  const pairName = tool ? config?.[kind]?.[pair]?.name : undefined;
  const serverRun =
    status?.runs.find((r) => r.lane === laneOf(kind) && (!tool || r.group === pairName)) ?? null;
  const mine =
    running &&
    !!serverRun &&
    serverRun.kind === kind &&
    serverRun.trigger === "manual" &&
    Date.parse(serverRun.startedAt) >= requestedAt - 1000;
  // 지금 쓰는 범위(프로젝트 등)와 하는 일. 서버 실행의 detail이 "범위 · 단계" 꼴이다(lib/kinds/repos.ts)
  const writing = serverRun && serverRun.kind === kind && serverRun.phase === "write" ? serverRun : null;
  // 도구는 지금 쓰는 항목 키(current)로, GitLab 소스는 detail 앞부분의 프로젝트로 행을 찾는다
  const nowScope = writing && !writing.current ? writing.detail?.split(" · ")[0] : undefined;
  const isNow = (i: DiffItem) => (writing?.current ? i.key === writing.current : i.scope === nowScope);
  const nowText = writing?.detail ? `지금: ${writing.detail}${writing.transfer ? ` · ${writing.transfer}` : ""}` : null;
  const nowBadge = writing?.current ? (writing.transfer ?? "쓰는 중") : (writing?.detail?.split(" · ")[1] ?? "처리 중");
  // 다시 비교하는 동안의 표는 옛 상태라서, 그 건수로 동기화를 다시 누르지 못하게 한다
  const locked = running || loading || !!serverRun;
  const hint = running
    ? null
    : !config
      ? null
      : blocked
        ? "동기화가 꺼져 있어 비교만 합니다. 상단의 동기화 스위치를 켜면 버튼을 쓸 수 있습니다."
        : serverRun
          ? `${KIND_LABELS[serverRun.kind]} 동기화(${serverRun.trigger === "auto" ? "자동" : "수동"}, ${serverRun.group})가 서버에서 실행 중입니다. 끝나면 표를 다시 비교하고 버튼이 풀립니다.${writing ? ` (${writing.progress}/${writing.items}건${nowText ? ` · ${nowText}` : ""})` : ""}`
          : null;

  const run = async (keys: string[] | undefined, full = false) => {
    setConfirm(null);
    setRunning(true);
    setRequestedAt(Date.now());
    // 서버가 요청을 받아 실행 상태를 바꾼 직후에 한 번 읽어 단계 표시가 늦지 않게 한다
    setTimeout(refreshStatus, 400);
    // 표를 비교한 매핑(옛 저장 결과에 없으면 화면 설정의 매핑)
    const shownMapping = !tool && typeof mappingIndex === "number" ? (data?.scope ?? config?.groupMappings[mappingIndex]) : undefined;
    try {
      const result = await api<HistoryEntry>("/api/sync", {
        method: "POST",
        // 도구는 연결 이름을, GitLab 그룹 매핑은 표를 비교한 매핑의 source·target 경로를 함께 보내
        // 그 사이 다른 탭에서 순서가 바뀌거나 지워졌으면 서버가 거부하게 한다
        body: {
          kind,
          mapping: mappingIndex,
          direction,
          keys,
          full: full || undefined,
          pair: tool ? config?.[kind][pair]?.name : undefined,
          source: shownMapping?.source,
          target: shownMapping?.target,
        },
      });
      setLastRun(result);
      setSelected(new Set());
      const skipped =
        (result.skipped ? ` · 건너뜀 ${result.skipped}건` : "") + (result.remaining ? ` · 다음 실행으로 넘김 ${result.remaining}건` : "");
      if (result.failed) toast.error(`동기화 완료: 성공 ${result.ok}건, 실패 ${result.failed}건${skipped}`);
      else if (!result.total) toast.info(`쓴 항목이 없습니다${skipped} (이미 맞춰졌거나 대상이 아님)`);
      else toast.success(`동기화 완료: 성공 ${result.ok}건${skipped}`);
    } catch (e) {
      // fetch 자체가 실패하면(TypeError) 요청은 서버에 전달돼 계속 실행 중일 수 있다
      toast.error(
        e instanceof TypeError
          ? "서버 응답을 받지 못했습니다. 서버에서는 계속 실행 중일 수 있으니 상단 상태 줄과 이력에서 결과를 확인하세요."
          : (e as Error).message,
        { duration: 10_000 },
      );
    } finally {
      setRunning(false);
      refreshStatus();
      reload();
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        {data && (
          <div className="flex items-center gap-2 text-sm">
            <Badge variant="outline">{data.origin.side}</Badge>
            <span className="text-muted-foreground font-mono text-xs">{data.pair ?? (data.all ? allLabel(data) : data.origin.root)}</span>
            <ArrowRight className="size-4" />
            <Badge variant="outline">{data.dest.side}</Badge>
            <span className="text-muted-foreground font-mono text-xs">{data.pair || data.all ? "같은 경로" : data.dest.root}</span>
          </div>
        )}
        {data &&
          (["missing", "different", "extra", "same"] as const).map((s) => (
            <Badge key={s} className={STATUS_STYLE[s]}>
              {STATUS_LABELS[s]} {data.summary[s]}
            </Badge>
          ))}
        {!!data?.summary.conflict && <Badge className={CONFLICT_STYLE}>충돌 {data.summary.conflict}</Badge>}
        {savedAt && (
          <span className="text-muted-foreground text-xs" title="저장한 결과입니다. 최신 상태는 다시 비교를 누르세요.">
            {new Date(savedAt).toLocaleString("ko-KR", { hour12: false })} 비교
          </span>
        )}
        <div className="ml-auto flex items-center gap-3">
          <div className="flex items-center gap-2">
            <Switch id={`same-${kind}`} checked={showSame} onCheckedChange={setShowSame} />
            <Label htmlFor={`same-${kind}`} className="text-sm font-normal">
              동일 항목 표시
            </Label>
          </div>
          <Button variant="outline" size="sm" onClick={reload} disabled={loading || running}>
            <RefreshCw className={cn(loading && "animate-spin")} /> {loading && data ? `다시 비교 중…${pct !== undefined ? ` ${pct}%` : ""}` : "다시 비교"}
          </Button>
          {tool && noBaseline.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              title="기준선이 없어 충돌로 둔 항목을 모두 체크합니다. 내용을 확인한 뒤 선택 동기화하세요."
              onClick={() => setSelected(new Set([...selected, ...noBaseline]))}
            >
              기준선 없음 {noBaseline.length}건 선택
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={!picked.length || locked || blocked}
            onClick={() => setConfirm({ keys: picked, all: false })}
          >
            선택 동기화 ({picked.length})
          </Button>
          <Button
            size="sm"
            // 도구의 역방향(온프레미스에 쓰기)은 서버가 고른 항목만 받는다
            disabled={!fullCount || locked || blocked || (tool && direction === "reverse")}
            title={tool && direction === "reverse" ? "역방향은 항목을 골라 선택 동기화로만 실행합니다" : undefined}
            onClick={() => setConfirm({ keys: actionable.map((i) => i.key), all: true })}
          >
            {running && <Loader2 className="animate-spin" />}
            {running ? "동기화 중…" : data ? `전체 동기화 (${fullCount})` : "전체 동기화"}
          </Button>
        </div>
      </div>

      {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
      {base.blockedReasons.total > 0 && (
        <p className="text-muted-foreground text-xs" title="대상에 없거나 다르지만 이 화면에서 쓸 수 없는 항목입니다. 행의 비고에 사유가 있습니다.">
          동기화 불가 {base.blockedReasons.total}건: {base.blockedReasons.list.map(([r, n]) => `${r} ${n}건`).join(" · ")}
        </p>
      )}
      {data && listed.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {scopes.length > 1 && (
            <Select value={scopeOn ? scopeFilter : ALL_SCOPES} onValueChange={setScopeFilter}>
              <SelectTrigger size="sm" className="w-72" aria-label="범위 필터">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_SCOPES}>전체 범위 ({scopes.length})</SelectItem>
                {scopes.map((sc) => (
                  <SelectItem key={sc} value={sc}>
                    {sc} ({facets.scopeCounts.get(sc)})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {sized && (
            <Select value={sizeBucket ? sizeFilter : ALL_SCOPES} onValueChange={setSizeFilter}>
              <SelectTrigger size="sm" className="w-36" aria-label="크기 필터">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_SCOPES}>전체 크기</SelectItem>
                {SIZE_BUCKETS.map((b, n) => (
                  <SelectItem key={b.value} value={b.value}>
                    {b.label} ({facets.sizeCounts[n]})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {types.length > 1 && (
            <Select value={typeOn ? typeFilter : ALL_SCOPES} onValueChange={setTypeFilter}>
              <SelectTrigger size="sm" className="w-40" aria-label="항목 필터">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_SCOPES}>전체 항목</SelectItem>
                {types.map((t) => (
                  <SelectItem key={t} value={t}>
                    {t} ({facets.typeCounts.get(t)})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Select value={statusOn ? statusFilter : ALL_SCOPES} onValueChange={setStatusFilter}>
            <SelectTrigger size="sm" className="w-32" aria-label="상태 필터">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_SCOPES}>전체 상태</SelectItem>
              {(["missing", "different", "extra", "same"] as const).map((st) => (
                <SelectItem key={st} value={st}>
                  {STATUS_LABELS[st]} ({base.statusCounts[st]})
                </SelectItem>
              ))}
              <SelectItem value={CONFLICT}>충돌 ({conflictKeys.size})</SelectItem>
            </SelectContent>
          </Select>
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="항목·범위 검색"
            aria-label="항목 검색"
            className="h-8 w-56"
          />
          {filtered && (
            <>
              <span className="text-muted-foreground text-xs">
                {visible.length} / {listed.length}건 표시
              </span>
              <Button variant="ghost" size="sm" onClick={() => {
                  setScopeFilter(ALL_SCOPES);
                  setSizeFilter(ALL_SCOPES);
                  setTypeFilter(ALL_SCOPES);
                  setStatusFilter(ALL_SCOPES);
                  setQuery("");
                }}>
                필터 해제
              </Button>
            </>
          )}
          {hiddenPicked > 0 && <span className="text-xs text-orange-700 dark:text-orange-300">필터 밖 선택 {hiddenPicked}건 포함</span>}
        </div>
      )}
      {!!data?.truncated && (
        <p className="text-muted-foreground text-xs">
          차이 항목이 많아 앞 {items.length}건만 보여줍니다(나머지 {data.truncated}건). 전체 동기화는 서버가 다시 비교해 전체를 대상으로 하며, 실행 한 번에
          정해진 건수까지만 쓰고 나머지는 다음 실행에서 이어 씁니다.
        </p>
      )}
      {showSame && data?.sameOmitted && (
        <p className="text-muted-foreground text-xs">동일 항목이 {data.summary.same}건이라 목록에서 뺐습니다. 차이 항목만 보여줍니다.</p>
      )}

      {running && (
        <Alert>
          <AlertTitle className="flex items-center gap-2">
            <Loader2 className="size-4 animate-spin" /> 동기화 요청을 처리하고 있습니다
          </AlertTitle>
          <AlertDescription>
            {!serverRun
              ? "서버 응답을 기다리고 있습니다."
              : !mine
                ? `먼저 시작된 ${KIND_LABELS[serverRun.kind]} 동기화(${serverRun.trigger === "auto" ? "자동" : "수동"})가 끝나면 이어서 실행합니다.`
                : serverRun.phase === "compare"
                  ? "쓸 항목을 다시 확인하고 있습니다."
                  : serverRun.phase === "write"
                    ? `${KIND_LABELS[kind]} ${serverRun.items}건을 대상에 쓰고 있습니다(${serverRun.progress}건 처리).${nowText ? ` ${nowText}` : ""}`
                    : `쓰기는 끝났습니다(${serverRun.items}건). 양쪽을 다시 읽어 결과를 확인하고 있으며, 끝나면 결과가 여기에 표시됩니다.`}
          </AlertDescription>
        </Alert>
      )}

      {data && !loading && (old || failedAfter) && (
        <Alert className="border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200" data-stale>
          <AlertTitle>
            {old ? `${ageMin}분 전 비교 결과 — 그 뒤 원본 변경은 반영되지 않음, 다시 비교 필요` : "이 비교 뒤 성공 없이 끝난 동기화가 있었음 — 다시 비교 필요"}
          </AlertTitle>
          <AlertDescription className="text-amber-900 dark:text-amber-200">
            {old && failedAfter && <p>이 비교 뒤 성공 없이 끝난(실패·중단) 동기화도 있었습니다.</p>}
            <p>
              {failedAfter
                ? "끊긴 실행은 대상을 일부만 바꿨을 수 있어 표의 상태(특히 \"동일\")가 지금과 다를 수 있습니다. "
                : "\"동일\"로 보이는 항목도 지금은 다를 수 있습니다. "}
              다시 비교를 누르세요.
            </p>
          </AlertDescription>
        </Alert>
      )}

      {error && (
        <Alert variant="destructive">
          <AlertTitle>비교 실패</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {lastRun && (
        <Alert variant={lastRun.failed ? "destructive" : "default"}>
          <AlertTitle>
            최근 실행 ({new Date(lastRun.at).toLocaleTimeString("ko-KR", { hour12: false })} · {arrow(lastRun.direction)} ·{" "}
            {mappingLabel(lastRun.mapping)}): 성공 {lastRun.ok}건 · 실패 {lastRun.failed}건
            {!!lastRun.skipped && ` · 건너뜀 ${lastRun.skipped}건`}
          </AlertTitle>
          <AlertDescription>
            {!!lastRun.skipped && <p>건너뛴 항목은 실행 시점에 이미 맞춰져 있었거나 쓸 수 없는 상태였습니다.</p>}
            {lastRun.results.length === 0 && <p>쓴 항목이 없습니다.</p>}
            <ul className="list-disc pl-4">
              {lastRun.results.map((r) => (
                <li key={r.key}>
                  {r.title} — {r.action}
                  {!r.ok && r.message ? `: ${r.message}` : ""}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {!data && loading ? (
        <div className="flex flex-col gap-2">
          <p className="text-muted-foreground text-xs" role="status">
            비교 중{pct !== undefined ? ` ${pct}%` : "…"}
          </p>
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : data && filtered && visible.length === 0 ? (
        <div className="text-muted-foreground rounded-lg border border-dashed py-12 text-center text-sm">필터에 맞는 항목이 없습니다.</div>
      ) : data && visible.length === 0 ? (
        <div className="text-muted-foreground flex flex-col items-center gap-2 rounded-lg border border-dashed py-12 text-sm">
          <CircleCheck className="size-6 text-emerald-600" />
          {items.length === 0 ? "비교할 항목이 없습니다." : `차이가 없습니다. (동일 ${data.summary.same}건)`}
        </div>
      ) : data ? (
        <div className={cn("rounded-lg border", loading && "opacity-60")} aria-busy={loading}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-10">
                  <Checkbox
                    aria-label="보이는 항목 전체 선택(충돌·동일 제외)"
                    checked={allPicked}
                    onCheckedChange={(on) => {
                      const next = new Set(selected);
                      for (const i of visiblePickable) {
                        if (on) next.add(i.key);
                        else next.delete(i.key);
                      }
                      setSelected(next);
                    }}
                  />
                </TableHead>
                <SortHead col="scope" sort={sort} onSort={setSort}>
                  범위
                </SortHead>
                {sized && (
                  <SortHead col="size" sort={sort} onSort={setSort} className="text-right">
                    크기
                  </SortHead>
                )}
                <SortHead col="title" sort={sort} onSort={setSort}>
                  항목
                </SortHead>
                <SortHead col="status" sort={sort} onSort={setSort}>
                  상태
                </SortHead>
                <TableHead>
                  차이 ({data.origin.side} → {data.dest.side})
                </TableHead>
                <TableHead>비고</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((item) => {
                const now = isNow(item);
                return (
                  <DiffRow
                    key={item.key}
                    item={item}
                    data={data}
                    kind={kind}
                    sized={sized}
                    checked={selected.has(item.key)}
                    // 지금 쓰는 행에만 진행 문구를 넘겨, 진행이 바뀔 때 그 행만 다시 그린다
                    now={now ? { badge: nowBadge, title: nowText ?? undefined } : undefined}
                    onToggle={toggle}
                    onDetail={setDetail}
                  />
                );
              })}
            </TableBody>
          </Table>
        </div>
      ) : null}

      <Dialog open={!!detail} onOpenChange={(open) => !open && setDetail(null)}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="text-base">
              충돌 내용: {detail?.scope} · {detail?.title}
            </DialogTitle>
            <DialogDescription>{detail?.conflict}</DialogDescription>
          </DialogHeader>
          {detail && (
            <div className="flex flex-col gap-3 text-sm">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-muted-foreground text-left">
                    <th className="w-20 py-1 font-normal"></th>
                    <th className="py-1 font-normal">{data?.origin.side}</th>
                    <th className="py-1 font-normal">{data?.dest.side}</th>
                  </tr>
                </thead>
                <tbody>
                  {(detail.conflictDetail?.rows ?? detail.changes).map((c) => (
                    <tr key={c.field} className="border-t align-top">
                      <td className="text-muted-foreground py-1 pr-2">{c.field}</td>
                      <td className="py-1 pr-2 font-mono break-all">{c.from.length > 300 ? clip(c.from) : c.from || "(없음)"}</td>
                      <td className="py-1 font-mono break-all">{c.to.length > 300 ? clip(c.to) : c.to || "(없음)"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {detail.conflictDetail?.cause && (
                <p className="rounded-md bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                  추정 원인: {detail.conflictDetail.cause}
                </p>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={!!confirm} onOpenChange={(open) => !open && setConfirm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {KIND_LABELS[kind]} {confirm?.all ? fullCount : confirm?.keys.length}건 동기화
            </DialogTitle>
            <DialogDescription>
              {data?.origin.side}({data?.origin.url})의 내용을 {data?.dest.side}({data?.dest.url})에 씁니다. 대상의
              기존 값은 덮어쓰며{destructive.remove + destructive.rewind > 0 ? "," : ", 삭제는 하지 않습니다."}
              {destructive.remove + destructive.rewind > 0 && (
                <span className="font-medium text-red-700 dark:text-red-300">
                  {" "}
                  대상에서{" "}
                  {[
                    destructive.remove > 0 && `${destructive.remove}건 삭제(대상에만 있는 브랜치·태그)`,
                    destructive.rewind > 0 && `${destructive.rewind}건 되감기(대상이 앞선 브랜치를 원본 커밋으로)`,
                  ]
                    .filter(Boolean)
                    .join("·")}
                  를 합니다. 대상에만 있는 커밋은 사라집니다.
                </span>
              )}
              {tool && confirm?.all && data?.maxPerRun && fullCount > data.maxPerRun && (
                <span className="mt-2 block">
                  이번 실행은 최대 {data.maxPerRun}건만 쓰고, 나머지는 다음 실행(자동 동기화 또는 다시 전체 동기화)에서 이어서 씁니다.
                </span>
              )}
              {confirm?.all && conflictKeys.size > 0 && (
                <span className="mt-2 block">
                  충돌 항목 {conflictKeys.size}건은 제외됩니다. 덮어쓰려면 표에서 직접 체크해 &quot;선택 동기화&quot;를 누르세요.
                </span>
              )}
              {!confirm?.all && confirm?.keys.some((k) => !selectableKeys.has(k)) && (
                <span className="mt-2 block">
                  고른 항목 중 {confirm.keys.filter((k) => !selectableKeys.has(k)).length}건은 지금 쓸 수 없는 항목(비고 참고)이라 서버가 건너뜁니다.
                </span>
              )}
              {confirm?.keys.some((k) => conflictKeys.has(k)) && (
                <span className="mt-2 block font-medium text-red-700 dark:text-red-300">
                  충돌 항목 {confirm.keys.filter((k) => conflictKeys.has(k)).length}건이 포함되어 있습니다. 대상에서 수정한 내용
                  {tool ? "(대상에서 지운 항목은 다시 생성)" : "(분기된 브랜치는 대상에만 있는 커밋)"}이 사라집니다.
                </span>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(null)}>
              취소
            </Button>
            <Button
              className={cn(direction === "reverse" && "bg-orange-600 hover:bg-orange-600/90")}
              // 도구의 전체 동기화는 키를 보내지 않는다. 서버가 다시 비교해 충돌 아닌 항목을 고르고 실행당 상한만큼 쓴다(표가 잘려 있어도 전체가 대상)
              // GitLab 전체 동기화는 보인 항목을 키로 보내되 full로 알려, 비교 뒤 새로 생긴 충돌 항목은 서버가 쓰지 않게 한다
              onClick={() => confirm && run(tool && confirm.all ? undefined : confirm.keys, confirm.all)}
            >
              {data?.dest.side}에 쓰기
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
