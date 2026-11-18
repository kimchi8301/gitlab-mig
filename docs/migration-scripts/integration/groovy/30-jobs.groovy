// mig-integ 폴더와 job 2개(빌드·배포). 대상 컨트롤러에 git이 없어 'Pipeline script from SCM'은 쓸 수 없음(RESULT 결함 D1)
// → 저장소의 Jenkinsfile 내용을 job 정의로 넣고, checkout은 에이전트에서 git 단계로 함
import jenkins.model.Jenkins
import hudson.model.*
import com.cloudbees.hudson.plugins.folder.Folder
import org.jenkinsci.plugins.workflow.job.WorkflowJob
import org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition
import org.jenkinsci.plugins.workflow.cps.CpsScmFlowDefinition
import hudson.plugins.git.*
def j = Jenkins.get()
def f = j.getItem('mig-integ') ?: j.createProject(Folder, 'mig-integ')
def b64 = { String s -> new String(s.decodeBase64(), 'UTF-8') }
def mk = { String name, String desc ->
  def job = f.getItem(name) ?: f.createProject(WorkflowJob, name); job.setDescription(desc); job }
def build = mk('sample-app', 'GitLab mig-integ/sample-app → JDK 8 빌드 → Nexus 배포 → 배포 job 호출 (정의 = 저장소 Jenkinsfile)')
build.setDefinition(new CpsFlowDefinition(b64('@@JENKINSFILE_B64@@'), true)); build.save()
def dep = mk('sample-app-deploy', '서비스 서버(mig-integ-app)에 Nexus jar 배포·실행 (정의 = 저장소 Jenkinsfile.deploy)')
dep.removeProperty(ParametersDefinitionProperty)
dep.addProperty(new ParametersDefinitionProperty(new StringParameterDefinition('VERSION', '', '배포할 sample-app 버전 (Nexus maven-releases)')))
dep.setDefinition(new CpsFlowDefinition(b64('@@JENKINSFILE_DEPLOY_B64@@'), true)); dep.save()
// 결함 재현용: 운영에서 흔한 'Pipeline script from SCM' 정의 (컨트롤러가 Jenkinsfile을 직접 가져옴)
def probe = mk('scm-probe', '결함 재현: Pipeline script from SCM (컨트롤러에 git 필요)')
def scm = new GitSCM(GitSCM.createRepoList('http://gitlab-target/mig-integ/sample-app.git', 'mig-integ-gitlab'),
  [new BranchSpec('*/main')], null, null, [])
def def2 = new CpsScmFlowDefinition(scm, 'Jenkinsfile.probe'); def2.setLightweight(true)
probe.setDefinition(def2); probe.save()
println 'jobs=' + f.getItems().collect { it.fullName }
null
