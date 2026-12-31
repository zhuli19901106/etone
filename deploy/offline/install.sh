#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f .env ]; then
  cp .env.example .env
  echo "已从 .env.example 创建 .env，可按需修改后重新启动。"
fi

echo "正在加载离线 Docker 镜像..."
for image in images/*.tar; do
  echo "  docker load -i $image"
  docker load -i "$image"
done

if [ "${1:-}" = "--no-start" ]; then
  echo "镜像已加载（未启动服务）。"
  exit 0
fi

echo "正在启动服务..."
if [ -s certs/fullchain.pem ] && [ -s certs/privkey.pem ]; then
  docker compose --profile https up -d
else
  docker compose up -d
  echo "未检测到 certs/fullchain.pem + certs/privkey.pem，当前仅启动 HTTP 服务。"
fi
docker compose ps
echo
echo "启动完成。默认访问地址：http://localhost:28080"
echo "初始管理员账号：superadmin，密码见 .env 中的 ETONE_SUPERADMIN_PASSWORD。"
