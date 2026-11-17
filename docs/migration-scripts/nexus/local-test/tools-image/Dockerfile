# 로컬 검증용 도구 컨테이너(소스 시험 데이터 적재): curl, jq, skopeo
FROM rockylinux/rockylinux:9.5
RUN dnf -y install jq skopeo tar gzip findutils && dnf clean all
CMD ["sleep", "infinity"]
