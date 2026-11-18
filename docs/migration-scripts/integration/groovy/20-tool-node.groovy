// JDK 8 도구(jdk8)와 SSH 빌드 에이전트 노드(가이드 8.1: JavaPath=Java 21, 라벨 build, Exclusive)
import jenkins.model.Jenkins
import hudson.model.*
import hudson.slaves.*
import hudson.plugins.sshslaves.SSHLauncher
import hudson.plugins.sshslaves.verifiers.ManuallyProvidedKeyVerificationStrategy
def j = Jenkins.get()
def desc = j.getDescriptorByType(JDK.DescriptorImpl)
def jdks = desc.getInstallations().findAll { it.name != 'jdk8' } + [new JDK('jdk8', '/usr/lib/jvm/java-1.8.0-openjdk')]
desc.setInstallations(jdks as JDK[]); desc.save()
println 'jdk tools=' + desc.getInstallations().collect { it.name + ':' + it.home }

def l = new SSHLauncher('mig-integ-agent', 22, 'mig-integ-agent-ssh')
l.setJavaPath('/usr/lib/jvm/jre-21/bin/java')
l.setSshHostKeyVerificationStrategy(new ManuallyProvidedKeyVerificationStrategy('@@AGENT_HOSTKEY@@'))
l.setLaunchTimeoutSeconds(120); l.setMaxNumRetries(3); l.setRetryWaitTime(10)
def n = new DumbSlave('mig-integ-agent', '/home/jenkins/agent', l)
n.setNodeDescription('mig-integ 통합 시험용 빌드 에이전트 (Rocky 9.5, Java 21 실행, JDK 8 빌드)')
n.setLabelString('build mig-integ'); n.setNumExecutors(2); n.setMode(Node.Mode.EXCLUSIVE)
n.setRetentionStrategy(new RetentionStrategy.Always())
j.addNode(n)   // 같은 이름이면 교체
println 'node=' + n.nodeName + ' labels=' + n.labelString
null
