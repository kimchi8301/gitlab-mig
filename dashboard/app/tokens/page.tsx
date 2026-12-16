"use client";

import { useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useApi } from "@/lib/client";
import { compareTokens, type TokenCompareRow, type TokenCompareStatus, type TokenSideSummary } from "@/lib/token-compare";
import type { PatRow, Side, TokenReport } from "@/lib/types";

const DAY = 86_400_000;

function dateText(s: string | null) {
  return s ? new Date(s).toLocaleDateString("ko-KR") : "—";
}

/** 만료까지 남은 일수. 만료일이 없으면 null(무기한) */
function daysLeft(expires: string | null): number | null {
  if (!expires) return null;
  return Math.ceil((new Date(expires).getTime() - Date.now()) / DAY);
}

function tokenState(t: PatRow): { label: string; cls: string } {
  if (t.revoked) return { label: "취소됨", cls: "text-muted-foreground" };
  if (!t.active) return { label: "만료됨", cls: "text-muted-foreground" };
  const d = daysLeft(t.expires_at);
  if (d !== null && d <= 30) return { label: `만료 임박(${d}일)`, cls: "text-orange-700 dark:text-orange-300" };
  return { label: "활성", cls: "text-emerald-700 dark:text-emerald-300" };
}

const COMPARE_LABEL: Record<TokenCompareStatus, { label: string; cls: string }> = {
  reissue: { label: "target에 없음(재발급 필요)", cls: "text-orange-700 dark:text-orange-300" },
  scopes: { label: "범위 다름", cls: "text-blue-700 dark:text-blue-300" },
  targetOnly: { label: "target에만", cls: "text-violet-700 dark:text-violet-300" },
  same: { label: "동일", cls: "text-emerald-700 dark:text-emerald-300" },
  inactive: { label: "양쪽 비활성", cls: "text-muted-foreground" },
};

type Mode = Side | "compare";

export default function TokensPage() {
  const [mode, setMode] = useState<Mode>("source");
  const [activeOnly, setActiveOnly] = useState(true);
  const compare = mode === "compare";
  const single = useApi<TokenReport>(compare ? null : `/api/tokens?side=${mode}`);
  const src = useApi<TokenReport>(compare ? "/api/tokens?side=source" : null);
  const dst = useApi<TokenReport>(compare ? "/api/tokens?side=target" : null);
  const { data } = single;
  const error = compare ? src.error ?? dst.error : single.error;
  const loading = compare ? src.loading || dst.loading : single.loading;
  const reload = () => {
    if (!compare) return single.reload();
    src.reload();
    dst.reload();
  };

  const compared = useMemo(() => {
    if (!src.data || !dst.data) return null;
    const all = compareTokens(src.data, dst.data);
    return { all, rows: activeOnly ? all.filter((r) => r.status !== "inactive") : all };
  }, [src.data, dst.data, activeOnly]);

  const rows = useMemo(() => {
    if (!data) return [];
    const list = activeOnly ? data.personal.filter((t) => t.active && !t.revoked) : data.personal;
    const name = (t: PatRow) => data.owners[t.user_id]?.username ?? `#${t.user_id}`;
    return [...list].sort(
      (a, b) => Number(b.active) - Number(a.active) || name(a).localeCompare(name(b)) || a.name.localeCompare(b.name),
    );
  }, [data, activeOnly]);

  const stats = useMemo(() => {
    if (!data) return null;
    const active = data.personal.filter((t) => t.active && !t.revoked);
    const botOwner = (t: PatRow) => data.owners[t.user_id]?.bot;
    return {
      activePat: active.filter((t) => !botOwner(t)).length,
      activeBot: active.filter((t) => botOwner(t)).length,
      users: new Set(active.filter((t) => !botOwner(t)).map((t) => t.user_id)).size,
      expiring: active.filter((t) => {
        const d = daysLeft(t.expires_at);
        return d !== null && d <= 30;
      }).length,
      deploy: data.deploy.filter((d) => !d.revoked && !d.expired).length,
    };
  }, [data]);

  return (
    <>
      <PageHeader
        title="토큰 현황"
        description="사용자가 만든 토큰을 읽기만 합니다. 이관 때 토큰은 넘어오지 않으므로 재발급 대상을 파악하는 용도입니다."
      >
        <div className="flex items-center gap-1 rounded-md border p-0.5">
          {(["source", "target", "compare"] as const).map((s) => (
            <Button key={s} variant={mode === s ? "secondary" : "ghost"} size="sm" onClick={() => setMode(s)}>
              {s === "compare" ? "비교" : s}
            </Button>
          ))}
        </div>
        <Button variant="outline" size="sm" onClick={reload} disabled={loading}>
          <RefreshCw className={loading ? "animate-spin" : ""} /> 새로고침
        </Button>
      </PageHeader>

      <Alert>
        <AlertDescription>
          토큰 값 자체는 표시할 수 없습니다(GitLab이 해시로만 저장해 복구 불가). 이 화면은 조회 전용이며, 재발급·취소·동기화는
          하지 않습니다. 끊긴 토큰이 어디에 쓰였는지는 보유자에게 확인해야 합니다.
        </AlertDescription>
      </Alert>

      {error && <p className="text-destructive text-sm">{error}</p>}

      {compare && compared && src.data && dst.data && (
        <TokenCompareView
          rows={compared.rows}
          all={compared.all}
          activeOnly={activeOnly}
          setActiveOnly={setActiveOnly}
          at={`source ${new Date(src.data.generatedAt).toLocaleString("ko-KR")} · target ${new Date(dst.data.generatedAt).toLocaleString("ko-KR")} 기준`}
        />
      )}

      {stats && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
          {[
            { t: "활성 개인 토큰", v: stats.activePat },
            { t: "활성 토큰 보유 사용자", v: stats.users },
            { t: "30일 내 만료", v: stats.expiring, warn: stats.expiring > 0 },
            { t: "프로젝트·그룹 토큰(bot)", v: stats.activeBot },
            { t: "Deploy token", v: stats.deploy },
          ].map((c) => (
            <Card key={c.t} className="gap-1 py-4">
              <CardContent className="px-4">
                <CardDescription>{c.t}</CardDescription>
                <CardTitle className={`text-2xl tabular-nums ${c.warn ? "text-orange-700 dark:text-orange-300" : ""}`}>
                  {c.v}
                </CardTitle>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {data && (
        <div className="flex items-center gap-2">
          <Checkbox id="activeOnly" checked={activeOnly} onCheckedChange={(v) => setActiveOnly(v === true)} />
          <Label htmlFor="activeOnly" className="text-sm font-normal">
            활성 토큰만 보기
          </Label>
          <span className="text-muted-foreground ml-auto text-xs">
            {data.url} · {new Date(data.generatedAt).toLocaleString("ko-KR")} 기준 · {rows.length}건
          </span>
        </div>
      )}

      {data && rows.length === 0 && (
        <div className="text-muted-foreground rounded-lg border border-dashed py-12 text-center text-sm">
          표시할 토큰이 없습니다.
        </div>
      )}

      {rows.length > 0 && (
        <div className="rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>사용자</TableHead>
                <TableHead>토큰 이름</TableHead>
                <TableHead>범위(scope)</TableHead>
                <TableHead>만료일</TableHead>
                <TableHead>최근 사용</TableHead>
                <TableHead>상태</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((t) => {
                const owner = data!.owners[t.user_id];
                const st = tokenState(t);
                return (
                  <TableRow key={t.id}>
                    <TableCell>
                      <span className="font-mono text-xs">{owner?.username ?? `#${t.user_id}`}</span>
                      {owner?.bot && <Badge variant="outline" className="ml-1">bot</Badge>}
                      {owner && owner.state !== "active" && (
                        <Badge variant="outline" className="ml-1 text-muted-foreground">{owner.state}</Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-sm">{t.name}</TableCell>
                    <TableCell className="font-mono text-xs">{t.scopes.join(", ") || "—"}</TableCell>
                    <TableCell className="tabular-nums text-xs">{dateText(t.expires_at)}</TableCell>
                    <TableCell className="tabular-nums text-xs">{dateText(t.last_used_at)}</TableCell>
                    <TableCell className={`text-xs font-medium ${st.cls}`}>{st.label}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      {data && data.deploy.length > 0 && (
        <div className="flex flex-col gap-2">
          <h2 className="text-sm font-semibold">Deploy token ({data.deploy.length})</h2>
          <div className="rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>이름</TableHead>
                  <TableHead>username</TableHead>
                  <TableHead>범위</TableHead>
                  <TableHead>만료일</TableHead>
                  <TableHead>상태</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.deploy.map((d) => (
                  <TableRow key={d.id}>
                    <TableCell className="text-sm">{d.name}</TableCell>
                    <TableCell className="font-mono text-xs">{d.username}</TableCell>
                    <TableCell className="font-mono text-xs">{d.scopes.join(", ") || "—"}</TableCell>
                    <TableCell className="tabular-nums text-xs">{dateText(d.expires_at)}</TableCell>
                    <TableCell className="text-xs">
                      {d.revoked ? "취소됨" : d.expired ? "만료됨" : "활성"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
    </>
  );
}

function sideCell(s: TokenSideSummary | null) {
  if (!s) return <span className="text-muted-foreground">없음</span>;
  if (!s.active) return <span className="text-muted-foreground">비활성 {s.total}개</span>;
  return (
    <div className="flex flex-col gap-0.5">
      <span className="font-mono text-xs">{s.scopes.join(", ") || "—"}</span>
      <span className="text-muted-foreground tabular-nums text-[11px]">
        만료 {s.expires_at ? dateText(s.expires_at) : "무기한"} · 사용 {dateText(s.last_used_at)}
        {s.active > 1 && ` · 활성 ${s.active}개`}
      </span>
    </div>
  );
}

/** source·target 개인 토큰을 (사용자명, 토큰 이름)으로 짝지은 표 */
function TokenCompareView({
  rows,
  all,
  activeOnly,
  setActiveOnly,
  at,
}: {
  at: string;
  rows: TokenCompareRow[];
  all: TokenCompareRow[];
  activeOnly: boolean;
  setActiveOnly: (v: boolean) => void;
}) {
  const count = (st: TokenCompareStatus) => all.filter((r) => r.status === st).length;
  return (
    <>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {(["reissue", "scopes", "targetOnly", "same"] as const).map((st) => (
          <Card key={st} className="gap-1 py-4">
            <CardContent className="px-4">
              <CardDescription>{COMPARE_LABEL[st].label}</CardDescription>
              <CardTitle className={`text-2xl tabular-nums ${count(st) > 0 && st !== "same" ? COMPARE_LABEL[st].cls : ""}`}>
                {count(st)}
              </CardTitle>
            </CardContent>
          </Card>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <Checkbox id="activeOnlyCmp" checked={activeOnly} onCheckedChange={(v) => setActiveOnly(v === true)} />
        <Label htmlFor="activeOnlyCmp" className="text-sm font-normal">
          양쪽 모두 비활성인 토큰 숨기기
        </Label>
        <span className="text-muted-foreground ml-auto text-xs">
          사용자명·토큰 이름이 같으면 같은 토큰으로 봅니다. 프로젝트·그룹 토큰(bot)은 인스턴스마다 사용자명이 달라 짝지어지지 않을 수 있습니다 · {at} · {rows.length}건
        </span>
      </div>
      {rows.length === 0 ? (
        <div className="text-muted-foreground rounded-lg border border-dashed py-12 text-center text-sm">표시할 토큰이 없습니다.</div>
      ) : (
        <div className="rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>사용자</TableHead>
                <TableHead>토큰 이름</TableHead>
                <TableHead>source</TableHead>
                <TableHead>target</TableHead>
                <TableHead>비교</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.key}>
                  <TableCell>
                    <span className="font-mono text-xs">{r.username}</span>
                    {r.bot && <Badge variant="outline" className="ml-1">bot</Badge>}
                  </TableCell>
                  <TableCell className="text-sm">{r.name}</TableCell>
                  <TableCell>{sideCell(r.source)}</TableCell>
                  <TableCell>{sideCell(r.target)}</TableCell>
                  <TableCell className={`text-xs font-medium ${COMPARE_LABEL[r.status].cls}`}>{COMPARE_LABEL[r.status].label}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </>
  );
}
