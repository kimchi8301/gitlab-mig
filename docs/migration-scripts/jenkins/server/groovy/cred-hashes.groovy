// 전역 자격증명의 id·종류·비밀값 해시(sha256 앞 16자)를 출력한다. 비밀값 자체는 출력하지 않는다.
// 소스(2.346.x)와 대상(2.580.x) 양쪽에서 같은 스크립트로 실행해 복호화 결과를 비교한다. 읽기 전용.
import java.security.MessageDigest
def h = { String s -> s == null ? '-' : MessageDigest.getInstance('SHA-256').digest(s.getBytes('UTF-8')).encodeHex().toString().take(16) }
def store = com.cloudbees.plugins.credentials.SystemCredentialsProvider.getInstance()
store.getCredentials().sort { it.id }.each { c ->
  def secret = null
  if (c.hasProperty('password') && c.password != null) secret = c.password.plainText
  else if (c.hasProperty('secret') && c.secret != null) secret = c.secret.plainText
  else if (c.hasProperty('privateKey')) secret = c.privateKey
  println "${c.id}\t${c.getClass().simpleName}\t${h(secret)}"
}
null
