#!/bin/sh
# 온프레미스 Tomcat에서 JENKINS_HOME을 지정하던 방식(시스템 프로퍼티)을 재현
CATALINA_OPTS="$CATALINA_OPTS -DJENKINS_HOME=/var/jenkins_home -Djenkins.install.runSetupWizard=false -Xmx768m"
export CATALINA_OPTS
