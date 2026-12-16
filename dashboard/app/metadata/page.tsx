import { MetadataTabs } from "@/components/metadata-tabs";
import { PageHeader } from "@/components/page-header";
import { KINDS, type Kind } from "@/lib/types";

export default async function MetadataPage({ searchParams }: PageProps<"/metadata">) {
  const { kind } = await searchParams;
  const fromUrl = KINDS.includes(kind as Kind) && kind !== "repos";
  const initial = fromUrl ? (kind as Kind) : "users";
  return (
    <>
      <PageHeader title="메타데이터" description="그룹·사용자·이슈·MR 등의 차이를 비교하고 REST API로 맞춥니다." />
      <MetadataTabs initial={initial} fromUrl={fromUrl} />
    </>
  );
}
