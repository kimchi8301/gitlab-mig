"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowLeft, ArrowRight, GitBranch, History, KeyRound, LayoutDashboard, ListChecks, Loader2, Package, Settings, Workflow } from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useAppState } from "@/components/app-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { ALL, mappingLabel } from "@/lib/all-groups";
import { autoOverdueMinutes, laneHeadline, LANES, type Lane, type SyncStatus } from "@/lib/status";
import { KIND_LABELS, MAX_INTERVAL_MINUTES } from "@/lib/types";
import { cn } from "@/lib/utils";

const NAV = [
  { href: "/", label: "개요", icon: LayoutDashboard },
  { href: "/repos", label: "소스 싱크", icon: GitBranch },
  { href: "/metadata", label: "메타데이터", icon: ListChecks },
  { href: "/jenkins", label: "Jenkins job", icon: Workflow },
  { href: "/nexus", label: "Nexus 파일", icon: Package },
  { href: "/tokens", label: "토큰 현황", icon: KeyRound },
  { href: "/history", label: "이력", icon: History },
  { href: "/settings", label: "설정", icon: Settings },
];

const clock = (iso: string) => new Date(iso).toLocaleTimeString("ko-KR", { hour12: false });

const PHASE_TEXT = { compare: "쓸 항목 확인 중", write: "쓰는 중", verify: "쓰기 완료 · 결과 확인 중" };

const LANE_LABEL: Record<Lane, string> = { gitlab: "GitLab", jenkins: "Jenkins", nexus: "Nexus" };

const RESULT_TEXT = { ok: "완료", failed: "실패 있음(이력 참고)", stopped: "중단됨", interrupted: "중단(서버 재시작, 이력 참고)" };

/** 구역 하나의 상태: 실행 중인 작업(여러 개일 수 있음), 대기 건수, 다음·최근 자동 실행 */
function LaneStatusText({ lane, status, enabled, interval }: { lane: Lane; status: SyncStatus; enabled: boolean; interval: number }) {
  const runs = status.runs.filter((r) => r.lane === lane);
  const ls = status.lanes[lane];
  // 실패·중단(서버 재시작)이 있으면 뒤에 끝난 다른 종류의 "완료"보다 먼저 보인다
  const head = laneHeadline(status.recent?.[lane]);
  const recent = head?.run;
  const overdue = autoOverdueMinutes(ls);
  return (
    <span className="flex flex-wrap items-center gap-x-2" data-lane={lane}>
      <span className="font-semibold">{LANE_LABEL[lane]}</span>
      {runs.length ? (
        runs.map((run) => (
          <span key={run.id} className="flex items-center gap-1">
            <Loader2 className="size-3.5 animate-spin" />
            {KIND_LABELS[run.kind]} · {PHASE_TEXT[run.phase]}
            {run.phase === "write" ? ` (${run.progress}/${run.items}건${run.detail ? ` · ${run.detail}` : ""}${run.transfer ? ` · ${run.transfer}` : ""})` : run.phase === "verify" ? ` (${run.items}건)` : ""} ·{" "}
            {run.trigger === "auto" ? "자동" : "수동"} · {run.direction === "forward" ? "→" : "← 역방향"} · {run.group} ·{" "}
            {clock(run.startedAt)} 시작
          </span>
        ))
      ) : (
        <span className="text-emerald-800/80 dark:text-emerald-300/80">대기 중</span>
      )}
      {/* 실행한 화면을 떠났어도 결과를 알 수 있게 최근에 끝난 실행을 남긴다(서버 메모리. 서버 재시작으로 끊긴 실행은 기동 때 이력에서 다시 넣는다) */}
      {!runs.length && recent && (
        <span>
          · 최근 끝남: {KIND_LABELS[recent.kind]} · {recent.trigger === "auto" ? "자동" : "수동"} · {recent.group} ·{" "}
          <span className={cn((recent.result === "failed" || recent.result === "interrupted") && "font-semibold text-red-700 dark:text-red-300")}>
            {RESULT_TEXT[recent.result]}
            {recent.ok !== undefined && ` (성공 ${recent.ok}${recent.failed ? ` · 실패 ${recent.failed}` : ""})`}
          </span>
          {!!recent.conflicts && <span className="font-semibold text-amber-700 dark:text-amber-300"> · 충돌로 건너뜀 {recent.conflicts}</span>}{" "}
          · {recent.result === "interrupted" && recent.startedAt ? `${clock(recent.startedAt)} 시작` : clock(recent.endedAt)}
          {head.others > 0 && <span className="font-semibold text-red-700 dark:text-red-300"> · 그 밖의 실패·중단 {head.others}건(이력 참고)</span>}
        </span>
      )}
      {!!ls.queued && <span>· 차례 기다림 {ls.queued}건</span>}
      {overdue !== undefined && (
        <span className="font-semibold text-amber-700 dark:text-amber-300">
          · 자동 회차가 {overdue}분째 끝나지 않음(멈췄을 수 있음. 실행 상태·이력 확인)
        </span>
      )}
      {enabled && interval > 0 && !ls.autoRunning && ls.nextAutoAt && <span>· 다음 자동 {clock(ls.nextAutoAt)}</span>}
      {ls.lastAuto && (
        <span>
          · 최근 자동{ls.lastAuto.pair ? `(${ls.lastAuto.pair})` : ""} {clock(ls.lastAuto.at)}({ls.lastAuto.secs}초) 성공 {ls.lastAuto.ok}
          {ls.lastAuto.failed > 0 && <span className="font-semibold text-red-700 dark:text-red-300"> 실패 {ls.lastAuto.failed}(이력 참고)</span>}
          {!!ls.lastAuto.conflicts && <span className="font-semibold text-amber-700 dark:text-amber-300"> · 충돌로 건너뜀 {ls.lastAuto.conflicts}</span>}
        </span>
      )}
    </span>
  );
}

/**
 * 지금 무엇을 하고 있는지 보여주는 줄. 동기화가 켜져 있거나, 꺼졌어도 실행이 남아 있으면 나온다.
 * GitLab·Jenkins·Nexus는 서로 기다리지 않고 따로 돌므로 구역마다 한 덩어리로 보여준다.
 */
function SyncStatusBar({
  status,
  error,
  enabled,
  interval,
}: {
  status: SyncStatus | null;
  error: boolean;
  enabled: boolean;
  interval: number;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-emerald-200 bg-emerald-50 px-6 py-1.5 text-xs text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"
    >
      {error ? (
        <span className="font-medium text-red-700 dark:text-red-300">
          서버 실행 상태를 읽지 못했습니다. 실행 중인 동기화가 있는지 알 수 없으니 서버가 떠 있는지 확인하세요.
        </span>
      ) : !status ? (
        <span className="font-medium">실행 상태 확인 중…</span>
      ) : (
        <>
          {LANES.map((lane) => (
            <LaneStatusText key={lane} lane={lane} status={status} enabled={enabled} interval={interval} />
          ))}
          {!enabled && status.runs.length > 0 && (
            <span>스위치는 꺼졌지만 이미 시작된 실행은 끝까지 처리합니다. 대기 중이던 요청은 실행하지 않습니다.</span>
          )}
          {enabled && interval === 0 && <span>주기 0(수동): 각 화면의 동기화 버튼을 누를 때만 실행합니다.</span>}
        </>
      )}
    </div>
  );
}

function IntervalInput({ value, disabled, onCommit }: { value: number; disabled: boolean; onCommit(n: number): Promise<boolean> }) {
  const [text, setText] = useState(String(value));
  const commit = () => {
    const n = Number(text);
    if (text.trim() === "" || !Number.isInteger(n) || n < 0 || n > MAX_INTERVAL_MINUTES) {
      setText(String(value));
      toast.error(`주기는 0~${MAX_INTERVAL_MINUTES} 사이의 정수(분)로 입력하세요. 0은 수동입니다.`);
    } else if (n !== value) {
      // 저장에 실패하면 입력칸에 저장 안 된 값이 남지 않게 되돌린다
      void onCommit(n).then((saved) => !saved && setText(String(value)));
    }
  };
  return (
    <Input
      id="sync-interval"
      type="number"
      inputMode="numeric"
      min={0}
      max={MAX_INTERVAL_MINUTES}
      step={1}
      className="h-7 w-16 px-2 text-xs"
      value={text}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
    />
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { config, updateOptions, mappingIndex, setMappingIndex, direction, setDirection, status, statusError, configError, interrupted, dismissInterrupted } =
    useAppState();
  const reverse = direction === "reverse";
  const toolPage = pathname.startsWith("/jenkins") || pathname.startsWith("/nexus");
  const mappings = config?.groupMappings ?? [];
  const syncEnabled = !!config?.options.syncEnabled;

  const interval = config?.options.intervalMinutes ?? 0;

  return (
    <div className="flex min-h-screen">
      <aside className="bg-sidebar text-sidebar-foreground sticky top-0 flex h-screen w-52 shrink-0 flex-col border-r">
        <div className="px-4 py-4">
          <div className="text-sm font-semibold">DX Sync</div>
          <div className="text-muted-foreground text-xs">GitLab·Jenkins·Nexus 동기화</div>
        </div>
        <nav className="flex flex-col gap-1 px-2">
          {NAV.map(({ href, label, icon: Icon }) => {
            const active = href === "/" ? pathname === "/" : pathname.startsWith(href);
            return (
              <Link
                key={href}
                href={href}
                className={cn(
                  "flex items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors",
                  active ? "bg-sidebar-accent text-sidebar-accent-foreground font-medium" : "hover:bg-sidebar-accent/60",
                )}
              >
                <Icon className="size-4" />
                {label}
              </Link>
            );
          })}
        </nav>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="bg-background/95 sticky top-0 z-10 flex flex-wrap items-center gap-3 border-b px-6 py-3 backdrop-blur">
          {/* Jenkins·Nexus 화면은 그룹 대신 화면 안의 연결 선택을 쓴다 */}
          <div className={cn("flex items-center gap-2", toolPage && "hidden")}>
            <span className="text-muted-foreground text-xs">그룹</span>
            {/* 전체 그룹은 매핑이 없어도 연결 URL·토큰만 있으면 쓸 수 있다 */}
            <Select
              value={String(mappingIndex)}
              onValueChange={(v) => setMappingIndex(v === ALL ? ALL : Number(v))}
              disabled={!config}
            >
              <SelectTrigger size="sm" className="min-w-56" aria-label="그룹 매핑 선택">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>전체 그룹(최상위 자동)</SelectItem>
                {mappings.map((m, i) => (
                  <SelectItem key={i} value={String(i)}>
                    {mappingLabel(m)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {!mappings.length && config && (
              <Link href="/settings" className="text-muted-foreground text-xs underline">
                그룹 매핑 추가
              </Link>
            )}
          </div>

          <div className="ml-auto flex items-center gap-2">
            <div className="flex items-center gap-2 rounded-md border px-2 py-1">
              <Switch
                id="sync-enabled"
                aria-label="동기화 켬/끔"
                checked={syncEnabled}
                disabled={!config}
                onCheckedChange={(on) => void updateOptions({ syncEnabled: on })}
              />
              <Label htmlFor="sync-enabled" className="text-xs font-normal">
                {!config ? "설정 확인 중…" : syncEnabled ? "동기화 켜짐" : "동기화 꺼짐 (비교만)"}
              </Label>
              <div
                className="flex items-center gap-1 border-l pl-2 text-xs"
                title="0이면 버튼을 누를 때만 실행합니다. 1 이상이면 동기화가 켜져 있는 동안 모든 그룹 매핑을 source → target 으로 자동 동기화합니다. 대상 종류는 설정 화면에서 고릅니다. 방향 버튼과 무관하며, 충돌 항목과 강제 push는 자동으로 실행하지 않습니다."
              >
                <Label htmlFor="sync-interval" className="text-muted-foreground text-xs font-normal">
                  주기
                </Label>
                <IntervalInput
                  key={interval}
                  value={interval}
                  disabled={!config}
                  onCommit={(n) => updateOptions({ intervalMinutes: n })}
                />
                <span className="text-muted-foreground">{interval ? "분마다 source → target 자동" : "분 (수동)"}</span>
              </div>
            </div>
            <span className="text-muted-foreground text-xs">방향</span>
            <div className="flex rounded-md border p-0.5" role="group" aria-label="동기화 방향">
              <Button
                size="sm"
                variant={reverse ? "ghost" : "default"}
                aria-pressed={!reverse}
                onClick={() => setDirection("forward")}
              >
                source <ArrowRight /> target
              </Button>
              <Button
                size="sm"
                variant="ghost"
                aria-pressed={reverse}
                className={cn(reverse && "bg-orange-600 text-white hover:bg-orange-600/90 hover:text-white")}
                onClick={() => setDirection("reverse")}
              >
                source <ArrowLeft /> target (롤백)
              </Button>
            </div>
          </div>
        </header>
        {configError && (
          <div className="border-b border-red-200 bg-red-50 px-6 py-2 text-sm text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
            설정을 읽지 못했습니다: {configError}
          </div>
        )}
        {interrupted.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-red-200 bg-red-50 px-6 py-2 text-sm text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
            <span>
              서버가 재시작되어 실행이 중단됨:{" "}
              {interrupted.map((r) => `${KIND_LABELS[r.kind]}(${r.trigger === "auto" ? "자동" : "수동"}, ${r.group}, ${clock(r.startedAt)} 시작)`).join(", ")}. 쓴
              항목은 이력에 남지 않았을 수 있으니 다시 비교한 뒤 필요하면 다시 실행하세요.
            </span>
            <Button size="sm" variant="ghost" className="h-6 px-2" onClick={dismissInterrupted}>
              닫기
            </Button>
          </div>
        )}
        {(syncEnabled || !!status?.runs.length) && (
          <SyncStatusBar status={status} error={statusError} enabled={syncEnabled} interval={interval} />
        )}
        {reverse && (
          <div className="border-b border-orange-200 bg-orange-50 px-6 py-2 text-sm text-orange-900 dark:border-orange-900 dark:bg-orange-950 dark:text-orange-200">
            역방향: target을 기준으로 source와 비교합니다.
            {syncEnabled ? " 동기화하면 target의 내용을 source에 씁니다." : " 동기화가 꺼져 있어 비교만 합니다."}
          </div>
        )}
        <main className="flex-1 px-6 py-6">{children}</main>
      </div>
    </div>
  );
}
