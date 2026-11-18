# 통합 시험용 서비스 서버: Rocky 9.5 + Java 8 JRE. 배포 job이 deploy 계정으로 ssh 접속해 Nexus에서 jar를 받아 실행
FROM rockylinux/rockylinux:9.5
RUN dnf -y install openssh-server java-1.8.0-openjdk-headless procps-ng \
 && dnf clean all \
 && useradd -m -u 1600 -s /bin/bash deploy \
 && mkdir -p /home/deploy/.ssh /opt/sample-app && chmod 700 /home/deploy/.ssh \
 && chown -R deploy:deploy /home/deploy /opt/sample-app \
 && ssh-keygen -A \
 && sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/' /etc/ssh/sshd_config
EXPOSE 22 8080
CMD ["/usr/sbin/sshd", "-D", "-e"]
