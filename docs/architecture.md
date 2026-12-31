# 架构与数据模型

## 1. 总体架构

- **前端**：React 18 + TypeScript + Vite（`web/`），构建产物为静态 SPA，由 Go 服务端在 `ETONE_WEB_DIR` 下托管。
- **后端**：Go 1.26 + `net/http`（`server/`），提供 REST API、WebSocket 实时通道、文件存储、任务调度（状态到期清扫、日历提醒、会议纪要生成/待办提取）。
- **数据库**：PostgreSQL 16；迁移脚本内嵌在 `server/internal/db/migrations/*.sql`，启动时自动执行并记录 `schema_migrations`。
- **文件存储**：本地数据目录 `ETONE_DATA_DIR` 下的 `uploads/`，按组织分目录存储。
- **AI 能力**：
  - ASR：本地 SenseVoice Small（sherpa-onnx v2.0.4，Windows C# 常驻 worker / Linux C 常驻 worker；不可用时回退 CLI）或千问 3 ASR API。
  - LLM：OpenAI 兼容 `/chat/completions`，单次纯 chat 调用；用于会议阶段/最终纪要生成、待办结构化提取，不使用 Agent、不调用工具。

## 2. 后端模块（`server/internal`）

| 目录 | 职责 |
|---|---|
| `config` | 启动配置（监听地址、数据库连接、JWT 密钥、数据/Web 目录等） |
| `db` | `pgxpool` 连接、内嵌迁移执行 |
| `auth` | bcrypt 密码、JWT 签发与校验、头像颜色 |
| `storage` | 上传文件本地存储 |
| `realtime` | WebSocket Hub；按组织/用户广播；个人状态订阅与快照 |
| `api` | 所有 HTTP Handler 与业务逻辑 |

`api` 主要文件：

- `server.go`：路由注册、中间件（auth/org）、启动定时任务
- `auth_org.go` / `admin.go` / `admin_directory.go`：注册登录、组织、部门、管理后台
- `chat.go` / `chat_features.go` / `chat_reactions.go` / `global_search.go`：会话、消息、文件、表情回复、全局搜索
- `profiles.go` / `status.go`：成员资料、个人状态（详情表 + 到期队列 + 订阅广播）
- `meetings.go` / `meeting_invites.go`：会议、邀请/接听/拒绝/超时、来电去电留痕
- `meeting_ai.go`：音频上传、ASR 转写、阶段/最终纪要调度
- `meeting_docs.go`：会议纪要文档生成、`@姓名` 标注、按场景分发文档卡片
- `meeting_todos.go`：最终纪要待办结构化提取、候选草稿维护/确认、转正式待办/日程
- `calendar.go`：日历日程 CRUD、参与人权限、提醒扫描、待办 CRUD、WebSocket 通知
- `docs.go` / `docs_ops.go` / `doc_export.go`：知识空间、目录树、文档编辑、权限继承、导出
- `files.go` / `ws.go`：上传下载、WebSocket 接入
- `vad.go` / `ai/`：VAD 辅助与 AI 客户端

## 3. 核心数据表

### 账号与组织

- `users`、`orgs`、`org_members`、`departments`、`department_members`
- `user_statuses`（状态详情：user_id/emoji/text）与 `user_status_expirations`（仅 user_id/expires_at 到期小队列）
- `org_invites`（邀请码）
- `app_settings`（AI 配置等全局设置 JSON）

### 聊天与文件

- `conversations`、`conversation_members`、`messages`、`files`、`message_reactions`
- 消息 `content` JSONB 存储文本、文件、会议、meeting_doc 卡片、meeting_summary 等结构化内容

### 会议与 AI

- `meetings`、`meeting_participants`、`meeting_invites`
- `meeting_segments`：每位发言人的转写片段（含时间）
- `meeting_minutes`：阶段/最终纪要、模型、已摘要片段数、`finalized_segment_count`、待办提取状态字段
- `meeting_todo_drafts`：从最终纪要提取的候选待办（仅 `pending`/`confirmed` 状态，含负责人/时间/地点/来源引用/关联 todo_id、event_id）

### 云文档

- `doc_spaces`、`doc_space_members`、`doc_nodes`（folder/doc/sheet，含 `meeting_id` 关联会议文档）
- `doc_node_permissions`、`doc_org_permissions`（个人权限 + 部门树节点权限组，继承取并集）

### 日历与待办

- `calendar_events`：标题/简述/地点/开始结束/全天/提醒偏移/颜色/创建者/来源字段
- `calendar_event_participants`：被邀请参与人（只读）
- `todos`：标题/简述/负责人/截止时间/全天/优先级/状态/来源字段（`source_type='meeting'` 关联会议）

## 4. 权限模型

- 所有业务请求在认证后通过 `X-Org-Id` 指定当前组织，服务端校验成员身份；不能跨组织访问。
- 会议纪要：发起人为文档所有者（可编辑/管理），参会者默认只读，未受邀不可访问。
- 会议待办候选：仅会议发起人（会议文档所有者）可查看/编辑/确认/删除；普通只读参会者看不到管理面板。
- 日历：创建者可编辑/删除；参与人只读可见；未受邀不可见。
- 待办：创建者可编辑/删除；负责人可完成/恢复，不能编辑字段；列表仅返回与当前用户相关的待办。
- 文档：空间/目录/文档层级继承 + 个人/部门权限取并集。

## 5. 实时通道（WebSocket）

- 连接：`/ws?token=...&org=...`；Hub 按组织和用户定向广播。
- 主要事件：`message.new/updated`、`read.updated`、`message.reactions`、`conversation.new/updated`、`presence`、`meeting.*`、`calendar.changed`、`calendar.reminder`、`todo.changed`、`todo.assigned`、`meeting.todo_drafts`、`docs.changed`、`user.status`、`org.member.changed`、`org.removed`。
- 个人状态按需订阅：客户端 `status.subscribe` 只订阅当前 1:1 对象、资料卡用户及自身；订阅时补发快照。

## 6. 会议 AI 处理链路

1. 客户端按音量 VAD 端点检测录音（预录约 1000ms、停顿约 0.8s 上传、单段最长 12s），上传前峰值归一化至约 0.9、最大 40 倍增益。
2. 服务端 ASR：SenseVoice 常驻 worker（失败回退 CLI）或千问 ASR API；成功后写入 `meeting_segments` 并广播 `meeting.transcript`。
3. 会议进行中每 20 秒（`ETONE_MEETING_SUMMARY_INTERVAL_SECONDS`）增量更新阶段纪要：已有摘要 + 新增发言，纯 chat。
4. 会议结束/最后音频转写完成后执行一次完整重建：完整转写（最多约 5 万字符，保留开头结尾）+ 已有摘要 → 最终纪要（约 650 字内，事项多时以完整覆盖优先）。
5. 最终纪要保存成功 → 生成/更新会议文档并分发卡片 → 自动一次待办结构化提取（纯 chat JSON 输出，`source_quote` 必须存在于纪要，负责人按参会名单校验，日期由服务端按会议日期确定性解析）→ 写入 `meeting_todo_drafts`（状态 `pending`）。
6. 用户在会议文档内确认/编辑/删除候选后，事务创建正式 `todos` 与可选 `calendar_events`，并标记草稿 `confirmed`。

## 7. 稳定性与安全约束

- 会议待办提取只读取服务端持久化的最终纪要，不解析可编辑文档正文；文档无特殊语法/front matter，正文被编辑/清空/改坏不影响候选与已确认数据。
- 每场会议只自动提取一次；删除候选即删除该会议对应记录，不跨会议去重/复活；旧会议或失败时可在文档内手动触发识别。
- 敏感场景默认最小上下文：提取只带当前会议最终纪要与参会名单；不跨会议/聊天联想；不编造未写明信息。
- 确认时在单个数据库事务内完成待办与日程创建、草稿状态更新；权限在服务端校验。
