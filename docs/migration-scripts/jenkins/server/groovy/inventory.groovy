// 검증용 목록 (읽기 전용). 탭 구분 출력
def j = jenkins.model.Jenkins.get()
j.getAllItems(hudson.model.TopLevelItem).each { i ->
  def isJob = i instanceof hudson.model.Job
  println "ITEM\t${i.fullName}\t${i.getClass().simpleName}\t${isJob ? i.nextBuildNumber : '-'}\t${isJob ? (i.lastBuild?.number ?: '-') : '-'}"
}
println "VIEWS\t${j.views.size()}"
// SYSTEM 등 내장 id는 users/ 폴더가 없으므로 제외
println "USERS\t${hudson.model.User.getAll().findAll { !(it.id in ['SYSTEM', 'unknown', 'anonymous']) }.size()}"
println "NODES\t${j.nodes.size()}"
println "QUIET\t${j.isQuietingDown()}"
println "EXECUTORS\t${j.numExecutors}"
println "FAILED_PLUGINS\t${j.pluginManager.failedPlugins.size()}"
println "OLD_DATA\t${j.getExtensionList(hudson.diagnosis.OldDataMonitor).get(0).data.size()}"
println "QUEUE\t${j.queue.items.length}"
def sa = j.pluginManager.getPlugin('script-security') ? org.jenkinsci.plugins.scriptsecurity.scripts.ScriptApproval.get().pendingScripts.size() : '-'
println "PENDING_SCRIPTS\t${sa}"
null
