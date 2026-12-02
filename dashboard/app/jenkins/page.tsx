import { PageHeader } from "@/components/page-header";
import { ToolView } from "@/components/tool-view";

export default function JenkinsPage() {
  return (
    <>
      <PageHeader
        title="Jenkins job"
        description="job·폴더의 config.xml 을 비교하고 원본 설정을 대상에 씁니다. 사용자·토큰·자격증명은 옮기지 않습니다."
      />
      <ToolView tool="jenkins" />
    </>
  );
}
