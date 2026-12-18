"use client";

import { Fragment, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useOnSyncDone } from "@/components/app-state";
import { mappingLabel } from "@/lib/all-groups";
import { useApi } from "@/lib/client";
import type { RunEntry } from "@/lib/history";
import { KIND_LABELS } from "@/lib/types";

export default function HistoryPage() {
  const { data, error, loading, reload } = useApi<RunEntry[]>("/api/history");
  const [open, setOpen] = useState<string | null>(null);
  useOnSyncDone(reload);

  return (
    <>
      <PageHeader title="이력" description="동기화 실행 기록입니다. 최근 200건을 보여줍니다.">
        <Button variant="outline" size="sm" onClick={reload} disabled={loading}>
          <RefreshCw /> 새로고침
        </Button>
      </PageHeader>
      {error && <p className="text-destructive text-sm">{error}</p>}
      {data && data.length === 0 && (
        <div className="text-muted-foreground rounded-lg border border-dashed py-12 text-center text-sm">
          아직 실행한 동기화가 없습니다.
        </div>
      )}
      {data && data.length > 0 && (
        <div className="rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8" />
                <TableHead>시각</TableHead>
                <TableHead>방향</TableHead>
                <TableHead>그룹</TableHead>
                <TableHead>종류</TableHead>
                <TableHead className="text-right">성공</TableHead>
                <TableHead className="text-right">실패</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.map((h) => (
                <Fragment key={h.id}>
                  <TableRow
                    className="cursor-pointer"
                    aria-expanded={open === h.id}
                    onClick={() => setOpen(open === h.id ? null : h.id)}
                  >
                    <TableCell>{open === h.id ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</TableCell>
                    <TableCell className="tabular-nums">{new Date(h.at).toLocaleString("ko-KR")}</TableCell>
                    <TableCell>
                      <Badge variant={h.direction === "forward" ? "secondary" : "outline"} className={h.direction === "reverse" ? "border-orange-400 text-orange-700 dark:text-orange-300" : ""}>
                        {h.direction === "forward" ? "source → target" : "target → source"}
                      </Badge>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{mappingLabel(h.mapping)}</TableCell>
                    <TableCell>
                      {KIND_LABELS[h.kind]} {h.trigger === "auto" && <Badge variant="outline">자동</Badge>}
                      {!!h.conflicts && (
                        <Badge variant="outline" className="border-amber-400 text-amber-700 dark:text-amber-300">
                          충돌로 건너뜀 {h.conflicts}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{h.ok}</TableCell>
                    <TableCell className={`text-right tabular-nums ${h.failed ? "text-destructive font-semibold" : "text-muted-foreground"}`}>
                      {h.failed}
                    </TableCell>
                  </TableRow>
                  {open === h.id && (
                    <TableRow className="hover:bg-transparent">
                      <TableCell />
                      <TableCell colSpan={6} className="text-xs whitespace-normal">
                        {h.results.length === 0 ? (
                          <span className="text-muted-foreground">동기화할 항목이 없었습니다.</span>
                        ) : (
                          <ul className="flex flex-col gap-1">
                            {h.results.map((r) => (
                              <li key={r.key} className={r.ok ? "" : "text-destructive"}>
                                {r.ok ? "성공" : "실패"} · {r.title} — {r.action}
                                {r.message ? ` (${r.message})` : ""}
                              </li>
                            ))}
                          </ul>
                        )}
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </>
  );
}
