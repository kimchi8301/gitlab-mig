import { DiffView } from "@/components/diff-view";
import { PageHeader } from "@/components/page-header";

export default function ReposPage() {
  return (
    <>
      <PageHeader
        title="소스 싱크"
        description="그룹 안 프로젝트의 브랜치·태그 커밋을 비교하고, 원본의 커밋을 대상에 push합니다."
      />
      <DiffView kind="repos" />
    </>
  );
}
