"use client";

import { useState } from "react";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/client";
import type { DockerRegistry, PublicConfig, Side, Tool, ToolPairPublic } from "@/lib/types";

type Draft = {
  name: string;
  source: { url: string; user: string; token: string };
  target: { url: string; user: string; token: string };
  repositories: string;
  dockerRegistries: DockerRegistry[];
  /** "원본proxy=대상hosted" 쉼표 구분 */
  proxyCopies: string;
  /** Nexus 신규 사용자 초기 비밀번호. 비우면 저장된 값 유지 */
  newUserPassword: string;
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
  dockerRegistries: p.dockerRegistries,
  proxyCopies: p.proxyCopies.map((c) => `${c.from}=${c.to}`).join(", "),
  newUserPassword: "",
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
            dockerRegistries: d.dockerRegistries,
            proxyCopies: d.proxyCopies
              .split(/[,\s]+/)
              .filter(Boolean)
              .map((s) => ({ from: s.split("=")[0] ?? "", to: s.split("=")[1] ?? "" })),
            ...(tool === "nexus" ? { newUserPassword: d.newUserPassword } : {}),
          })),
        },
      });
      setDrafts((ds) => ds.map((d) => ({ ...d, source: { ...d.source, token: "" }, target: { ...d.target, token: "" }, newUserPassword: "" })));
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
          {info.description}{" "}
          {tool === "jenkins"
            ? "사용자·토큰·자격증명 저장소는 동기화하지 않습니다(job 설정 안의 암호화 값은 설정 일부로 옮김)."
            : "저장소 정의·privilege·역할·로컬 사용자·realm·익명 접근은 설정 항목으로 맞춥니다. 토큰과 비밀번호는 옮기지 않습니다."}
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
                <Label htmlFor={`${tool}-${i}-proxycopy`} className="mt-2 text-xs">
                  proxy 캐시 → 대상 hosted 복사 (원본proxy=대상hosted, 쉼표 구분. 원본 proxy에 받아 둔 파일을 대상 hosted에 올림, 정방향만)
                </Label>
                <Input
                  id={`${tool}-${i}-proxycopy`}
                  placeholder="pypi-proxy=pypi-hosted, npm-proxy=npm-private"
                  value={d.proxyCopies}
                  onChange={(e) => update(i, (x) => ({ ...x, proxyCopies: e.target.value }))}
                />
                <span className="mt-2 text-xs">docker 저장소 레지스트리 주소 (docker 커넥터, 계정은 위 Nexus 계정을 씀. 추가·변경하면 비밀번호 다시 입력)</span>
                {d.dockerRegistries.map((r, k) => {
                  const setReg = (patch: Partial<DockerRegistry>) =>
                    update(i, (x) => ({ ...x, dockerRegistries: x.dockerRegistries.map((y, j) => (j === k ? { ...y, ...patch } : y)) }));
                  return (
                    <div key={k} className="grid items-center gap-2 md:grid-cols-[10rem_1fr_1fr_auto]">
                      <Input aria-label={`${d.name || i + 1} docker ${k + 1} 저장소`} placeholder="docker-hosted" value={r.repo} onChange={(e) => setReg({ repo: e.target.value })} />
                      <Input
                        aria-label={`${d.name || i + 1} docker ${k + 1} source 레지스트리`}
                        type="url"
                        placeholder="source http://nexus.internal:8083"
                        value={r.source}
                        onChange={(e) => setReg({ source: e.target.value })}
                      />
                      <Input
                        aria-label={`${d.name || i + 1} docker ${k + 1} target 레지스트리`}
                        type="url"
                        placeholder="target https://docker.example.com"
                        value={r.target}
                        onChange={(e) => setReg({ target: e.target.value })}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`docker 레지스트리 ${k + 1} 삭제`}
                        onClick={() => update(i, (x) => ({ ...x, dockerRegistries: x.dockerRegistries.filter((_, j) => j !== k) }))}
                      >
                        <Trash2 />
                      </Button>
                    </div>
                  );
                })}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="self-start"
                  onClick={() => update(i, (x) => ({ ...x, dockerRegistries: [...x.dockerRegistries, { repo: "", source: "", target: "" }] }))}
                >
                  <Plus /> docker 저장소 추가
                </Button>
                <Label htmlFor={`${tool}-${i}-newpw`} className="mt-2 text-xs">
                  신규 사용자 초기 비밀번호 (대상에 없는 로컬 사용자를 만들 때만 씀. 없으면 사용자 생성은 동기화 불가, target URL을 바꾸면 다시 입력)
                </Label>
                <Input
                  id={`${tool}-${i}-newpw`}
                  type="password"
                  autoComplete="new-password"
                  placeholder={saved(d.name)?.newUserPasswordSet ? "저장됨 — 바꿀 때만 입력" : "초기 비밀번호"}
                  value={d.newUserPassword}
                  onChange={(e) => update(i, (x) => ({ ...x, newUserPassword: e.target.value }))}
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
                { name: "", source: { url: "", user: "", token: "" }, target: { url: "", user: "", token: "" }, repositories: "", dockerRegistries: [], proxyCopies: "", newUserPassword: "" },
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
