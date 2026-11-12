"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowLeft, ArrowRight, GitBranch, History, LayoutDashboard, ListChecks, Settings } from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useAppState } from "@/components/app-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { MAX_INTERVAL_MINUTES } from "@/lib/types";
import { cn } from "@/lib/utils";

const NAV = [
  { href: "/", label: "개요", icon: LayoutDashboard },
  { href: "/repos", label: "소스 싱크", icon: GitBranch },
  { href: "/metadata", label: "메타데이터", icon: ListChecks },
  { href: "/history", label: "이력", icon: History },
  { href: "/settings", label: "설정", icon: Settings },
];

function IntervalInput({ value, disabled, onCommit }: { value: number; disabled: boolean; onCommit(n: number): void }) {
  const [text, setText] = useState(String(value));
  const commit = () => {
    const n = Number(text);
    if (text.trim() === "" || !Number.isInteger(n) || n < 0 || n > MAX_INTERVAL_MINUTES) {
      setText(String(value));
      toast.error(`주기는 0~${MAX_INTERVAL_MINUTES} 사이의 정수(분)로 입력하세요. 0은 수동입니다.`);
    } else if (n !== value) {
      onCommit(n);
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
  const { config, updateOptions, mappingIndex, setMappingIndex, direction, setDirection } = useAppState();
  const reverse = direction === "reverse";
  const mappings = config?.groupMappings ?? [];
  const syncEnabled = !!config?.options.syncEnabled;

  const interval = config?.options.intervalMinutes ?? 0;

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
            <div className="flex items-center gap-2 rounded-md border px-2 py-1">
              <Switch
                id="sync-enabled"
                checked={syncEnabled}
                disabled={!config}
                onCheckedChange={(on) => void updateOptions({ syncEnabled: on })}
              />
              <Label htmlFor="sync-enabled" className="text-xs font-normal">
                {syncEnabled ? "동기화 켜짐" : "동기화 꺼짐 (비교만)"}
              </Label>
              <div
                className="flex items-center gap-1 border-l pl-2 text-xs"
                title="0이면 버튼을 누를 때만 실행합니다. 1 이상이면 동기화가 켜져 있는 동안 모든 그룹 매핑을 source → target 으로 자동 동기화합니다. 방향 버튼과 무관하며, 충돌 항목과 강제 push는 자동으로 실행하지 않습니다."
              >
                <Label htmlFor="sync-interval" className="text-muted-foreground text-xs font-normal">
                  주기
                </Label>
                <IntervalInput
                  key={interval}
                  value={interval}
                  disabled={!config}
                  onCommit={(n) => void updateOptions({ intervalMinutes: n })}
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
