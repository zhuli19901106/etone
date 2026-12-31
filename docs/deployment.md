# 部署与离线安装

## 1. 本地开发

环境：Go 1.24+（当前 go.mod 为 1.26）、Node 18+、Docker。

```powershell
# 仅启动 PostgreSQL（宿主机 25432），供本机 Windows 进程连接
docker compose up -d postgres

# 后端（示例）
cd server
$env:ETONE_WEB_DIR = "..\web\dist"
go run .\cmd\etone

# 前端构建
cd web
npm install
npm run build
```

## 2. Docker 全栈镜像

镜像由 `deploy/Dockerfile` 多阶段构建：

1. **web 阶段**（`node:22-bookworm-slim`）：安装前端依赖并 `npm run build`。
2. **builder 阶段**（`golang:1.26-bookworm`）：
   - `CGO_ENABLED=0` 编译 Linux amd64 Go 服务端；
   - 使用 `gcc` 编译 `server/internal/ai/sensevoice_worker_linux.c`，链接 sherpa-onnx C API（rpath `$ORIGIN`）。
3. **runtime 阶段**（`debian:bookworm-slim`）：
   - 安装 `ca-certificates`、`curl`、`tzdata`、`ffmpeg`、`libgomp1`、`libstdc++6`、`chromium`、`fonts-noto-cjk`、`fonts-liberation`；
   - 复制服务端、前端 dist、Linux 运行时（`sherpa-onnx-offline`、`.so`）和 `sensevoice-worker`；
   - 创建非 root 用户 `etone`；数据目录 `/data`；模型/运行时目录 `/opt/etone/sensevoice`。

Docker 默认构建参数（均可在 `deploy/build-offline.ps1` 或 `docker build --build-arg` 覆盖）：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `BASE_REGISTRY` | `docker.m.daocloud.io/library` | 基础镜像仓库（当前网络默认镜像源） |
| `NPM_REGISTRY` | `https://registry.npmmirror.com` | 前端依赖源 |
| `GOPROXY` | `https://goproxy.cn,direct` | Go 模块代理 |
| `APT_MIRROR` | `mirrors.cloud.tencent.com` | Debian apt 镜像（实测腾讯云最快；阿里云当前限速严重） |
| `PypiHost`（脚本参数） | `https://pypi.tuna.tsinghua.edu.cn` | sherpa-onnx Linux 运行时 wheel 来源 |

### 本地全量 Compose

```powershell
docker compose up -d --build
```

- `postgres`：`postgres:16`，宿主机 25432，数据卷 `etone-pgdata`。
- `app`：构建镜像 `etone-app:dev`，端口 28080；连接容器内 `postgres:5432`；数据卷 `etone-data`；将本机 `server/data/models/sensevoice/model.int8.onnx` 与 `tokens.txt` 以单文件只读方式挂载到 `/opt/etone/sensevoice/`（不覆盖镜像内 runtime 目录）。

## 3. SenseVoice 在 Docker 中的运行方式

- **模型权重**：`model.int8.onnx`（约 239MB）+ `tokens.txt`，从宿主机/离线包挂载到 `/opt/etone/sensevoice/`，镜像不重复打包模型。
- **Linux 运行时**：来自 `sherpa_onnx_bin-2.0.4` / `sherpa_onnx_core-2.0.4` 的 Linux x86_64 wheel，包含：
  - `sherpa-onnx-offline`（CLI 兜底）
  - `libonnxruntime.so`、`libsherpa-onnx-c-api.so`（C worker 链接）
  - 头文件用于在镜像构建阶段编译 C worker
- **持久化 worker**：`/opt/etone/sensevoice/runtime/sensevoice-worker`，模型只加载一次，后续每段 WAV 直接 stdin 路径/ stdout JSON；`LD_LIBRARY_PATH` 指向 runtime 目录。
- **环境变量**：
  - `ETONE_SENSEVOICE_DIR=/opt/etone/sensevoice`
  - `ETONE_SENSEVOICE_WORKER=/opt/etone/sensevoice/runtime/sensevoice-worker`
  - `ETONE_SENSEVOICE_THREADS=4`
- **Windows 本地开发**继续使用 `sensevoice-worker.exe`（C#）与 `sherpa-onnx-offline.exe`、`.dll`；Go 代码按操作系统自动探测不同文件名。若平台不在 Windows/Linux 上，自动回退 CLI。
- 浏览器端音频采集为 16kHz PCM WAV；非 WAV 上传使用镜像内 `ffmpeg` 转码。服务端支持通过 `ETONE_FFMPEG_PATH` 指定 ffmpeg。
- PDF 导出使用 `/usr/bin/chromium --headless=new --no-sandbox ...`（非 root 容器必需 `--no-sandbox`，代码已加入该参数），字体使用 Noto CJK。

## 4. 离线安装包流水线

脚本：`deploy/build-offline.ps1`（本地执行，不依赖 GitLab/GitHub CI）。

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\build-offline.ps1 -Version 2026.12.31
```

脚本步骤：

1. 检查 Docker 与 `postgres:16` 本地镜像（缺失时从 `BASE_REGISTRY` 拉取并重新 tag）；
2. 检查 `server/data/models/sensevoice/{model.int8.onnx,tokens.txt}`（或 `-ModelDir` 指定）；
3. 首次运行从清华 PyPI 下载 sherpa-onnx Linux wheel 到 `.build-cache/linux-runtime/`，解压并暂存到 `.docker-runtime/`（已加入 `.gitignore`）；
4. `docker build` 构建 `etone-app:<版本>`；
5. 生成 `dist/etone-offline-<版本>/`：
   - `images/etone-app-<版本>.tar`
   - `images/postgres-16.tar`
   - `models/sensevoice/{model.int8.onnx,tokens.txt}`
   - `docker-compose.yml`（替换镜像 tag）
   - `.env.example`
   - `install.ps1` / `install.sh` / `部署说明.md`
   - `manifest.json` / `checksums.sha256`
6. 默认用系统 `tar.exe` 打包为 `dist/etone-offline-<版本>.tar.gz`（`-SkipArchive` 可关闭；`-SkipBuild` 可复用已有同 tag 镜像）。

### 目标机离线安装

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File .\install.ps1
# Linux / macOS / WSL / Git Bash
bash install.sh
```

### 离线包构建脚本（PowerShell / SH 等价）

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File .\deploy\build-offline.ps1 -Version 2026.12.31
```

```bash
# Linux / macOS / WSL / Git Bash
bash deploy/build-offline.sh --version 2026.12.31
```

`build-offline.sh` 支持与 PS1 等价的参数：
`--version`、`--base-registry`、`--npm-registry`、`--goproxy`、`--apt-mirror`、`--pypi-host`、`--model-dir`、`--skip-build`、`--skip-archive`、`--help`；
也支持同名环境变量 `ETONE_VERSION`、`BASE_REGISTRY`、`NPM_REGISTRY`、`GOPROXY`、`APT_MIRROR`、`PYPI_HOST`、`MODEL_DIR`。

安装脚本会创建 `.env`（若不存在）、`docker load` 两个镜像 tar、执行 `docker compose up -d`。默认访问 `http://localhost:28080`；`superadmin` 初始密码由 `.env` 中 `ETONE_SUPERADMIN_PASSWORD` 控制。

Compose 挂载说明：离线包中模型文件通过
`./models/sensevoice/model.int8.onnx:/opt/etone/sensevoice/model.int8.onnx:ro`
与 `tokens.txt` 同样单文件挂载，保证镜像内 `/opt/etone/sensevoice/runtime/` 不会被覆盖。

## 6. 基础部署配置（`.env`）

Less is more：`.env` 只保留真正影响部署的最小集合。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `ETONE_PORT` | `28080` | 应用对外端口（映射到容器内 28080） |
| `POSTGRES_PORT` | `25432` | PostgreSQL 对外端口（映射到容器内 5432；不需要外部访问数据库时可从 compose 删除该 ports） |
| `POSTGRES_PASSWORD` | `etone` | PostgreSQL 密码（首次初始化数据卷前设置；之后修改需同步修改数据库或重建数据卷） |
| `ETONE_JWT_SECRET` | `change-me-in-env` | JWT 签名密钥，正式部署必须修改 |
| `ETONE_SUPERADMIN_PASSWORD` | `superadmin123` | `superadmin` 首次创建初始密码（账号已存在时不会覆盖） |

其余配置默认内置，不需要写进 `.env`：

- **AI / 语音识别**：默认启用本地 SenseVoice；大模型、千问 ASR、API Key 等在启动后登录 →「管理后台 → AI 配置」中设置（数据库保存后优先于环境变量）。
- **容器内部路径/环境**：镜像已内置 `ETONE_ASR_PROVIDER=sensevoice`、`ETONE_SENSEVOICE_DIR=/opt/etone/sensevoice`、`ETONE_SENSEVOICE_WORKER`、`ETONE_SENSEVOICE_THREADS=4`、`ETONE_CHROME_PATH=/usr/bin/chromium`、`ETONE_FFMPEG_PATH=ffmpeg`、`TZ=Asia/Shanghai`。
- **定时任务**：会议阶段纪要 20 秒、邀请超时 30 秒、日历提醒扫描 30 秒、状态清扫 300 秒均为内置默认值。
- **其他高级服务端环境变量**（如 `ETONE_MAX_UPLOAD_MB`、`ETONE_ICE_SERVERS`、`ETONE_PLATFORM_ADMINS` 等）仍被程序支持，特殊部署时可由运维按需追加，不放进默认 `.env`。

## 5. HTTPS（Nginx 反向代理）

浏览器只允许安全上下文（`https://` 或 `http://localhost`）使用麦克风/摄像头；直接用 `http://公网IP` 访问时音视频只能旁听。离线包与开发 Compose 均提供可选 `nginx` 服务（Compose profile `https`）：

- 配置文件：`deploy/nginx/etone.conf`（离线包内 `nginx/etone.conf`，上游 `etone:28080`）；根开发 Compose 使用 `deploy/nginx/etone.dev.conf`（上游 `app:28080`）
- 证书：`deploy/nginx/certs/fullchain.pem` 与 `privkey.pem`（离线包内 `certs/`）；说明见 `deploy/nginx/certs/README.md`
- Nginx 镜像：`nginx:1.27-alpine`（离线包已包含 `images/nginx-1.27-alpine.tar`）

离线包启用：

```bash
# 1. 准备证书（示例：自签名；正式请用域名证书）
mkdir -p certs
openssl req -x509 -nodes -newkey rsa:2048 -days 365 \
  -keyout certs/privkey.pem -out certs/fullchain.pem \
  -subj "/CN=115.190.152.1" \
  -addext "subjectAltName=IP:115.190.152.1"

# 2. 启动 Nginx（HTTP 80 -> HTTPS 443，WebSocket 与 600MB 上传已配置）
docker compose --profile https up -d

# 3. 证书续期后
docker compose --profile https restart nginx
```

根开发 Compose 同样可用 `docker compose --profile https up -d`，证书放 `deploy/nginx/certs/`。Nginx 配置已支持 WebSocket `Upgrade/Connection`、长连接超时、`client_max_body_size 600m`。HTTPS 解决麦克风/摄像头权限，跨公网/NAT 通话仍需配置 STUN/TURN。

## 7. 服务端内部配置（开发/高级用途，通常无需手工设置）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `ETONE_ADDR` | `:28080` | 监听地址 |
| `ETONE_DATABASE_URL` | `postgres://etone:etone@127.0.0.1:25432/etone?sslmode=disable` | PostgreSQL 连接串（Compose 内使用 `postgres:5432`） |
| `ETONE_DATA_DIR` | `./data` | 数据目录（上传文件在 `<dir>/uploads`；Docker 为 `/data`） |
| `ETONE_WEB_DIR` | 空 | 前端构建产物目录（Docker 为 `/app/web`） |
| `ETONE_JWT_SECRET` | `etone-dev-secret-change-me` | JWT 签名密钥，生产务必修改 |
| `ETONE_MAX_UPLOAD_MB` | `500` | 单文件上传上限（MB） |
| `ETONE_ICE_SERVERS` | `[{"urls":["stun:stun.l.google.com:19302"]}]` | WebRTC ICE JSON 数组 |
| `ETONE_PLATFORM_ADMINS` | 空 | 额外平台管理员用户名（逗号分隔，启动时生效） |
| `ETONE_SUPERADMIN_PASSWORD` | `superadmin123` | `superadmin` 首次创建初始密码 |
| `ETONE_LLM_ENABLED` / `_BASE_URL` / `_API_KEY` / `_MODEL` | 空 | 会议摘要/待办提取大模型初始配置；后台 AI 配置保存后以后台为准 |
| `ETONE_ASR_PROVIDER` | `disabled`（离线 Compose 为 `sensevoice`） | `sensevoice` / `qwen` / `disabled` |
| `ETONE_ASR_BASE_URL` / `_API_KEY` / `_MODEL` / `_LANGUAGE` | 空 / 空 / 空 / `zh` | 千问 3 ASR API 配置 |
| `ETONE_SENSEVOICE_DIR` | `<ETONE_DATA_DIR>/models/sensevoice`（Docker 为 `/opt/etone/sensevoice`） | SenseVoice 模型/运行时目录 |
| `ETONE_SENSEVOICE_WORKER` | 自动探测 `sensevoice-worker.exe`（Windows）/`sensevoice-worker`（Linux） | 持久化 worker 路径或目录 |
| `ETONE_SENSEVOICE_THREADS` | `4` | SenseVoice 推理线程数 |
| `ETONE_CHROME_PATH` | 自动探测（Docker 为 `/usr/bin/chromium`） | PDF 导出 Chromium/Chrome/Edge 路径 |
| `ETONE_FFMPEG_PATH` | `ffmpeg` | 非 WAV 音频转码 ffmpeg 路径 |
| `ETONE_MEETING_SUMMARY_INTERVAL_SECONDS` | `20` | 会议阶段纪要间隔（秒） |
| `ETONE_MEETING_INVITE_TIMEOUT_SECONDS` | `30` | 会议邀请响铃超时（秒） |
| `ETONE_STATUS_SWEEP_SECONDS` | `300` | 个人状态到期清扫间隔（秒） |
| `ETONE_CALENDAR_REMINDER_SECONDS` | `30` | 日历提醒扫描间隔（秒） |

## 8. 数据备份与升级

- 数据卷：`etone-pgdata`（PostgreSQL 数据）、`etone-data`（上传文件等）。
- 备份示例：`docker run --rm -v <project>_etone-pgdata:/data -v <host-dir>:/backup alpine tar czf /backup/pgdata.tar.gz -C /data .`（PostgreSQL 运行时建议用 `pg_dump` 逻辑备份）。
- 升级：加载新版本 `etone-app-<新版本>.tar`，修改离线 Compose 中 `image` tag 或替换包，执行 `docker compose up -d`；启动时自动执行新的内嵌迁移。
- 重置：`docker compose down -v` 会清空数据库卷与文件卷，请先备份。
