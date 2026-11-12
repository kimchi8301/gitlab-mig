# GitLab CE 17.1.2 on Rocky Linux 9.5 (source instance)
FROM rockylinux/rockylinux:9.5
RUN dnf install -y policycoreutils perl openssh-server openssl curl-minimal tzdata procps-ng hostname && dnf clean all
RUN curl -fsSL -o /tmp/gitlab-ce.rpm "https://packages.gitlab.com/gitlab/gitlab-ce/packages/el/9/gitlab-ce-17.1.2-ce.0.el9.x86_64.rpm/download.rpm" \
 && rpm -ivh --nodeps /tmp/gitlab-ce.rpm && rm -f /tmp/gitlab-ce.rpm
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
EXPOSE 80 22
CMD ["/entrypoint.sh"]
