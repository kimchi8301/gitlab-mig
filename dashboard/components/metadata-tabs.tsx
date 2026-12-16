"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { DiffView } from "@/components/diff-view";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { KIND_LABELS, KINDS, type Kind } from "@/lib/types";

const META_KINDS: readonly Kind[] = KINDS.filter((k) => k !== "repos");
const LAST_KIND = "dx:metadata-kind";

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
