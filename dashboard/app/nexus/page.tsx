import { PageHeader } from "@/components/page-header";
import { ToolView } from "@/components/tool-view";

export default function NexusPage() {
  return (
    <>
      <PageHeader
        title="Nexus 파일"
        description="hosted 저장소의 파일을 SHA-1 로 비교하고 원본 파일을 대상 저장소에 올립니다(maven2·raw). 사용자·토큰은 옮기지 않습니다."
      />
      <ToolView tool="nexus" />
    </>
  );
}
