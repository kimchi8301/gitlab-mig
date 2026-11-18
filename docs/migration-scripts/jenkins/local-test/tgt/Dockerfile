# 로컬 검증용 "AWS 대상 서버": Rocky Linux 9.5 + systemd(PID 1)
# EC2 기본 이미지에 가깝게 최소 패키지만 둠. Java·Jenkins·rsync 등은 server/01-install.sh가 설치함
FROM rockylinux/rockylinux:9.5
RUN dnf -y install systemd procps-ng iproute nftables findutils hostname \
 && dnf clean all \
 && systemctl mask systemd-logind.service getty.target console-getty.service
STOPSIGNAL SIGRTMIN+3
CMD ["/usr/sbin/init"]
