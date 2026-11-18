// 통합 시험용 자격증명 (재실행 시 같은 ID로 갱신). @@...@@ 자리는 run-integration.sh가 채워 임시 파일로만 보냄
import com.cloudbees.plugins.credentials.*
import com.cloudbees.plugins.credentials.domains.Domain
import com.cloudbees.plugins.credentials.impl.UsernamePasswordCredentialsImpl
import com.cloudbees.jenkins.plugins.sshcredentials.impl.BasicSSHUserPrivateKey
import org.jenkinsci.plugins.plaincredentials.impl.FileCredentialsImpl
def store = SystemCredentialsProvider.getInstance().getStore()
def d = Domain.global()
def b64 = { String s -> new String(s.decodeBase64(), 'UTF-8') }
def upsert = { c ->
  def old = store.getCredentials(d).find { it.id == c.id }
  if (old) { store.updateCredentials(d, old, c); println "updated ${c.id}" } else { store.addCredentials(d, c); println "added ${c.id}" }
}
def G = CredentialsScope.GLOBAL
upsert(new BasicSSHUserPrivateKey(G, 'mig-integ-agent-ssh', 'jenkins',
  new BasicSSHUserPrivateKey.DirectEntryPrivateKeySource(b64('@@AGENT_KEY_B64@@')), null, 'mig-integ: 컨트롤러 → 빌드 에이전트 SSH'))
upsert(new BasicSSHUserPrivateKey(G, 'mig-integ-app-ssh', 'deploy',
  new BasicSSHUserPrivateKey.DirectEntryPrivateKeySource(b64('@@APP_KEY_B64@@')), null, 'mig-integ: 에이전트 → 서비스 서버(deploy) SSH'))
upsert(new UsernamePasswordCredentialsImpl(G, 'mig-integ-gitlab', 'mig-integ: GitLab deploy token (read_repository)',
  '@@GITLAB_DEPLOY_USER@@', b64('@@GITLAB_DEPLOY_TOKEN_B64@@')))
upsert(new UsernamePasswordCredentialsImpl(G, 'mig-integ-nexus-deployer', 'mig-integ: Nexus 배포 전용 계정',
  'mig-integ-deployer', b64('@@DEPLOYER_PASS_B64@@')))
upsert(new UsernamePasswordCredentialsImpl(G, 'mig-integ-nexus-reader', 'mig-integ: Nexus 읽기 전용 계정(서비스 서버 다운로드용)',
  'mig-integ-reader', b64('@@READER_PASS_B64@@')))
upsert(new FileCredentialsImpl(G, 'mig-integ-maven-settings', 'mig-integ: Maven settings.xml (mirror=maven-public, 비밀번호는 환경변수)',
  'settings.xml', SecretBytes.fromBytes('@@SETTINGS_B64@@'.decodeBase64())))
null
