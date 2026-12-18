"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useAppState, useOnSyncDone, type MappingChoice } from "@/components/app-state";
import { ConnectionCards } from "@/components/connection-cards";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { mappingLabel } from "@/lib/all-groups";
import { diffAgeMinutes, failedRunAfterDiff, isOldDiff, isStaleDiff, useApi, useNow, useRecheckOnOpen, type DiffResponse } from "@/lib/client";
import { laneBusy, laneOf } from "@/lib/status";
import { KIND_LABELS, KINDS, type ConnectionTest, type Kind } from "@/lib/types";
import { cn } from "@/lib/utils";

function KindRow({ kind, mapping, direction, round }: { kind: Kind; mapping: MappingChoice; direction: string; round: number }) {
  // 저장한 비교 결과를 보여주고, round가 바뀔 때(전체 다시 비교·동기화 완료)만 다시 비교한다
  const { data, savedAt, error, loading, reload } = useApi<DiffResponse>(`/api/diff?kind=${kind}&mapping=${mapping}&direction=${direction}`, "GET", round);
  const { status } = useAppState();
  // 저장한 결과가 마지막 동기화보다 먼저 시작한 비교면 다시 비교한다(동기화 직후 비교가 끊겼거나 서버를 다시 시작한 경우 옛 건수가 남지 않게)
  const stale = isStaleDiff(data, savedAt, status?.lastWrite) && !(status && laneBusy(status, laneOf(kind))) && !loading;
  useEffect(() => {
    if (stale) reload();
  }, [stale, reload]);
  // 오래된 결과나 성공 없이 끝난 실행 뒤의 결과는 화면을 열 때 한 번 다시 비교하고, 그동안 건수 옆에 낡음을 표시한다
  useRecheckOnOpen({ data, savedAt, status, busy: !!status && laneBusy(status, laneOf(kind)), loading, reload });
  const now = useNow();
  const old = isOldDiff(data, savedAt, now);
  const failedAfter = failedRunAfterDiff(data, savedAt, status?.recent);
  const pct = loading ? status?.compares?.[`${kind}|${mapping}|${direction}`] : undefined;
  const href = kind === "repos" ? "/repos" : `/metadata?kind=${kind}`;
  const s = data?.summary;
  const num = (n: number | undefined, tone?: string) => (
    <TableCell className={cn("text-right tabular-nums", n ? tone : "text-muted-foreground")}>
      {loading || n === undefined ? <Skeleton className="ml-auto h-4 w-6" /> : n}
    </TableCell>
  );
  return (
    <TableRow data-kind={kind}>
      <TableCell className="font-medium">
        <Link href={href} className="hover:underline">
          {KIND_LABELS[kind]}
        </Link>
        {pct !== undefined && <span className="text-muted-foreground ml-2 text-xs tabular-nums">비교 중 {pct}%</span>}
        {data && !loading && !error && (old || failedAfter) && (
          <span
            className="ml-2 text-xs text-amber-700 dark:text-amber-400"
            data-stale
            title={
              old
                ? "그 뒤 원본 변경은 반영되지 않음, 다시 비교 필요"
                : "이 비교 뒤 성공 없이 끝난(실패·중단) 동기화가 있었음, 다시 비교 필요"
            }
          >
            낡음 · {old ? `${diffAgeMinutes(data, savedAt, now)}분 전 비교` : "실패한 실행 뒤"}
          </span>
        )}
      </TableCell>
      {error ? (
        <TableCell colSpan={5} className="text-destructive text-xs whitespace-normal">
          {error}
        </TableCell>
      ) : (
        <>
          {num(s?.missing, "font-semibold text-amber-700 dark:text-amber-400")}
          {num(s?.different, "font-semibold text-blue-700 dark:text-blue-400")}
          {num(s?.extra, "font-semibold text-violet-700 dark:text-violet-400")}
          {num(s?.same)}
          {num(s?.syncable, "font-semibold")}
        </>
      )}
    </TableRow>
  );
}

export default function OverviewPage() {
  const { config, mappingIndex, direction } = useAppState();
  const [round, setRound] = useState(0);
  const tests = useApi<ConnectionTest[]>("/api/settings/test", "POST");
  const all = mappingIndex === "all";
  const mapping = all ? undefined : config?.groupMappings[mappingIndex];
  // 동기화가 모두 끝나면 건수를 다시 센다 (자동 실행은 종류마다 끝나므로 마지막에 한 번만)
  useOnSyncDone(() => setRound((r) => r + 1), { whenIdle: true });

  return (
    <>
      <PageHeader title="개요" description="연결 상태와 선택한 그룹의 종류별 차이 건수입니다.">
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            tests.reload();
            setRound((r) => r + 1);
          }}
        >
          <RefreshCw /> 전체 다시 비교
        </Button>
      </PageHeader>

      <div className="flex flex-col gap-6">
        <ConnectionCards tests={tests.data} loading={tests.loading} />
        {tests.error && <p className="text-destructive text-sm">{tests.error}</p>}

        {mapping || (config && all) ? (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">차이 요약</CardTitle>
              <CardDescription>
                {mapping ? `그룹 ${mappingLabel(mapping)}` : "전체 그룹(원본 최상위 그룹 전체, 같은 경로끼리 · 사용자는 인스턴스 전체)"} ·{" "}
                {direction === "forward" ? "source → target" : "target → source (롤백)"} 기준
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>종류</TableHead>
                    <TableHead className="text-right">대상에 없음</TableHead>
                    <TableHead className="text-right">다름</TableHead>
                    <TableHead className="text-right">대상에만</TableHead>
                    <TableHead className="text-right">동일</TableHead>
                    <TableHead className="text-right">동기화 가능</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {KINDS.map((kind) => (
                    <KindRow key={kind} kind={kind} mapping={mappingIndex} direction={direction} round={round} />
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        ) : (
          config && (
            <p className="text-sm">
              그룹 매핑이 없습니다.{" "}
              <Link href="/settings" className="underline">
                설정에서 추가
              </Link>
            </p>
          )
        )}
      </div>
    </>
  );
}
