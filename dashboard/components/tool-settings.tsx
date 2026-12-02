"use client";

import { useState } from "react";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/client";
import type { PublicConfig, Side, Tool, ToolPairPublic } from "@/lib/types";

type Draft = {
  name: string;
  source: { url: string; user: string; token: string };
  target: { url: string; user: string; token: string };
  repositories: string;
};

const INFO: Record<Tool, { title: string; description: string; token: string; placeholder: Record<Side, string> }> = {
  jenkins: {
    title: "Jenkins 연결",
    description: "환경별(dev·stg·prod)로 온프레미스 ↔ AWS Jenkins 쌍을 등록합니다. 관리자 계정과 API 토큰을 쓰세요.",
    token: "API 토큰",
    placeholder: { source: "http://jenkins.internal:8080/jenkins", target: "https://jenkins-dev.example.com" },
  },
  nexus: {
    title: "Nexus 연결",
    description: "온프레미스 ↔ AWS Nexus 쌍입니다. 읽기(원본)·쓰기(대상) 권한이 있는 계정이 필요합니다.",
    token: "비밀번호(사용자 토큰)",
    placeholder: { source: "http://nexus.internal:8081", target: "https://nexus.example.com" },
  },
};

const toDraft = (p: ToolPairPublic): Draft => ({
  name: p.name,
  source: { url: p.source.url, user: p.source.user, token: "" },
  target: { url: p.target.url, user: p.target.user, token: "" },
  repositories: p.repositories.join(", "),
});

/** 도구 연결 쌍 편집. GitLab 설정과 따로 저장한다 */
export function ToolSettings({ tool, pairs, onSaved }: { tool: Tool; pairs: ToolPairPublic[]; onSaved(): void }) {
  const [drafts, setDrafts] = useState<Draft[]>(pairs.map(toDraft));
  const [busy, setBusy] = useState(false);
  const info = INFO[tool];
  const saved = (name: string) => pairs.find((p) => p.name === name);

  const update = (i: number, fn: (d: Draft) => Draft) => setDrafts(drafts.map((d, j) => (j === i ? fn(d) : d)));

  const save = async () => {
    setBusy(true);
    try {
      await api<PublicConfig>("/api/tools", {
        method: "PUT",
        body: {
          tool,
          pairs: drafts.map((d) => ({
            name: d.name,
            source: d.source,
            target: d.target,
            repositories: d.repositories.split(/[,\s]+/).filter(Boolean),
          })),
        },
      });
      setDrafts((ds) => ds.map((d) => ({ ...d, source: { ...d.source, token: "" }, target: { ...d.target, token: "" } })));
      toast.success(`${info.title}을 저장했습니다.`);
      onSaved();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{info.title}</CardTitle>
        <CardDescription>
          {info.description} 사용자·토큰·자격증명 저장소는 동기화하지 않습니다
          {tool === "jenkins" ? "(job 설정 안의 암호화 값은 설정 일부로 옮김)" : ""}.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {drafts.map((d, i) => (
          <div key={i} className="flex flex-col gap-3 rounded-md border p-3" data-tool-pair={i}>
            <div className="flex items-center gap-2">
              <Label htmlFor={`${tool}-${i}-name`} className="w-12 shrink-0">
                이름
              </Label>
              <Input
                id={`${tool}-${i}-name`}
                placeholder={tool === "jenkins" ? "dev" : "nexus"}
                value={d.name}
                onChange={(e) => update(i, (x) => ({ ...x, name: e.target.value }))}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`${info.title} ${i + 1} 삭제`}
                onClick={() => setDrafts(drafts.filter((_, j) => j !== i))}
              >
                <Trash2 />
              </Button>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              {(["source", "target"] as const).map((side) => {
                const prev = saved(d.name)?.[side];
                return (
                  <div key={side} className="flex flex-col gap-2">
                    <span className="text-xs font-medium">{side === "source" ? "source (온프레미스)" : "target (AWS)"}</span>
                    <Input
                      aria-label={`${d.name || i + 1} ${side} URL`}
                      type="url"
                      placeholder={info.placeholder[side]}
                      value={d[side].url}
                      onChange={(e) => update(i, (x) => ({ ...x, [side]: { ...x[side], url: e.target.value } }))}
                    />
                    <Input
                      aria-label={`${d.name || i + 1} ${side} 계정`}
                      placeholder="계정"
                      autoComplete="off"
                      value={d[side].user}
                      onChange={(e) => update(i, (x) => ({ ...x, [side]: { ...x[side], user: e.target.value } }))}
                    />
                    <Input
                      aria-label={`${d.name || i + 1} ${side} ${info.token}`}
                      type="password"
                      autoComplete="off"
                      placeholder={prev?.tokenSet ? "저장됨 — 바꿀 때만 입력" : info.token}
                      value={d[side].token}
                      onChange={(e) => update(i, (x) => ({ ...x, [side]: { ...x[side], token: e.target.value } }))}
                    />
                  </div>
                );
              })}
            </div>
            {tool === "nexus" && (
              <div className="flex flex-col gap-1">
                <Label htmlFor={`${tool}-${i}-repos`} className="text-xs">
                  비교할 hosted 저장소 (쉼표 구분, 비우면 전체)
                </Label>
                <Input
                  id={`${tool}-${i}-repos`}
                  placeholder="maven-releases, maven-snapshots"
                  value={d.repositories}
                  onChange={(e) => update(i, (x) => ({ ...x, repositories: e.target.value }))}
                />
              </div>
            )}
          </div>
        ))}
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              setDrafts([
                ...drafts,
                { name: "", source: { url: "", user: "", token: "" }, target: { url: "", user: "", token: "" }, repositories: "" },
              ])
            }
          >
            <Plus /> 연결 추가
          </Button>
          <Button type="button" size="sm" disabled={busy} onClick={save}>
            {busy && <Loader2 className="animate-spin" />} {info.title} 저장
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
