"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { DiffView } from "@/components/diff-view";
import { useAppState } from "@/components/app-state";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { diffAgeMinutes, isOldDiff, useNow, useSavedResult, type DiffResponse } from "@/lib/client";
import { KIND_LABELS, KINDS, type Kind } from "@/lib/types";

const META_KINDS: readonly Kind[] = KINDS.filter((k) => k !== "repos");
const LAST_KIND = "dx:metadata-kind";

/** 마지막 비교에서 동기화할 건수(전체 동기화 버튼의 건수와 같음). 비교한 적 없거나 0이면 표시하지 않는다 */
function SyncCount({ kind }: { kind: Kind }) {
  const { config, mappingIndex, direction } = useAppState();
  // DiffView가 저장하는 비교 결과와 같은 주소
  const url = config && (mappingIndex === "all" || config.groupMappings.length > 0) ? `/api/diff?kind=${kind}&mapping=${mappingIndex}&direction=${direction}` : null;
  const data = useSavedResult<DiffResponse>(url);
  const now = useNow();
  const n = data?.summary?.syncable ?? 0;
  if (n <= 0) return null;
  // 오래된 결과의 건수는 낡음으로 표시한다(탭을 열면 DiffView가 다시 비교한다)
  return isOldDiff(data, undefined, now) ? (
    <span className="text-amber-700 tabular-nums dark:text-amber-400" title={`${diffAgeMinutes(data, undefined, now)}분 전 비교 결과 — 다시 비교 필요`}>
      ({n}, 낡음)
    </span>
  ) : (
    <span className="text-muted-foreground tabular-nums">({n})</span>
  );
}

/** fromUrl이 false면(메뉴로 들어옴) 마지막에 보던 탭을 연다 */
export function MetadataTabs({ initial, fromUrl }: { initial: Kind; fromUrl: boolean }) {
  const router = useRouter();
  // 선택한 탭은 주소에 둔다(새로고침·링크 공유 때 같은 탭이 열린다)
  const fromParams = useSearchParams().get("kind") as Kind | null;
  const kind = fromParams && META_KINDS.includes(fromParams) ? fromParams : initial;
  const select = (next: Kind) => {
    localStorage.setItem(LAST_KIND, next);
    router.replace(`/metadata?kind=${next}`, { scroll: false });
  };
  // 메뉴로 들어오면 마지막에 보던 탭으로 옮긴다
  useEffect(() => {
    if (fromUrl) return localStorage.setItem(LAST_KIND, initial);
    const last = localStorage.getItem(LAST_KIND) as Kind | null;
    if (last && last !== initial && META_KINDS.includes(last)) router.replace(`/metadata?kind=${last}`, { scroll: false });
  }, [fromUrl, initial, router]);
  return (
    <Tabs value={kind} onValueChange={(v) => select(v as Kind)}>
      <TabsList className="mb-4">
        {META_KINDS.map((k) => (
          <TabsTrigger key={k} value={k}>
            {KIND_LABELS[k]}
            <SyncCount kind={k} />
          </TabsTrigger>
        ))}
      </TabsList>
      {/* 선택한 탭만 비교를 실행한다 */}
      <TabsContent value={kind}>
        <DiffView key={kind} kind={kind} />
      </TabsContent>
    </Tabs>
  );
}
