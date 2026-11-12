"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowLeft, ArrowRight, GitBranch, History, LayoutDashboard, ListChecks, Settings } from "lucide-react";
import type { ReactNode } from "react";
import { useAppState } from "@/components/app-state";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { syncAllowed, SYNC_MODE_LABELS } from "@/lib/types";
import { cn } from "@/lib/utils";

const NAV = [
  { href: "/", label: "개요", icon: LayoutDashboard },
  { href: "/repos", label: "소스 싱크", icon: GitBranch },
  { href: "/metadata", label: "메타데이터", icon: ListChecks },
  { href: "/history", label: "이력", icon: History },
  { href: "/settings", label: "설정", icon: Settings },
];

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { config, mappingIndex, setMappingIndex, direction, setDirection } = useAppState();
  const reverse = direction === "reverse";
  const mappings = config?.groupMappings ?? [];
  const compareOnly = !!config && !syncAllowed(config.options.syncMode, direction);

  return (
    <div className="flex min-h-screen">
      <aside className="bg-sidebar text-sidebar-foreground sticky top-0 flex h-screen w-52 shrink-0 flex-col border-r">
        <div className="px-4 py-4">
          <div className="text-sm font-semibold">GitLab DX Sync</div>
          <div className="text-muted-foreground text-xs">source ↔ target 동기화</div>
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
          <div className="flex items-center gap-2">
            <span className="text-muted-foreground text-xs">그룹</span>
            {mappings.length ? (
              <Select value={String(mappingIndex)} onValueChange={(v) => setMappingIndex(Number(v))}>
                <SelectTrigger size="sm" className="min-w-56" aria-label="그룹 매핑 선택">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {mappings.map((m, i) => (
                    <SelectItem key={i} value={String(i)}>
                      {m.source === m.target ? m.source : `${m.source} ↔ ${m.target}`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <Link href="/settings" className="text-sm underline">
                설정에서 그룹 매핑 추가
              </Link>
            )}
          </div>

          <div className="ml-auto flex items-center gap-2">
            {compareOnly && (
              <Link
                href="/settings"
                className="hover:bg-muted rounded-md border border-dashed px-2 py-1 text-xs"
                title="설정의 동기화 방향에서 바꿀 수 있습니다"
              >
                비교만 · 동기화 꺼짐
              </Link>
            )}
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
        {reverse && (
          <div className="border-b border-orange-200 bg-orange-50 px-6 py-2 text-sm text-orange-900 dark:border-orange-900 dark:bg-orange-950 dark:text-orange-200">
            역방향: target을 기준으로 source와 비교합니다.
            {compareOnly ? (
              <>
                {" "}
                지금은 비교만 가능합니다 (동기화 방향: {SYNC_MODE_LABELS[config!.options.syncMode]}).{" "}
                <Link href="/settings" className="underline">
                  설정에서 변경
                </Link>
              </>
            ) : (
              " 동기화하면 target의 내용을 source에 씁니다."
            )}
          </div>
        )}
        <main className="flex-1 px-6 py-6">{children}</main>
      </div>
    </div>
  );
}
