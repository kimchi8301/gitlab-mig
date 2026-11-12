"use client";

import { CircleAlert, CircleCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import type { ConnectionTest } from "@/lib/types";

export function ConnectionCards({ tests, loading }: { tests?: ConnectionTest[]; loading: boolean }) {
  if (!tests && loading) {
    return (
      <div className="grid gap-4 md:grid-cols-2">
        <Skeleton className="h-36" />
        <Skeleton className="h-36" />
      </div>
    );
  }
  return (
    <div className="grid gap-4 md:grid-cols-2">
      {tests?.map((t) => (
        <Card key={t.side} data-side={t.side} data-ok={t.ok}>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              {t.ok ? <CircleCheck className="size-4 text-emerald-600" /> : <CircleAlert className="text-destructive size-4" />}
              {t.side}
              {t.version && <Badge variant="secondary">GitLab {t.version}</Badge>}
            </CardTitle>
            <CardDescription className="font-mono text-xs">{t.url || "URL 미설정"}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm">
            {t.ok ? (
              <>
                <div>
                  <span className="text-muted-foreground">토큰 사용자</span> {t.username}
                  {t.isAdmin ? " (관리자)" : " (일반)"}
                </div>
                <div>
                  <span className="text-muted-foreground">토큰 범위</span> {t.scopes?.join(", ")}
                </div>
              </>
            ) : (
              <div className="text-destructive">{t.error}</div>
            )}
            {t.warnings.map((w) => (
              <div key={w} className="text-amber-700 dark:text-amber-400">
                주의: {w}
              </div>
            ))}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
