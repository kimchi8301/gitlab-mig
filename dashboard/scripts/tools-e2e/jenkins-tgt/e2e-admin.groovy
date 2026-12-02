// tools-e2e 전용: 관리자 계정·권한과 API 토큰을 만든다. 비밀번호는 환경변수 E2E_ADMIN_PW로만 받는다
import jenkins.model.Jenkins
import hudson.security.*

def j = Jenkins.get()
def tokenFile = new File(j.rootDir, 'e2e-admin-token')
if (!tokenFile.exists()) {
  def realm = new HudsonPrivateSecurityRealm(false)
  realm.createAccount('admin', System.getenv('E2E_ADMIN_PW'))
  j.setSecurityRealm(realm)
  def m = new GlobalMatrixAuthorizationStrategy()
  m.add(Jenkins.ADMINISTER, 'admin')
  j.setAuthorizationStrategy(m)
  j.save()
  def u = hudson.model.User.getById('admin', true)
  def t = u.getProperty(jenkins.security.ApiTokenProperty).tokenStore.generateNewToken('e2e')
  u.save()
  tokenFile.text = t.plainValue
}
