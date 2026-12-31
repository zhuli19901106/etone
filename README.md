# 易通 etone

易通（etone）是一个面向团队的自托管即时通讯与协作平台，将即时通讯、音视频会议、AI 会议纪要、云文档、日历与待办集中在同一工作空间，帮助团队在私有化环境中完成从沟通到协作落地的闭环。

- **服务端**：Go（HTTP + WebSocket + PostgreSQL）
- **前端**：React + TypeScript + Vite
- **数据库**：PostgreSQL
- **部署**：Docker / Docker Compose / 离线安装包

## 功能概览

### 即时通讯

- 单聊与群聊，支持创建群聊、拉人入群、单聊转群聊、群名管理、置顶与消息免打扰
- 文本消息与富文本格式（粗体、斜体、下划线、删除线、行内代码、代码块、引用、列表、链接）
- `@` 提及成员、点击打开成员资料卡、被提及提醒
- 图片、视频、音频与文件上传预览；截图编辑与屏幕录制
- 消息表情回复，多人回复聚合展示并实时同步
- 已读回执（仅发送者可见）、历史消息分页、会话内搜索
- 全局综合搜索：人员、群聊、组织层级、文档
- 个人状态：表情、文本与到期时间，按需订阅并实时同步
- 页面路由与本地状态持久化：刷新或深链打开后恢复当前页面与会话，保留未发送草稿

### 音视频会议

- 单聊发起语音通话 / 视频通话，呼叫后等待对方接听
- 群聊发起会议、邀请成员、来电与去电提示、拒接 / 超时 / 取消留痕
- 基于 WebRTC 的音视频通话，支持麦克风 / 摄像头开关与设备切换
- 会议中实时语音转写：
  - 本地 SenseVoice 离线识别
  - 兼容云端语音识别 API
  - 客户端端点检测与服务端静音 / 噪声校验
- 浏览器安全上下文要求：麦克风 / 摄像头需在 HTTPS 或 `localhost` 下使用

### AI 会议纪要与会议文档

- 会议进行中阶段整理纪要，会议结束后生成最终纪要
- 支持 OpenAI 兼容的大模型接口，纯对话调用，不引入 Agent
- 题词附带会议主题与参会人员名单，支持同音人名纠正、指派方向与责任人保留
- 自动生成会议纪要文档，包含纪要正文以及带发言人和时间的会议记录
- 会议文档自动沉淀至知识空间，并按会议类型分发会议文档卡片
- 文档中参会人姓名渲染为可点击的 `@姓名` 提及，可直接打开资料卡

### 会议待办与日历、待办贯通

- 最终纪要自动结构化提取候选待办，不直接写入正式待办
- 会议纪要文档内提供待确认面板（仅会议发起人 / 文档所有者可操作）：
  - 编辑标题、简述、地点、负责人、日期时间与是否加入日历
  - 勾选、全选、删除候选、一键确认并同步
  - 按参会名单校验负责人，按会议日期解析相对时间
- 确认后在同一事务内创建正式待办与可选日历日程，并实时通知负责人
- 候选待办与文档正文解耦，文档编辑不影响已持久化候选与已确认数据

### 云文档与知识库

- 知识空间、树形目录（文件夹 / 文档 / 表格）
- Markdown 所见即所得编辑，支持粘贴富文本保留格式
- 文档搜索、与我共享、最近更新
- 权限模型：个人权限 + 部门权限组，按空间 / 目录 / 文档层级继承
- 导出 Markdown、Word（.docx）、PDF（表格支持 CSV / PDF）

### 日历与待办

- 日历：日 / 周 / 月视图、迷你月历、所选日期日程列表
- 日程字段：标题、开始 / 结束时间、全天、地点、简述、参与人、颜色、提醒
- 权限：创建者可编辑删除，参与人只读可见，未受邀不可见
- 提醒：开始时或提前指定时间提醒，实时推送提醒卡片
- 待办：我的待办 / 我创建的 / 已完成，支持负责人、截止时间、优先级、完成与恢复

### 组织与平台管理

- 多组织：个人组织与团队组织，组织创建与切换、邀请码 / 邀请链接加入
- 成员角色：所有者 / 管理员 / 成员
- 多级部门树、部门负责人与成员管理
- 成员资料：职位、工号、人员类型、企业邮箱、手机、直属上级、个性签名
- 平台管理后台：组织管理、用户管理、AI 配置、语音识别运行时与模型管理

## 系统架构

```text
浏览器（React + Vite）
        │  HTTP / WebSocket（可经 Nginx HTTPS）
        ▼
Nginx（可选，HTTPS 反向代理）
        │
        ▼
Go 服务端 ────────────── 本地文件存储
        │
        ├─ PostgreSQL（业务数据与权限）
        ├─ 本地 SenseVoice / 云端 ASR
        └─ 大模型接口（会议纪要、待办提取）
```

- 前端构建产物由 Go 服务端托管。
- 数据库迁移内嵌于服务端，启动时自动执行。
- WebSocket 负责消息、会议、文档、日历、待办与状态等实时事件。
- 权限校验与组织数据隔离在服务端完成。

## 快速开始

环境要求：Docker 与 Docker Compose。

1. 准备 SenseVoice 模型文件，放置到：

```text
server/data/models/sensevoice/model.int8.onnx
server/data/models/sensevoice/tokens.txt
```

2. 如需自定义端口、密钥等部署参数，可先参考 `deploy/offline/env.example` 创建 `.env`。
3. 启动服务：

```bash
docker compose up -d --build
```

4. 浏览器访问应用，进入管理后台配置大模型与语音识别参数。

### 本地开发

环境要求：Go 1.24+、Node 18+、Docker。

```bash
# 启动数据库
docker compose up -d postgres

# 构建前端
cd web
npm install
npm run build

# 启动服务端
cd ../server
go run ./cmd/etone
```

前端热更新开发：

```bash
cd web
npm run dev
```

## HTTPS 部署

浏览器仅允许 HTTPS 或 `localhost` 使用麦克风与摄像头，正式部署请启用 HTTPS。

项目内置 Nginx 反向代理配置与 Compose `https` profile：

- 配置：`deploy/nginx/etone.conf`
- 证书目录：`deploy/nginx/certs/`
- 证书说明：`deploy/nginx/certs/README.md`

启用步骤：

1. 将证书放入证书目录：
   - `fullchain.pem`
   - `privkey.pem`
2. 启动带 HTTPS 的服务：

```bash
docker compose --profile https up -d
```

3. 通过 `https://<域名或服务器地址>/` 访问。

Nginx 配置已支持 WebSocket、长连接与文件上传；公网通话建议配置可用的 STUN / TURN。

## 离线安装包

项目提供本地离线安装包构建脚本，不依赖 CI 服务：

```bash
# Linux / macOS / WSL / Git Bash
bash deploy/build-offline.sh --version 2026.12.31
```

```powershell
# Windows PowerShell
powershell -ExecutionPolicy Bypass -File .\deploy\build-offline.ps1 -Version 2026.12.31
```

离线包包含：

- 应用镜像（前端、服务端、Linux SenseVoice 运行时与 worker、ffmpeg、Chromium 与中文字体）
- PostgreSQL 镜像与 Nginx 镜像
- SenseVoice 模型权重
- Docker Compose 配置、Nginx HTTPS 配置、基础配置模板
- 安装脚本与部署说明

目标机器上解压后执行 `install.sh` 或 `install.ps1` 即可离线加载镜像并启动服务，详细步骤见包内 `部署说明.md`。

## 配置与运维

- 基础部署配置保持精简，见 `deploy/offline/env.example`。
- 大模型、语音识别服务与 API Key 在管理后台「AI 配置」中维护，不写入版本库。
- 部署参数、环境变量与备份升级说明见 [docs/deployment.md](docs/deployment.md)。

## 目录结构

```text
etone/
├─ docker-compose.yml          # 开发/本地 Compose
├─ deploy/                     # Docker、离线包与 Nginx 配置
│  ├─ Dockerfile
│  ├─ build-offline.ps1
│  ├─ build-offline.sh
│  ├─ nginx/
│  └─ offline/
├─ docs/                       # 设计、功能与部署文档
├─ server/                     # Go 服务端
│  ├─ cmd/etone/
│  └─ internal/
└─ web/                        # React + Vite 前端
   └─ src/
```

## 文档

- [设计文档索引](docs/README.md)
- [架构与数据模型](docs/architecture.md)
- [功能设计与实现](docs/features.md)
- [部署、HTTPS 与离线安装](docs/deployment.md)

## 部署建议

- 正式部署前修改所有默认凭据与签名密钥，并按需关闭不必要的外部端口暴露。
- 生产环境启用 HTTPS，并定期备份数据库与应用数据卷。
- 公网或复杂网络环境配置可用的 STUN / TURN。
- 当前会议采用 P2P Mesh 架构，适用于小规模团队会议；更大规模场景可扩展接入 SFU。
