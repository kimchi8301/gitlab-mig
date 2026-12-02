# tools-e2e 대상 Jenkins: 실제 대상과 같은 2.580.2 LTS(Java 21) + 소스 job을 읽는 데 필요한 플러그인 최신판
FROM jenkins/jenkins:2.580.2-lts-jdk21
RUN jenkins-plugin-cli --plugins cloudbees-folder workflow-aggregator credentials plain-credentials matrix-auth maven-plugin workflow-multibranch
COPY e2e-admin.groovy /usr/share/jenkins/ref/init.groovy.d/e2e-admin.groovy
ENV JAVA_OPTS="-Djenkins.install.runSetupWizard=false -Xmx768m"
