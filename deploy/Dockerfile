ARG BASE_REGISTRY=docker.m.daocloud.io/library

# ---------- Frontend ----------
FROM ${BASE_REGISTRY}/node:22-bookworm-slim AS web
ARG NPM_REGISTRY=https://registry.npmmirror.com
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm config set registry "${NPM_REGISTRY}" && npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# ---------- Go server + Linux SenseVoice worker ----------
FROM ${BASE_REGISTRY}/golang:1.26-bookworm AS builder
ARG GOPROXY=https://goproxy.cn,direct
ENV GOPROXY=${GOPROXY} CGO_ENABLED=0 GOOS=linux GOARCH=amd64
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
COPY .docker-runtime/ /src/runtime/
COPY server/internal/ai/sensevoice_worker_linux.c /src/worker.c
RUN go build -trimpath -ldflags="-s -w" -o /out/etone ./cmd/etone \
 && gcc -O2 -Wall -Wextra -o /out/sensevoice-worker /src/worker.c \
      -I/src/runtime/include -L/src/runtime \
      -lsherpa-onnx-c-api -lonnxruntime -lm \
      -Wl,-rpath,'$ORIGIN'

# ---------- Runtime ----------
FROM ${BASE_REGISTRY}/debian:bookworm-slim AS runtime
ARG APT_MIRROR=mirrors.cloud.tencent.com
ENV DEBIAN_FRONTEND=noninteractive
# debian:bookworm-slim has no CA bundle; Tencent mirror redirects HTTP -> HTTPS,
# so copy the trusted roots from the builder image before apt-get update.
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl tzdata ffmpeg libgomp1 libstdc++6 \
      chromium fonts-noto-cjk fonts-liberation \
 && rm -rf /var/lib/apt/lists/*

RUN useradd --system --uid 10001 --create-home --home-dir /home/etone etone \
 && mkdir -p /app /data /opt/etone/sensevoice/runtime \
 && chown -R etone:etone /app /data /home/etone

COPY --from=builder /out/etone /app/etone
COPY --from=web /src/web/dist /app/web
COPY --from=builder /out/sensevoice-worker /opt/etone/sensevoice/runtime/sensevoice-worker
COPY .docker-runtime/sherpa-onnx-offline /opt/etone/sensevoice/runtime/sherpa-onnx-offline
COPY .docker-runtime/libonnxruntime.so .docker-runtime/libsherpa-onnx-c-api.so .docker-runtime/libsherpa-onnx-cxx-api.so /opt/etone/sensevoice/runtime/
RUN chmod 0755 /opt/etone/sensevoice/runtime/sherpa-onnx-offline /opt/etone/sensevoice/runtime/sensevoice-worker \
 && chmod 0644 /opt/etone/sensevoice/runtime/*.so

ENV ETONE_ADDR=:28080 \
    ETONE_DATA_DIR=/data \
    ETONE_WEB_DIR=/app/web \
    ETONE_SENSEVOICE_DIR=/opt/etone/sensevoice \
    ETONE_SENSEVOICE_WORKER=/opt/etone/sensevoice/runtime/sensevoice-worker \
    ETONE_SENSEVOICE_THREADS=4 \
    ETONE_ASR_PROVIDER=sensevoice \
    ETONE_CHROME_PATH=/usr/bin/chromium \
    LD_LIBRARY_PATH=/opt/etone/sensevoice/runtime \
    TZ=Asia/Shanghai \
    HOME=/home/etone

USER etone
EXPOSE 28080
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD curl -fsS http://127.0.0.1:28080/api/health || exit 1

ENTRYPOINT ["/app/etone"]
