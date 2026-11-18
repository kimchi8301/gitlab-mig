// 로컬 검증용 재적용 예시: 새 Jenkins에서만 한 설정(시스템 메시지)을 최종 rsync 뒤 다시 적용
def j = jenkins.model.Jenkins.get()
j.setSystemMessage('AWS 이관 완료 (local)')
j.save()
println 'systemMessage=' + j.systemMessage
null
