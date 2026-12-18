"use client";

import { useState } from "react";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useAppState } from "@/components/app-state";
import { ConnectionCards } from "@/components/connection-cards";
import { ToolSettings } from "@/components/tool-settings";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/client";
import {
  KIND_LABELS,
  SYNC_ORDER,
  TOOLS,
  type ConnectionTest,
  type GroupMapping,
  type Options,
  type PublicConfig,
  type Side,
} from "@/lib/types";

const SIDE_INFO: Record<Side, { title: string; description: string; placeholder: string }> = {
  source: { title: "source", description: "이관 원본 (온프레미스 GitLab)", placeholder: "http://gitlab.internal" },
  target: { title: "target", description: "이관 대상 (AWS EC2 GitLab)", placeholder: "https://gitlab.example.com" },
};

const OPTION_INFO: { key: "preserveAuthor" | "allowForcePush" | "archiveMrRefs"; label: string; description: string }[] = [
  {
    key: "preserveAuthor",
    label: "작성자 유지",
    description: "이슈·MR·댓글을 원본 작성자 명의로 만듭니다. 토큰에 sudo 범위가 필요합니다.",
  },
  {
    key: "allowForcePush",
    label: "강제 push 허용",
    description: "분기된 브랜치·바뀐 태그를 원본 기준으로 덮어씁니다. 대상에만 있던 커밋은 사라집니다.",
  },
  {
    key: "archiveMrRefs",
    label: "MR에만 있는 커밋을 보관 태그로 올림",
    description:
      "squash 병합 뒤 브랜치를 지웠거나 fork에서 온 MR처럼 MR ref에만 있는 커밋을 target에 mr-archive/<MR 번호> 태그로 올립니다. 태그 push로 파이프라인이 돌지 않게 ci.skip을 붙입니다.",
  },
];

function SettingsForm({ config, onSaved }: { config: PublicConfig; onSaved(): void }) {
  const [urls, setUrls] = useState({ source: config.source.url, target: config.target.url });
  const [tokens, setTokens] = useState({ source: "", target: "" });
  const [mappings, setMappings] = useState<GroupMapping[]>(config.groupMappings);
  const [options, setOptions] = useState<Options>(config.options);
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [tests, setTests] = useState<ConnectionTest[]>();

  const save = async () => {
    await api<PublicConfig>("/api/settings", {
      method: "PUT",
      body: {
        source: { url: urls.source, token: tokens.source },
        target: { url: urls.target, token: tokens.target },
        groupMappings: mappings,
      },
    });
    // 켬/끔·방향·주기는 상단 바가 관리하므로 이 화면의 옵션만 바꾼다
    await api<PublicConfig>("/api/settings", {
      method: "PATCH",
      body: { preserveAuthor: options.preserveAuthor, allowForcePush: options.allowForcePush, archiveMrRefs: options.archiveMrRefs,
        autoKinds: options.autoKinds,
        autoScope: options.autoScope,
        autoTools: options.autoTools,
      },
    });
    setTokens({ source: "", target: "" });
    onSaved();
  };

  const submit = async (mode: "save" | "test") => {
    setBusy(mode);
    try {
      await save();
      if (mode === "test") {
        const results = await api<ConnectionTest[]>("/api/settings/test", { method: "POST" });
        setTests(results);
        if (results.every((r) => r.ok)) toast.success("저장했고 양쪽 연결에 성공했습니다.");
        else toast.error("저장했지만 연결에 실패한 쪽이 있습니다. 아래 결과를 확인하세요.");
      } else {
        toast.success("설정을 저장했습니다.");
      }
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const setMapping = (i: number, patch: Partial<GroupMapping>) =>
    setMappings(mappings.map((m, j) => (j === i ? { ...m, ...patch } : m)));

  return (
    <form
      className="flex max-w-4xl flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault();
        submit("save");
      }}
    >
      <div className="grid gap-4 md:grid-cols-2">
        {(["source", "target"] as const).map((side) => (
          <Card key={side}>
            <CardHeader>
              <CardTitle className="text-base">{SIDE_INFO[side].title}</CardTitle>
              <CardDescription>{SIDE_INFO[side].description}</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${side}-url`}>URL</Label>
                <Input
                  id={`${side}-url`}
                  type="url"
                  required
                  placeholder={SIDE_INFO[side].placeholder}
                  value={urls[side]}
                  onChange={(e) => setUrls({ ...urls, [side]: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${side}-token`}>액세스 토큰</Label>
                <Input
                  id={`${side}-token`}
                  type="password"
                  autoComplete="off"
                  disabled={config[side].fromEnv}
                  placeholder={
                    config[side].fromEnv
                      ? "환경변수로 설정됨"
                      : config[side].tokenSet
                        ? `저장됨 (${config[side].tokenHint}) — 바꿀 때만 입력`
                        : "glpat-…"
                  }
                  value={tokens[side]}
                  onChange={(e) => setTokens({ ...tokens, [side]: e.target.value })}
                />
                <p className="text-muted-foreground text-xs">관리자 계정의 api + sudo 범위 토큰을 권장합니다.</p>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">그룹 매핑</CardTitle>
          <CardDescription>
            비교·동기화할 그룹의 전체 경로입니다. 하위그룹과 프로젝트는 같은 상대 경로끼리 짝을 맞춥니다.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {mappings.map((m, i) => (
            <div key={i} className="flex items-center gap-2">
              <Input
                aria-label={`매핑 ${i + 1} source 그룹 경로`}
                placeholder="source 그룹 경로"
                value={m.source}
                onChange={(e) => setMapping(i, { source: e.target.value })}
              />
              <span className="text-muted-foreground">↔</span>
              <Input
                aria-label={`매핑 ${i + 1} target 그룹 경로`}
                placeholder="target 그룹 경로"
                value={m.target}
                onChange={(e) => setMapping(i, { target: e.target.value })}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`매핑 ${i + 1} 삭제`}
                onClick={() => setMappings(mappings.filter((_, j) => j !== i))}
              >
                <Trash2 />
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-start"
            onClick={() => setMappings([...mappings, { source: "", target: "" }])}
          >
            <Plus /> 매핑 추가
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">동기화 옵션</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {OPTION_INFO.map((o) => (
            <div key={o.key} className="flex items-start justify-between gap-4">
              <div>
                <Label htmlFor={`opt-${o.key}`}>{o.label}</Label>
                <p className="text-muted-foreground mt-1 text-xs">{o.description}</p>
              </div>
              <Switch
                id={`opt-${o.key}`}
                checked={options[o.key]}
                onCheckedChange={(v) => setOptions({ ...options, [o.key]: v })}
              />
            </div>
          ))}
          <div className="flex items-start justify-between gap-4">
            <div>
              <Label htmlFor="opt-autoScope">자동 동기화 범위: 전체 최상위 그룹</Label>
              <p className="text-muted-foreground mt-1 text-xs">
                켜면 주기 동기화가 위의 그룹 매핑 대신 source의 최상위 그룹 전체를 같은 경로의 target 그룹으로 동기화합니다.
                사용자는 한 번만 실행합니다. 끄면 설정한 그룹 매핑만 돕니다.
              </p>
            </div>
            <Switch
              id="opt-autoScope"
              checked={options.autoScope === "all"}
              onCheckedChange={(v) => setOptions({ ...options, autoScope: v ? "all" : "mappings" })}
            />
          </div>
          <div>
            <Label>자동 동기화 종류</Label>
            <p className="text-muted-foreground mt-1 text-xs">
              주기 동기화에 넣을 종류입니다. 버튼으로 하는 비교·동기화는 이 설정과 상관없이 종류마다 따로 실행됩니다.
              앞 단계(예: 사용자, 그룹·프로젝트)를 빼면 뒤 단계에서 그 대상이 없는 항목은 건너뜁니다.
            </p>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
              {SYNC_ORDER.map((k) => (
                <div key={k} className="flex items-center gap-1.5">
                  <Checkbox
                    id={`auto-${k}`}
                    checked={options.autoKinds.includes(k)}
                    onCheckedChange={(v) =>
                      setOptions({
                        ...options,
                        autoKinds: v ? [...options.autoKinds, k] : options.autoKinds.filter((x) => x !== k),
                      })
                    }
                  />
                  <Label htmlFor={`auto-${k}`} className="text-sm font-normal">
                    {KIND_LABELS[k]}
                  </Label>
                </div>
              ))}
            </div>
          </div>
          <div>
            <Label>자동 동기화 도구</Label>
            <p className="text-muted-foreground mt-1 text-xs">
              켜면 주기 동기화가 GitLab 다음에 등록한 Jenkins·Nexus 연결 쌍을 source → target 으로 맞춥니다. 기본은 꺼짐(버튼으로만 실행)입니다.
            </p>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
              {TOOLS.map((t) => (
                <div key={t} className="flex items-center gap-1.5">
                  <Checkbox
                    id={`auto-${t}`}
                    checked={options.autoTools.includes(t)}
                    onCheckedChange={(v) =>
                      setOptions({
                        ...options,
                        autoTools: v ? [...options.autoTools, t] : options.autoTools.filter((x) => x !== t),
                      })
                    }
                  />
                  <Label htmlFor={`auto-${t}`} className="text-sm font-normal">
                    {KIND_LABELS[t]}
                  </Label>
                </div>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="flex gap-2">
        <Button type="submit" disabled={!!busy}>
          {busy === "save" && <Loader2 className="animate-spin" />} 저장
        </Button>
        <Button type="button" variant="outline" disabled={!!busy} onClick={() => submit("test")}>
          {busy === "test" && <Loader2 className="animate-spin" />} 저장 후 연결 테스트
        </Button>
      </div>

      {tests && <ConnectionCards tests={tests} loading={false} />}
    </form>
  );
}

export default function SettingsPage() {
  const { config, configError, reloadConfig } = useAppState();
  return (
    <>
      <PageHeader
        title="설정"
        description="토큰은 서버의 data/config.json에만 저장하며 화면에는 끝 4자리만 보여줍니다."
      />
      {configError && <p className="text-destructive text-sm">{configError}</p>}
      {config ? (
        <div className="flex max-w-4xl flex-col gap-6">
          <SettingsForm config={config} onSaved={reloadConfig} />
          {TOOLS.map((t) => (
            <ToolSettings key={t} tool={t} pairs={config[t]} onSaved={reloadConfig} />
          ))}
        </div>
      ) : (
        !configError && <Skeleton className="h-64 max-w-4xl" />
      )}
    </>
  );
}
