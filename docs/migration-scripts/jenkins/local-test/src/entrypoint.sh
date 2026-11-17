#!/bin/bash
# 첫 기동 때만 구버전 플러그인과 시드 스크립트를 홈에 넣음. 시드 스크립트는 실행 후 스스로 지움
set -e
H=/var/jenkins_home
if [ ! -e "$H/.seed-placed" ]; then
  mkdir -p "$H/plugins" "$H/init.groovy.d"
  cp /seed/plugins/* "$H/plugins/"
  cp /seed/seed.groovy "$H/init.groovy.d/zz-seed.groovy"
  touch "$H/.seed-placed"
  chown -R tomcat:tomcat "$H"
fi
/usr/sbin/sshd
exec runuser -u tomcat -- /usr/local/tomcat/bin/catalina.sh run
