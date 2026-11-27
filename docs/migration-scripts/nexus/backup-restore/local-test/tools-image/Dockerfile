# 로컬 검증용 "소스 서버 셸/점프 서버" 대역: curl, jq, skopeo + aws cli v2(공식 zip)
# awscli-exe-linux-x86_64.zip 은 run-all.sh 가 awscli.amazonaws.com 에서 받아 빌드 컨텍스트에 둠
FROM local/mig-nexus-tools:1
RUN dnf -y install unzip procps-ng && dnf clean all
COPY awscli-exe-linux-x86_64.zip /tmp/awscli.zip
RUN cd /tmp && unzip -q awscli.zip && ./aws/install && rm -rf /tmp/aws /tmp/awscli.zip && aws --version
CMD ["sleep", "infinity"]
