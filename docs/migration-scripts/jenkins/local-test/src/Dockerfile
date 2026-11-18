# 로컬 검증용 "온프레미스" 소스: Tomcat 9.0.83 + Jenkins 2.346.3 WAR (컨텍스트 /jenkins)
# Tomcat은 전용 계정(tomcat, uid 1001)으로 실행 → 홈 파일은 이 계정만 읽을 수 있음(운영과 같은 조건)
FROM tomcat:9.0.83-jdk11
# 로컬 네트워크가 HTTP 저장소 응답을 가로채서(NOSPLIT 오류) Ubuntu 공식 저장소를 HTTPS로 사용
RUN sed -i 's#http://#https://#g' /etc/apt/sources.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends openssh-server rsync \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -u 1001 -s /bin/bash tomcat \
 && mkdir -p /var/jenkins_home /run/sshd /seed \
 && chown tomcat:tomcat /var/jenkins_home \
 && chown -R tomcat:tomcat /usr/local/tomcat \
 && sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/' /etc/ssh/sshd_config
COPY work/jenkins-2.346.3.war /usr/local/tomcat/webapps/jenkins.war
COPY src/setenv.sh /usr/local/tomcat/bin/setenv.sh
COPY src/entrypoint.sh /entrypoint.sh
COPY work/id_ed25519.pub /home/tomcat/.ssh/authorized_keys
COPY work/src-plugins/ /seed/plugins/
COPY src/seed.groovy /seed/seed.groovy
RUN chown -R tomcat:tomcat /home/tomcat/.ssh /usr/local/tomcat/webapps /usr/local/tomcat/bin/setenv.sh \
 && chmod 700 /home/tomcat/.ssh && chmod 600 /home/tomcat/.ssh/authorized_keys && chmod +x /entrypoint.sh
EXPOSE 8080 22
ENTRYPOINT ["/entrypoint.sh"]
