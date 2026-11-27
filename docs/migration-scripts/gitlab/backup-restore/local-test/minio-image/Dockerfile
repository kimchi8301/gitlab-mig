# S3 대용 MinIO. minio/minio(Docker Hub)·quay.io·dl.min.io 배포가 중단돼(프로젝트 보관) 공식 GitHub 소스 태그를 공식 golang 이미지로 빌드함
FROM golang:1.24 AS build
ARG MINIO_TAG=RELEASE.2025-10-15T17-29-55Z
# 모듈은 Go 공식 프록시(proxy.golang.org)에서 받고 sum.golang.org로 체크섬 확인(GOPROXY=direct는 사라진 모듈 도메인 때문에 실패)
ENV CGO_ENABLED=0
RUN git clone --depth 1 --branch ${MINIO_TAG} https://github.com/minio/minio.git /src \
 && cd /src && go build -trimpath -o /out/minio .
FROM rockylinux/rockylinux:9.5
COPY --from=build /out/minio /usr/local/bin/minio
EXPOSE 9000
CMD ["/usr/local/bin/minio", "server", "/data", "--address", ":9000"]
