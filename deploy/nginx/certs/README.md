# HTTPS 证书目录

将证书放到离线包根目录的 `certs/` 下（文件名必须是）：

- `certs/fullchain.pem`：服务器证书（含中间证书链）
- `certs/privkey.pem`：证书私钥

准备好证书后启动 Nginx（在离线包目录执行）：

```bash
# 加载离线镜像（如果还没加载过）
docker load -i images/nginx-1.27-alpine.tar

# 启动/更新带 HTTPS 的整套服务
docker compose --profile https up -d
```

默认端口：HTTP `80` → 自动 301 跳转 HTTPS；HTTPS `443`。如果端口已被占用，可在 `.env` 中临时设置
`HTTP_PORT` / `HTTPS_PORT`（默认 80 / 443），或修改 `docker-compose.yml` 中的端口映射。

## 方式一：域名 + 正式证书（推荐）

把域名解析到服务器 IP，用 Let's Encrypt / 云厂商免费证书签发，证书文件放到 `certs/`。重启/续期证书后执行：

```bash
docker compose --profile https restart nginx
```

## 方式二：纯 IP 或内网测试（自签名证书）

```bash
mkdir -p certs
openssl req -x509 -nodes -newkey rsa:2048 -days 365 \
  -keyout certs/privkey.pem \
  -out certs/fullchain.pem \
  -subj "/CN=115.190.152.1" \
  -addext "subjectAltName=IP:115.190.152.1"
```

把 `115.190.152.1` 换成你的服务器 IP 或域名。浏览器第一次访问会提示证书不受信任，需要先在浏览器里继续访问/信任该证书；之后页面就是安全上下文，麦克风和摄像头可以使用。

注意：自签名证书仅适合测试；正式多人使用建议域名 + 受信任证书。
