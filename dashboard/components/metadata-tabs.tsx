"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { DiffView } from "@/components/diff-view";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { KIND_LABELS, KINDS, type Kind } from "@/lib/types";

const META_KINDS = KINDS.filter((k) => k !== "repos");

export function MetadataTabs({ initial }: { initial: Kind }) {
  const router = useRouter();
  const [kind, setKind] = useState<Kind>(initial);
  // 새로고침·링크 공유 때 같은 탭이 열리도록 주소에도 남긴다
  const select = (next: Kind) => {
    setKind(next);
    router.replace(`/metadata?kind=${next}`, { scroll: false });
  };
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
