// 시험 빌드 (05-verify.sh가 앞에 "def JOBS = ['a','b/c']"를 붙여 실행)
// 1) 큐 비우기(쌓인 타이머 빌드 제거)  2) 시험 job만 실행되게 임시 QueueTaskDispatcher 등록
// 3) 빌드 대기 해제 → 시험 빌드 완료까지 대기 → 다시 빌드 대기  4) 임시 dispatcher 제거, 그사이 쌓인 큐 비우기
// 빌드 대기 중에는 실행 중인 Pipeline도 "Pausing (Preparing for shutdown)"으로 멈추므로 끝날 때까지 대기를 풀어 둠.
// 대기를 푼 동안 타이머가 시작한 다른 job은 dispatcher가 막음(큐에만 쌓였다가 마지막에 지움)
import java.util.concurrent.TimeUnit
import hudson.model.Queue
import hudson.model.queue.QueueTaskDispatcher
import hudson.model.queue.CauseOfBlockage

class MigVerifyOnly extends QueueTaskDispatcher {
  Set<String> allowed
  CauseOfBlockage canRun(Queue.Item item) {
    def owner = item.task.ownerTask
    def name = (owner instanceof hudson.model.Item) ? owner.fullName : String.valueOf(owner)
    if (allowed.contains(name)) return null
    return new CauseOfBlockage() { String getShortDescription() { 'migration verify: only test jobs may run' } }
  }
}

def j = jenkins.model.Jenkins.get()
// 컷오버 후(빌드 대기 아님)에 다시 돌리면 큐·dispatcher·대기 상태를 건드리지 않고 빌드만 함
def wasQuiet = j.isQuietingDown()
def d = new MigVerifyOnly(allowed: JOBS as Set)
def ext = j.getExtensionList(QueueTaskDispatcher)
if (wasQuiet) {
  def cleared = j.queue.items.length
  j.queue.clear()
  println "INFO\tqueue cleared ${cleared}"
  ext.add(d)
}
def futures = []
try {
  if (wasQuiet) j.doCancelQuietDown()
  JOBS.each { n ->
    def p = j.getItemByFullName(n, hudson.model.Job)
    if (p == null) { println "ERROR\tjob not found ${n}"; return }
    def pre = p.nextBuildNumber
    futures << [n, p.scheduleBuild2(0), pre]
  }
  futures.each { f ->
    try {
      def b = f[1].get(150, TimeUnit.SECONDS)
      println "BUILD\t${f[0]}\t${b.number}\t${b.result}\t${f[2]}"
    } catch (e) { println "ERROR\t${f[0]} not finished: ${e}" }
  }
} finally {
  if (wasQuiet) {
    j.doQuietDown()
    ext.remove(d)
    def left = j.queue.items.collect { it.task.fullDisplayName }
    j.queue.clear()
    println "INFO\tqueue cleared after test: ${left}"
  }
}
println "WAS_QUIET\t${wasQuiet}"
println "QUIET\t${j.isQuietingDown()}"
null
