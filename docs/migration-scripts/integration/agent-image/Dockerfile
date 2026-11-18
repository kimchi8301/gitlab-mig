# 통합 시험용 빌드 에이전트 (가이드 4.3·8.1): Rocky 9.5 + Java 21(에이전트 실행) + JDK 8(빌드, javac 포함) + Maven + Git
# 컨테이너라 systemd 대신 sshd를 PID 1로 띄움. 접속 키는 run-integration.sh가 authorized_keys로 넣음
FROM rockylinux/rockylinux:9.5
RUN dnf -y install openssh-server openssh-clients java-21-openjdk-headless java-1.8.0-openjdk-devel maven git which procps-ng \
 && dnf clean all \
 && groupadd -g 1500 jenkins && useradd -m -u 1500 -g 1500 -s /bin/bash jenkins \
 && mkdir -p /home/jenkins/.ssh /home/jenkins/agent && chmod 700 /home/jenkins/.ssh && chown -R jenkins:jenkins /home/jenkins \
 && ssh-keygen -A \
 && sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/' /etc/ssh/sshd_config
EXPOSE 22
CMD ["/usr/sbin/sshd", "-D", "-e"]
