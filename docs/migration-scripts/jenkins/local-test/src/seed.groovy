// 로컬 검증 전용 시드: 사용자·권한·자격증명·노드·job·뷰를 만든다. 실행 후 이 파일을 지운다.
// 비밀값은 컨테이너 환경변수(SEED_*)로만 받는다.
import jenkins.model.Jenkins
import hudson.model.*
import hudson.security.*
import hudson.slaves.*
import com.cloudbees.plugins.credentials.*
import com.cloudbees.plugins.credentials.domains.Domain
import com.cloudbees.plugins.credentials.impl.UsernamePasswordCredentialsImpl
import org.jenkinsci.plugins.plaincredentials.impl.StringCredentialsImpl
import com.cloudbees.hudson.plugins.folder.Folder
import hudson.util.Secret

def env = System.getenv()
def j = Jenkins.get()
def self = new File(j.rootDir, 'init.groovy.d/zz-seed.groovy')

if (j.getItem('freestyle-hello') == null) {
  def realm = new HudsonPrivateSecurityRealm(false)
  realm.createAccount('admin', env.SEED_ADMIN_PW)
  realm.createAccount('dev1', env.SEED_DEV_PW)
  j.setSecurityRealm(realm)
  def m = new GlobalMatrixAuthorizationStrategy()
  m.add(Jenkins.ADMINISTER, 'admin')
  m.add(Jenkins.READ, 'dev1'); m.add(Item.READ, 'dev1'); m.add(Item.BUILD, 'dev1')
  j.setAuthorizationStrategy(m)
  j.setNumExecutors(2)

  def store = SystemCredentialsProvider.getInstance().getStore()
  store.addCredentials(Domain.global(), new UsernamePasswordCredentialsImpl(CredentialsScope.GLOBAL,
      'nexus-deploy', 'Nexus deploy', 'deployer', env.SEED_CRED_PW))
  store.addCredentials(Domain.global(), new StringCredentialsImpl(CredentialsScope.GLOBAL,
      'gitlab-token', 'GitLab API token', Secret.fromString(env.SEED_CRED_TOKEN)))

  // 서비스 서버 에이전트(접속하지 않음): 이관 대상에서 빠져야 하는 노드
  def node = new DumbSlave('svc-server-01', '/home/deploy/jenkins', new JNLPLauncher(true))
  node.setLabelString('svc-server deploy')
  node.setNumExecutors(1)
  node.setMode(Node.Mode.EXCLUSIVE)
  j.addNode(node)

  def x = { String s -> new ByteArrayInputStream(s.getBytes('UTF-8')) }
  def fs = { String cmd, String node2 -> """<project><description>seed</description>
<keepDependencies>false</keepDependencies><properties/><scm class="hudson.scm.NullSCM"/>
${node2 ? "<assignedNode>${node2}</assignedNode><canRoam>false</canRoam>" : "<canRoam>true</canRoam>"}
<disabled>false</disabled><triggers/><concurrentBuild>false</concurrentBuild>
<builders><hudson.tasks.Shell><command>${cmd}</command></hudson.tasks.Shell></builders>
<publishers/><buildWrappers/></project>""" }
  def pl = { String script, String trig -> """<flow-definition plugin="workflow-job">
<description>seed</description><keepDependencies>false</keepDependencies>
<properties>${trig ? "<org.jenkinsci.plugins.workflow.job.properties.PipelineTriggersJobProperty><triggers><hudson.triggers.TimerTrigger><spec>${trig}</spec></hudson.triggers.TimerTrigger></triggers></org.jenkinsci.plugins.workflow.job.properties.PipelineTriggersJobProperty>" : ""}</properties>
<definition class="org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition" plugin="workflow-cps">
<script>${script}</script><sandbox>true</sandbox></definition><triggers/><disabled>false</disabled></flow-definition>""" }

  j.createProjectFromXML('freestyle-hello', x(fs('echo hello from freestyle', null)))
  j.createProjectFromXML('freestyle-svc-deploy', x(fs('echo deploy on service server', 'svc-server-01')))
  j.createProjectFromXML('pipeline-hello', x(pl("pipeline { agent none; stages { stage('hi') { steps { echo 'hello from pipeline' } } } }", null)))
  j.createProjectFromXML('pipeline-timer', x(pl("echo 'timer build'", 'H/2 * * * *')))
  j.createProjectFromXML('maven-app', x("""<maven2-moduleset plugin="maven-plugin"><description>seed</description>
<keepDependencies>false</keepDependencies><properties/><scm class="hudson.scm.NullSCM"/>
<assignedNode>svc-server-01</assignedNode><canRoam>false</canRoam><disabled>false</disabled><triggers/>
<concurrentBuild>false</concurrentBuild><rootPOM>pom.xml</rootPOM><goals>package</goals>
<aggregatorStyleBuild>true</aggregatorStyleBuild><reporters/><publishers/><buildWrappers/><prebuilders/><postbuilders/>
</maven2-moduleset>"""))
  def f = j.createProject(Folder, 'team-a')
  f.createProjectFromXML('pipeline-inner', x(pl("echo 'inner pipeline'", null)))

  def v = new ListView('ops', j)
  v.add(j.getItem('freestyle-hello')); v.add(j.getItem('freestyle-svc-deploy'))
  j.addView(v)
  j.save()

  def u = User.getById('admin', true)
  def t = u.getProperty(jenkins.security.ApiTokenProperty).tokenStore.generateNewToken('migration')
  u.save()
  new File('/tmp/seed-admin-token').text = t.plainValue
}
self.delete()
