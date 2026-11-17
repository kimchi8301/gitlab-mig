# AWS EC2(Rocky 9.5) 대역 컨테이너: systemd를 PID 1로 실행
FROM rockylinux/rockylinux:9.5
RUN dnf -y install systemd procps-ng tar gzip findutils hostname which sudo \
 && dnf clean all \
 && systemctl mask systemd-logind.service getty.target console-getty.service systemd-udevd.service systemd-remount-fs.service \
 && rm -f /etc/systemd/system/multi-user.target.wants/*
STOPSIGNAL SIGRTMIN+3
CMD ["/usr/sbin/init"]
