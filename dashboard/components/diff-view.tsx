"use client";

import { useState } from "react";
import { ArrowRight, CircleCheck, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { useAppState } from "@/components/app-state";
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
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, useApi, type DiffResponse } from "@/lib/client";
import { isActionable, isSelectable } from "@/lib/diff-core";
import { KIND_LABELS, STATUS_LABELS, type HistoryEntry, type Kind, type Status } from "@/lib/types";
import { cn } from "@/lib/utils";

export const STATUS_STYLE: Record<Status, string> = {
  same: "border-transparent bg-muted text-muted-foreground",
  missing: "border-transparent bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
  different: "border-transparent bg-blue-100 text-blue-900 dark:bg-blue-950 dark:text-blue-200",
  extra: "border-transparent bg-violet-100 text-violet-900 dark:bg-violet-950 dark:text-violet-200",
};

const CONFLICT_STYLE = "border-transparent bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200";

const clip = (s: string) => (s.length > 70 ? `${s.slice(0, 70)}…` : s) || "(없음)";

export function DiffView({ kind }: { kind: Kind }) {
  const { config, mappingIndex, direction } = useAppState();
  const ready = !!config && config.groupMappings.length > 0;
  const url = ready ? `/api/diff?kind=${kind}&mapping=${mappingIndex}&direction=${direction}` : null;
  const { data, error, loading, reload } = useApi<DiffResponse>(url);

  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [showSame, setShowSame] = useState(false);
  const [confirm, setConfirm] = useState<{ keys: string[] } | null>(null);
  const [running, setRunning] = useState(false);
  const [lastRun, setLastRun] = useState<HistoryEntry | null>(null);

  if (config && !ready) {
    return (
      <Alert>
        <AlertTitle>그룹 매핑이 없습니다</AlertTitle>
        <AlertDescription>설정 화면에서 source·target 연결과 그룹 매핑을 먼저 등록하세요.</AlertDescription>
      </Alert>
    );
  }

  const items = data?.items ?? [];
  const actionable = items.filter(isActionable);
  const actionableKeys = new Set(actionable.map((i) => i.key));
  // 충돌 항목은 전체 선택·전체 동기화에는 들어가지 않고, 하나씩 직접 골라야 한다
  const selectableKeys = new Set(items.filter(isSelectable).map((i) => i.key));
  const conflictKeys = new Set(items.filter((i) => i.conflict).map((i) => i.key));
  const picked = [...selected].filter((k) => selectableKeys.has(k));
  const visible = showSame ? items : items.filter((i) => i.status !== "same");
  const allPicked = actionable.length > 0 && actionable.every((i) => selected.has(i.key));
  const blocked = !config?.options.syncEnabled;

  const toggle = (key: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(key);
    else next.delete(key);
    setSelected(next);
  };

  const run = async (keys: string[]) => {
    setConfirm(null);
    setRunning(true);
    try {
      const result = await api<HistoryEntry>("/api/sync", {
        method: "POST",
        body: { kind, mapping: mappingIndex, direction, keys },
      });
      setLastRun(result);
      setSelected(new Set());
      if (result.failed) toast.error(`동기화 완료: 성공 ${result.ok}건, 실패 ${result.failed}건`);
      else toast.success(`동기화 완료: ${result.ok}건`);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setRunning(false);
      reload();
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        {data && (
          <div className="flex items-center gap-2 text-sm">
            <Badge variant="outline">{data.origin.side}</Badge>
            <span className="text-muted-foreground font-mono text-xs">{data.origin.root}</span>
            <ArrowRight className="size-4" />
            <Badge variant="outline">{data.dest.side}</Badge>
            <span className="text-muted-foreground font-mono text-xs">{data.dest.root}</span>
          </div>
        )}
        {data &&
          (["missing", "different", "extra", "same"] as const).map((s) => (
            <Badge key={s} className={STATUS_STYLE[s]}>
              {STATUS_LABELS[s]} {data.summary[s]}
            </Badge>
          ))}
        {!!data?.summary.conflict && <Badge className={CONFLICT_STYLE}>충돌 {data.summary.conflict}</Badge>}
        <div className="ml-auto flex items-center gap-3">
          <div className="flex items-center gap-2">
            <Switch id={`same-${kind}`} checked={showSame} onCheckedChange={setShowSame} />
            <Label htmlFor={`same-${kind}`} className="text-sm font-normal">
              동일 항목 표시
            </Label>
          </div>
          <Button variant="outline" size="sm" onClick={reload} disabled={loading || running}>
            <RefreshCw className={cn(loading && "animate-spin")} /> 다시 비교
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!picked.length || running || blocked}
            onClick={() => setConfirm({ keys: picked })}
          >
            선택 동기화 ({picked.length})
          </Button>
          <Button
            size="sm"
            disabled={!actionable.length || running || blocked}
            onClick={() => setConfirm({ keys: actionable.map((i) => i.key) })}
          >
            {running && <Loader2 className="animate-spin" />}
            전체 동기화 ({actionable.length})
          </Button>
        </div>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertTitle>비교 실패</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {lastRun && (
        <Alert variant={lastRun.failed ? "destructive" : "default"}>
          <AlertTitle>
            최근 실행: 성공 {lastRun.ok}건 · 실패 {lastRun.failed}건
          </AlertTitle>
          <AlertDescription>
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
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : data && visible.length === 0 ? (
        <div className="text-muted-foreground flex flex-col items-center gap-2 rounded-lg border border-dashed py-12 text-sm">
          <CircleCheck className="size-6 text-emerald-600" />
          {items.length === 0 ? "비교할 항목이 없습니다." : `차이가 없습니다. (동일 ${data.summary.same}건)`}
        </div>
      ) : data ? (
        <div className="rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-10">
                  <Checkbox
                    aria-label="동기화 가능한 항목 전체 선택"
                    checked={allPicked}
                    disabled={!actionable.length}
                    onCheckedChange={(on) => setSelected(on ? actionableKeys : new Set())}
                  />
                </TableHead>
                <TableHead>범위</TableHead>
                <TableHead>항목</TableHead>
                <TableHead>상태</TableHead>
                <TableHead>
                  차이 ({data.origin.side} → {data.dest.side})
                </TableHead>
                <TableHead>비고</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((item) => (
                <TableRow key={item.key} data-status={item.status}>
                  <TableCell>
                    <Checkbox
                      aria-label={`${item.title} 선택`}
                      checked={selected.has(item.key) && selectableKeys.has(item.key)}
                      disabled={!selectableKeys.has(item.key)}
                      onCheckedChange={(on) => toggle(item.key, on === true)}
                    />
                  </TableCell>
                  <TableCell className="text-muted-foreground font-mono text-xs">{item.scope}</TableCell>
                  <TableCell className="max-w-72 truncate font-medium" title={item.title}>
                    {item.title}
                  </TableCell>
                  <TableCell>
                    <Badge className={STATUS_STYLE[item.status]}>{STATUS_LABELS[item.status]}</Badge>{" "}
                    {item.conflict && <Badge className={CONFLICT_STYLE}>충돌</Badge>}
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
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}

      <Dialog open={!!confirm} onOpenChange={(open) => !open && setConfirm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {KIND_LABELS[kind]} {confirm?.keys.length}건 동기화
            </DialogTitle>
            <DialogDescription>
              {data?.origin.side}({data?.origin.url})의 내용을 {data?.dest.side}({data?.dest.url})에 씁니다. 대상의
              기존 값은 덮어쓰며, 삭제는 하지 않습니다.
              {confirm?.keys.some((k) => conflictKeys.has(k)) && (
                <span className="mt-2 block font-medium text-red-700 dark:text-red-300">
                  충돌 항목 {confirm.keys.filter((k) => conflictKeys.has(k)).length}건이 포함되어 있습니다. 대상에서 수정한 내용이
                  사라집니다.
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
              onClick={() => confirm && run(confirm.keys)}
            >
              {data?.dest.side}에 쓰기
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
