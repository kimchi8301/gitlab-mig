import { PageHeader } from "@/components/page-header";
import { ToolView } from "@/components/tool-view";

export default function NexusPage() {
  return (
    <>
      <PageHeader
        title="Nexus 파일"
        description="hosted 저장소의 파일을 SHA-1 로 비교하고 원본 파일을 대상 저장소에 올립니다(maven2·raw는 경로 PUT, npm·pypi는 업로드 API, docker는 레지스트리 API). proxy·group 저장소의 파일은 동기화하지 않습니다(저장소 정의만 설정 항목). 사용자·토큰은 옮기지 않습니다."
      />
      <ToolView tool="nexus" />
    </>
  );
}
