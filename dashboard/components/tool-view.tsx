"use client";

import Link from "next/link";
import { useState } from "react";
import { CircleAlert, CircleCheck, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useAppState } from "@/components/app-state";
import { DiffView } from "@/components/diff-view";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api } from "@/lib/client";
import type { Tool, ToolConnectionTest } from "@/lib/types";

/** Jenkins·Nexus 화면: 연결 쌍을 고르고 기존 비교 표(DiffView)를 그대로 쓴다 */
export function ToolView({ tool }: { tool: Tool }) {
  const { config, direction } = useAppState();
  const [round, setRound] = useState(0);
  const [adopting, setAdopting] = useState(false);
  const pairs = config?.[tool] ?? [];
  const [chosen, setChosen] = useState(0);
  const pair = chosen < pairs.length ? chosen : 0;
  const [tests, setTests] = useState<ToolConnectionTest[] | null>(null);
  const [testing, setTesting] = useState(false);

  const test = async () => {
    setTesting(true);
    try {
      setTests(await api<ToolConnectionTest[]>("/api/tools/test", { method: "POST", body: { tool } }));
    } catch (e) {
      setTests([{ pair: "-", side: "source", url: "", ok: false, warnings: [], error: (e as Error).message }]);
    } finally {
      setTesting(false);
    }
  };

  const adopt = async () => {
    const name = pairs[pair]?.name;
    if (
      !name ||
      !window.confirm(
        `'${name}' 연결에서 양쪽에 다 있는 항목의 지금 상태를 "맞춰진 상태"(기준선)로 기록합니다. 원격에는 쓰지 않습니다.

` +
          "백업·복원 직후 차이가 형식(플러그인 직렬화 등)뿐일 때 쓰세요. 그 사이 원본에서 바뀐 내용도 맞춘 것으로 보게 되므로 차이를 먼저 확인하세요.",
      )
    ) {
      return;
    }
    setAdopting(true);
    try {
      const r = await api<{ adopted: number }>("/api/tools/baseline", {
        method: "POST",
        body: { kind: tool, mapping: pair, direction, pair: name },
      });
      toast.success(`기준선 ${r.adopted}건을 기록했습니다.`);
      setRound((n) => n + 1);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setAdopting(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {config && pairs.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground text-xs">연결</span>
          <Select value={String(pair)} onValueChange={(v) => setChosen(Number(v))}>
            <SelectTrigger size="sm" className="min-w-48" aria-label={`${tool} 연결 선택`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {pairs.map((p, i) => (
                <SelectItem key={p.name} value={String(i)}>
                  {p.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className="text-muted-foreground font-mono text-xs">
            {pairs[pair].source.url} → {pairs[pair].target.url}
          </span>
          <Button variant="outline" size="sm" onClick={test} disabled={testing}>
            {testing && <Loader2 className="animate-spin" />} 연결 테스트
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={adopt}
            disabled={adopting}
            title="백업·복원 직후처럼 차이가 형식뿐일 때, 지금 상태를 맞춰진 상태로 기록합니다"
          >
            {adopting && <Loader2 className="animate-spin" />} 현재 상태를 기준선으로
          </Button>
          <Link href="/settings" className="text-muted-foreground text-xs underline">
            연결 설정
          </Link>
        </div>
      )}
      {tests && (
        <ul className="flex flex-col gap-1 text-xs" aria-label="연결 테스트 결과">
          {tests.map((t) => (
            <li key={`${t.pair}:${t.side}`} className="flex flex-wrap items-center gap-1.5">
              {t.ok ? <CircleCheck className="size-3.5 text-emerald-600" /> : <CircleAlert className="text-destructive size-3.5" />}
              <span className="font-medium">
                {t.pair} · {t.side}
              </span>
              {t.ok ? (
                <span className="text-muted-foreground">
                  {t.version ? `버전 ${t.version} · ` : ""}
                  {t.username}
                </span>
              ) : (
                <span className="text-destructive">{t.error}</span>
              )}
              {t.warnings.map((w) => (
                <span key={w} className="text-amber-700 dark:text-amber-400">
                  주의: {w}
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
      <DiffView key={round} kind={tool} pair={pair} />
    </div>
  );
}
