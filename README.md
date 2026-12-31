# 易通 etone

一个自托管的团队即时通讯（IM）平台：多组织、组织架构、单聊/群聊、图片/视频/文件消息，以及基础语音/视频会议。

- 服务端：Go（标准库 HTTP + gorilla/websocket + pgx/PostgreSQL）
- 客户端：Web（React + Vite + TypeScript），浏览器直接访问，后续可套 Electron/Tauri
- 存储：PostgreSQL（业务数据）+ 本地磁盘（上传文件，位于 `server/data/uploads`）
- 部署：Docker 镜像 / Docker Compose / 本地离线安装包；详见 [docs/部署与离线安装](docs/deployment.md)，完整设计与功能文档见 [docs/](docs/README.md)

## 当前已实现（M1 骨架）

- 账号注册 / 登录（JWT），密码 bcrypt 存储；支持在设置中修改登录密码
- 内置**超级管理员**账号：用户名 `superadmin`（登录也接受 `super admin` / `super_admin`），显示名 `super admin`，默认密码 `superadmin123`（`ETONE_SUPERADMIN_PASSWORD` 可覆盖初始密码）；自动带个人组织，界面显示「超级管理员」标识
- 注册时自动创建默认**个人组织**（如「张三的组织」）
- 多组织：创建组织、组织列表、组织切换（点击左侧顶部**用户头像**打开账号菜单，点击组织即切换；切换等效于登出再登录：断开 WebSocket、清空当前组织状态并整页重新初始化）
- 组织管理（全局）：**平台管理后台**（左侧「管理」入口）可查看全部组织与全部用户、新建组织、从用户下拉列表直接加入任意组织、调整成员角色、移出成员
- 组织管理（组织内）：添加成员（按用户名）、成员角色（所有者/管理员/成员，所有者可调整角色）、移除成员；**邀请码/邀请链接**（`/?invite=CODE`，打开链接登录或注册后自动加入并切换组织；也可在用户头像菜单「加入组织」手动输入邀请码）
- 部门层级：创建/删除多级部门、设置部门负责人、成员加入/移出部门
- 组织架构与成员资料：每个组织内可维护成员的职位、工号、人员类型（正式/试用/实习/外包/顾问）、企业邮箱、手机号、直属上级、个性签名；成员列表点击成员或聊天头像打开资料卡，组织管理员可编辑，本人可编辑手机号与个性签名
- 账号菜单（点击左上角用户头像）：在线状态、行内编辑个性签名、我的组织切换、创建/加入组织、我的个人名片、登录更多账号（新标签页独立登录）、设置、退出登录
- 设置窗口（账号菜单 → 设置）：左侧分类导航 + 右侧内容
  - **账号与安全**：我的账号信息、查看个人资料入口、修改登录密码
  - **通用**：主题模式（浅色 / 深色 / 跟随系统，带预览卡片）+ 5 种主题色（星辰 / 晴空 / 湖光 / 暮紫 / 暖阳），实时生效并保存在本地
  - **视频会议**：音视频设备调试（权限检测、选择麦克风/摄像头/扬声器、摄像头实时预览、麦克风输入电平条、测试提示音与音量调节）；测试用虚拟设备为显式开关且默认关闭
  - **关于**：版本与产品信息
- 会话：单聊、群聊（选择成员创建）、会话列表（置顶优先排序、免打扰/置顶标记）、未读红点、消息预览、**会话内搜索**
- **页面路由与刷新恢复**：使用 History API 把当前页面写入真实 URL（`/messages/<会话ID>`、`/contacts/<部门ID>`、`/docs/<文档ID>`、`/calendar`、`/admin`），支持直接打开/分享深链；F5 / Ctrl+F5 后自动恢复当前标签页、正在聊天的会话、通讯录选中的部门、云文档当前打开的文档和管理后台所在分区/组织/筛选/页码。未发送的聊天草稿按会话实时保存到本地（输入即存 + `beforeunload/pagehide` 同步落盘，发送成功后清除），全局搜索框、通讯录目录搜索、文档搜索、管理后台搜索与筛选输入也都会在刷新后恢复；云文档原有本地草稿自动保存继续生效。同时支持浏览器前进/后退切换页面。
- 左侧综合搜索：消息列表顶部搜索框支持搜索当前组织的**人员（通讯录成员）、群聊、组织层级（部门树）、文档**，结果按「人员 → 群聊 → 组织层级 → 文档」四个 section 分开展示并显示各类命中总数；每个 section 首次展示 5 条，通过「继续加载（剩余 N 条）」按钮逐批追加（无页码翻页按钮，由后端 `offset/limit` 分页）；点击人员直接进入右侧与该成员的聊天会话（自己则打开个人名片）、点击群聊进入会话、点击组织层级跳转通讯录并自动定位展开对应部门及成员、点击文档直达云文档；支持关键词防抖、竞态保护和空结果提示
- 拉人 / 单聊转群聊：会话右上角「拉人」可添加组织成员；单聊拉人时**原地自动转为群聊**并保留历史消息，可自定义群名，留空按成员姓名自动命名（兜底「群聊」）；拉人后自动发送系统提示消息
- 会话设置（右上角齿轮抽屉）：查看/搜索群成员、添加成员、修改群名称、置顶会话、消息免打扰、清空聊天记录（仅本人生效）、退出群聊、复制会话 ID
- 消息：文本消息实时收发（WebSocket），历史消息分页加载；支持轻量富文本格式（加粗、斜体、删除线、下划线、行内代码 / 代码块、引用、有序 / 无序列表、链接）；**从网页、Word 等富文本来源复制粘贴时自动保留格式**（粗体/斜体/下划线/删除线、标题、列表、引用、链接、代码块、表格转文本行等）；@ 提及成员（输入 @ 自动聚焦搜索框、支持上下键在搜索框与候选列表间移动、消息中高亮、输入框中 `@姓名` 作为一个整体移动/选中/删除）；发送文本时自动识别 `@成员名`，消息中显示为可点击成员标签（打开资料卡），被 @ 的人会看到高亮消息行与「XX 在消息中提到了你」提醒；emoji 表情面板（系统字体 + 滤镜提亮）
- 系统消息：拉人/退群等系统提示中的人名可点击打开资料卡
- 输入区工具栏：格式工具栏**默认收起**，点击右侧「Aa」按钮可展开/收起（记住选择），展开后显示 B / S / I / U / 列表 / 引用 / 链接 / 代码按钮；**工具栏收起时 Ctrl+B / Ctrl+I / Ctrl+U 等富文本快捷键始终可用**；右侧表情、@、截图 / 录屏、附件菜单（图片/视频、本地文件，多选）、放大输入框、发送；**Ctrl+V 直接粘贴文件或截图作为附件上传**、拖拽文件上传；**Enter 换行、Ctrl+Enter 发送**
- 输入框可调高度：拖动上边界可自由拉高/拉低并**记住高度**（localStorage），「放大输入框」按半屏展开，再次点击还原到之前高度
- 附件与右键菜单：**Ctrl+V 粘贴图片/文件、拖拽、文件选择、截图/录屏都先作为待发送附件显示在输入框上方（可移除），只有点击发送或 Ctrl+Enter 才真正上传发送**；图片/视频/音频消息直接展示媒体内容，不再把原始文件名/大小暴露在消息上；右键附件可「查看原图 / 复制图片 / 下载文件 / 文件信息」，消息上右键可「复制文字 / 查看资料 / 查看文档 / 复制标题 / 下载文件 / 文件信息」等，空白区域不弹出浏览器默认菜单（输入框内保留系统粘贴菜单）
- 单聊头部通话菜单：单聊（1 对 1）头部显示通话按钮，点击下拉选择「语音通话 / 视频通话」，不会直接创建会议；选择后先进入等待对方接听状态（被叫弹出来电卡片），拒接/超时/取消结束呼叫，接听后双方才进入会议。群聊头部仍显示「会议」按钮，用于发起群会议并选择成员。
- 个人名片：点击成员头像打开的资料卡支持「消息」「语音通话」「视频通话」；**点对点呼叫先进入等待对方接听状态（主叫看到「正在呼叫」弹窗，被叫看到接听/拒绝弹窗），对方接听后双方才同时进入会议**；接听后的会议与普通会议一致，可在会中继续搜索并邀请全组织成员扩展成群会；语音与视频共用同一会议机制，**语音通话默认不开摄像头、视频通话默认开启摄像头**，摄像头也可随时手动开关
- 截图 / 录屏：截图会进入**截图编辑器**：拖拽框选区域、拖边框/角缩放、拖动选区移动、铅笔绘制（多种颜色）、马赛克、撤销、重新框选，发送裁剪后的 PNG；录屏生成 WebM 并作为文件消息发送
- 视频/音频消息：文件卡片直接显示时长（对无时长元数据的 WebM 通过 seek 预探测），无需先播放
- 会议（统一为「会议」）：会话内一个「会议」入口，不再区分语音/视频；点击后先弹出成员选择框（先选要邀请的人，也可以不选直接开会）；会中可自由开关麦克风与摄像头；**关闭摄像头会立即 `track.stop()` 释放摄像头硬件并从 WebRTC 连接移除视频轨，重新打开时再申请摄像头并恢复视频**；关闭摄像头后对端显示该成员的头像与姓名（不再是黑屏视频）；**麦克风按钮左侧有 5 格绿色竖条音量指示**（平滑防抖，静音时清空）；默认使用真实设备（`getUserMedia`），基于 WebRTC P2P Mesh + 服务端 WebSocket 信令（`rtc.signal` 同步媒体开关、摄像头重开自动重新协商）
- 会议邀请 / 响铃：会中右上角「邀请成员」可继续邀请组织成员（会中可搜索全组织成员继续拉人）；来电/去电弹窗与会议成员选择弹窗都**醒目地显示在屏幕正中央**，只保留标题、通话类型/倒计时和操作按钮，不放说明性灰字；被邀请方弹出响铃卡片（WebAudio 合成的三音上行提示音 + 波纹动画 + 剩余接听倒计时），可「接听 / 加入」或「拒绝」；**默认 30 秒未接听自动超时**（状态 `missed`，与主动拒绝 `rejected` 区分），发起人收到「XX 未接听（超时）」提示；拒绝/超时/会议结束都会取消邀请，超时后的旧邀请不可再接听，重新邀请会重置 30 秒计时；上线/重连会补拉仍未处理的邀请；会议被发起人结束时，其他成员的会议窗口显示提示并在 5 秒后自动关闭
- 未接通话留痕：点对点呼叫被拒绝（`rejected`）、超时未接听（`missed`）或主叫取消（`cancelled`）时，都会在原单聊会话中写入一条通话状态消息（按飞书样式**一律左对齐**：头像、姓名、时间与浅灰色卡片固定在左侧，不居中也不放右侧；卡片显示「语音/视频通话 · 已拒绝/未接听/已取消」与双方姓名），会话列表预览同步显示，双方都能看到并实时推送
- 会议实时转写与增量摘要：语音识别支持两种方式（管理后台 → AI 配置切换）：① **本地 SenseVoice Small**（基于 sherpa-onnx 离线推理，一键下载运行引擎与模型，支持中/英/粤/日/韩与标点，不消耗外部额度）；② **千问 3 ASR API**（OpenAI 兼容 `/audio/transcriptions`，填写 Base URL、完整模型 ID（如 `Qwen/Qwen3-ASR-1.7B`）和 API Key）。客户端与服务器都内置 **VAD 静音/环境噪声检测**（能量包络 + 过零率），只有检测到人声的分段才会上传/调用识别，空白、稳态噪音和键盘突发噪声不会浪费算力或额度；参会者客户端以 16kHz 采集 PCM，采用**音量 VAD 端点检测**：全程滚动缓存最近约 1000ms 音频作为预录缓冲，检测到持续人声（约 128ms）后把预录缓冲一并纳入并持续录音不切句（开头快语速/轻起音也不丢），停顿约 0.8 秒后把整段发言作为一条 WAV 上传（单段最长 12 秒强制切分；可并发上传 4 段）；上传前按峰值归一化到约 0.9（最大 40 倍增益）确保轻声/远场语音也能被清晰识别，避免固定几秒切碎和无效高频请求；服务端通过常驻 `sensevoice-worker.exe` 复用已加载模型进行离线推理（UTF-8 正确输出中文，不再每个分片重启 CLI，单段转写延迟约 0.9 秒；worker 源文件在 `server/internal/ai/sensevoice_worker.cs`，构建产物在 `server/bin/sensevoice-worker.exe`），转写结果广播 `meeting.transcript`，会议侧栏准实时显示每位成员发言；worker 不可用时自动回退 CLI
- 设备选择：系统设置 →「视频会议」可选择麦克风/摄像头/扬声器并持久化；**会议进行中底部「设备」按钮也可随时切换麦克风/摄像头**（麦克风即时切换并重建采集与对端音频轨，摄像头关闭状态下切换在下次开启生效）
- 会议摘要与成本控制：大模型（OpenAI 兼容 `/chat/completions`，纯 chat 调用，不使用 Agent）**按间隔增量整理**（默认每 20 秒，可用 `ETONE_MEETING_SUMMARY_INTERVAL_SECONDS` 调整）：会议进行中阶段更新（输入已有简短摘要 + 自上次以来的新增发言，输出一般不超过约 450 字；不再按发言字数跳过短句，只要新增非空发言就会整理），会议结束补最后一段尾巴生成最终纪要（改为基于**完整发言记录 + 已有阶段摘要**整体重建，一般不超过约 650 字，事项较多时以完整覆盖为优先），手动「重新整理」与会议结束最终整理共用同一完整重建流程：保留已有阶段摘要中的正确内容为基线，逐条梳理全部议题、请求、指派、承诺与待办，不合并、不丢弃事项；**针对推理型大模型（如 MiniMax-M3.1-Flash）的 reasoning_tokens 会占用 max_tokens 的问题**，阶段整理输出额度 16384、完整重建 32768（推理模型的 reasoning_tokens 会占用 max_tokens），若仍遇到 `finish_reason=length` 会自动以翻倍额度（最高 32768）重试一次；完整整理输入完整发言记录上限提高到约 5 万字符（超长时保留开头与结尾），仍被截断则报错并保留旧摘要，绝不保存半句残缺纪要；输入侧对超长会议记录保留开头与结尾段落并省略中间部分，限制输入/输出规模；**大模型题词附带会议主题与参会人员权威姓名表**，要求把转写中的同音/近音错字（如名单有“刘洋”时纠正“刘阳”）映射回名单成员，并严格保留「谁指派/要求谁在什么时间完成什么」的指派方向与承诺主体，忽略念诗/玩梗/测试录音等无关内容，听不清的标注「待确认」；手动「重新整理」才会全量重算（以完整转写 + 已有摘要为输入，不清空已有阶段摘要）。配置入口：管理后台 →「AI 配置」
- 会议文档沉淀：会议进行中摘要/转写会同步维护一份会议文档；会议结束后自动在「会议纪要」知识空间生成/更新正式文档（含会议纪要 + 完整带发言人/时间的会议记录），并按会议类型分发「会议文档」消息卡片（摘要节选、发言条数、参会人、查看文档按钮）：**群聊里发起的会议在群聊中发一份**（群外受邀参会者另收单聊卡片）；**非群聊/1 对 1 / 临时拉人的会议给每位参会者单发**（发起人与每位参会者的单聊中各有一张），服务端跟踪在途音频转写（即使会议已结束，最后一片转写完成后也会重新检查会议状态触发最终总结），后续补传/重新整理**原位更新同一张卡片**（广播 `message.updated`），数据库唯一约束保证同一会话内不会出现多条总结卡；**发起人默认是文档所有者（owner，可读写/管理权限），参会者默认只读（viewer）**，非参会人员默认不可访问；**文档中的参会人姓名自动渲染为可点击的 `@姓名` 提及**：大模型题词要求对参会人统一输出 `@姓名`，服务端生成/读取会议文档时再把参会名单中的姓名（包括摘要、讨论要点、待办、会议记录正文与发言人）标注为内部链接 `[@姓名](etone://user/<id>)`，编辑器与只读视图均渲染为蓝色 mention，点击直接打开该成员资料卡（旧会议文档打开时即时补齐标注）
- 日历与待办：左侧「日历」入口进入（路由 `/calendar`，刷新保持页面、当前日历/待办模式、日/周/月视图和选中日期）；包含**日程**与**待办**两部分：
  - 日程支持月/周/日视图、左侧迷你月历与所选日期日程列表、点击日期/时段创建日程；字段包含标题、开始/结束时间、全天、地点、简述、参与人、颜色、提醒；创建者可编辑/删除，被邀请的参与人在自己的日历中可见且只读；未受邀成员不可见；
  - 提醒：日程可选择不提醒/开始时/提前 5 分钟/15 分钟/30 分钟/1 小时/1 天；后端定时扫描（默认 30 秒，可用 `ETONE_CALENDAR_REMINDER_SECONDS` 调整）并通过 WebSocket 推送 `calendar.reminder`，前端右上角弹出日程提醒卡片，可「查看日程」直接打开日程详情；
  - 待办支持「我的待办 / 我创建的 / 已完成」分类、标题、简述、负责人、截止日期与时间（可只填日期=全天）、优先级（低/普通/高）、完成/恢复；创建者可编辑/删除，负责人可完成/恢复但不可编辑字段；指派给他人时通过 WebSocket 通知对方；无截止日期的待办仅显示在待办列表，不占日历时段；
  - 日程与待办数据表已接入会议待办同步（`source_type/source_id/source_key` 保存来源与会议候选链接）；当前权限约定：创建者可写，参与人只读，数据按组织隔离
- 会议纪要待办贯通：会议最终纪要生成完成后，服务端自动发起一次**纯 chat 结构化提取**（不使用 Agent、不调用工具，只输入最终纪要 + 参会人权威名单 + 会议日期），把候选待办写入独立的 `meeting_todo_drafts` 表；纪要文档页面标题下方展示「会议待办」面板（仅会议发起人/文档所有者可见可操作），支持逐条编辑标题、简述、地点、负责人、日期/时间、是否加入日历，支持勾选、删除候选、全选及一键「确认并同步」：
  - 提取时严格要求 `source_quote` 能在纪要原文中匹配，否则丢弃该条；负责人必须在参会名单中唯一匹配（支持同音姓名按名单纠正），无法匹配留空待确认；相对时间（明天/后天/今天/周X/下周X/月底/M月D日等）由服务端按**会议日期**确定性换算，模糊时间（待确认/尽快/近期等）不生成日期；只有明确日期才预填时间，只有日期无时刻按全天，有明确时间段按定时日程；
  - 候选待办按会议独立持久化，删除候选就是删除该会议这条记录，不跨会议去重、不自动复活；每场会议只自动提取一次，失败/旧会议可在文档面板手动点「识别待办」重试；文档后续可自由编辑或改坏，不影响已提取的候选草稿和已确认的待办/日程（提取输入来源是服务端持久化的最终纪要，不解析文档正文，也不依赖文档特殊语法）；
  - 确认时在同一个数据库事务内创建正式 `todos`（`source_type='meeting'`、来源会议与候选 ID，负责人为被指派人，创建者为确认人）及可选的 `calendar_events`（归属负责人，确认人作为参与人只读可见，`source_type='meeting_todo'` 关联待办）；事务完成后候选标记为 `confirmed` 保留审计记录与 `todo_id/event_id` 关联；负责人收到 `todo.assigned` 实时通知，日历视图实时刷新；
  - 历史或旧会议文档若尚无候选草稿，文档面板显示「识别待办」入口手动触发；普通只读参会者看不到候选管理面板；大模型未开启/提取失败不影响纪要文档本身
- 管理后台：左侧为**上下纵向菜单**（组织管理 / 用户管理 / AI 配置），组织列表只展示团队组织，个人默认组织不再混入管理后台
- 异常与权限提示：所有接口/网络/设备错误统一转换为中文友好提示；文档无权限、文档已删除、空间/目录/管理数据加载失败都有专门的产品状态页与「重试 / 返回」操作；全局 React 错误边界避免白屏，登录失效自动回到登录页；不使用 `window.alert` 或原始异常文本
- 云文档 / 知识库：左侧「文档」入口进入；支持**知识空间**（创建/删除/成员角色：所有者/管理员/可编辑/可查看）、**树形目录**（文件夹 / 文档多级嵌套）、文档查看与 Markdown 富文本编辑（支持粘贴 HTML/Word 保留格式）、搜索（标题/内容/空间）、与我共享、最近更新；编辑器区分**自动保存草稿**（按间隔保存到本机，刷新/崩溃后可恢复或放弃，不修改服务端文档）与**正式保存**（保存按钮或 Ctrl+S 写入服务端）；支持导出 Markdown / Word（.docx）/ PDF（表格支持 CSV / PDF）；待办勾选后文字自动加删除线；权限模型支持**个人权限 + 组织架构部门节点权限组**，按文档空间/目录层级和部门树层级双重继承并取并集（写 > 读，高权限生效；可查看/可编辑/所有者），权限面板分开展示组织权限组与个人权限，文件夹支持右键设置权限；文档消息、文档内 `@成员` 可点击打开资料卡；文档变更实时同步到在线成员
- 会话内搜索：按关键词搜索当前会话的消息文本、文件名、会议标题、发送人（全部 / 文本 / 文件 / 会议筛选），快速非智能匹配，点击结果跳转并高亮该消息
- 文件消息：图片/视频/音频/普通文件上传、内联预览（图片，视频支持播放，音频支持播放）、下载；单文件默认上限 500MB
- 已读：进入会话自动上报已读，未读数实时同步；**已读回执仅发送者本人可见**（看不到别人消息被谁读过）——单聊显示「已读 / 未读」，群聊显示「已读 X / 未读 Y（或全部已读）」，点击可查看已读/未读成员名单，读状态通过 `read.updated` 实时更新
- 消息表情回复：消息右键菜单提供 20 个常用快捷表情（OK / GET / 👌 / 👍 / ✅ / 🤝 / 😄 / 😂 / 🥳 / 🎉 / 👏 / 🙌 / ❤️ / 😍 / 🌹 / 😮 / 😱 / 🙏 / 😅 / 😔），覆盖明白、收到、同意、合作、高兴、满意、送花认可、庆祝撒花、欢迎、鼓掌、感谢/抱拳、惊讶、震惊等职场常用情绪，以及 😅（尴尬为难）、😔（遗憾）这类轻微负面表达；其中 OK / GET 使用文字标签样式，并带悬停含义说明；点击气泡左下角的回复角标可再次切换；**同一表情多人回复会聚合成一个角标**并在表情后列出所有回复人姓名（如「👍 张三、李四」），支持同一用户添加多个不同表情，实时同步给会话内所有成员；表情面板只保留积极、中性及轻微负面情绪，不提供暴怒/咒骂/呕吐/拳头/👎 踩等明确负面或攻击性表情
- 在线状态：WebSocket 在线/离线广播
- 会议：会话内发起语音/视频会议，会议卡片消息，加入/离开/结束会议，会议内成员同步、麦克风/摄像头开关；默认使用真实摄像头/麦克风（`getUserMedia`），基于 WebRTC P2P Mesh + 服务端 WebSocket 信令

### 已知限制 / 下一步

- 会议目前是 P2P Mesh，适合 2-4 人的小规模会议；已在本机 Chrome（fake 媒体设备）下验证双人双向连通；公网/NAT 环境需要可用的 STUN/TURN（可通过 `ETONE_ICE_SERVERS` 配置，例如 `[{"urls":["turn:your-turn:3478"],"username":"u","credential":"p"}]`）；多人会议后续接 SFU（LiveKit / mediasoup）
- 会议记录为「PCM 实时上传转写（音量 VAD 停顿断句，最长 12 秒一段 + 常驻 SenseVoice worker）+ 定时阶段总结（默认 20 秒）与结束最终总结」；默认推荐本地 SenseVoice Small（离线、无外部额度消耗），也可在管理后台 → AI 配置切换为千问 3 ASR API；本地或外部识别前均经过 VAD 静音过滤
- 会议摘要大模型需超管在管理后台填写配置，未开启摘要时仅保留发言记录，不产生摘要调用；本地 Whisper 方案已放弃，不再出现在配置菜单中
- 会议文档自动生成在知识空间的固定「会议纪要」空间中（每个组织一个，不可删除）；空间所有者默认包含组织所有者，普通成员需通过会议文档的显式权限或空间/目录授权访问
- 截图 / 录屏依赖浏览器屏幕共享权限（Chrome / Edge 等支持 `getDisplayMedia` 的浏览器），录屏格式为浏览器 WebM；截图编辑目前支持框选/缩放/移动、铅笔、马赛克、撤销，不含文字/箭头/滚动截图/OCR
- 表情使用操作系统自带 emoji 字体（非自绘），通过 CSS 滤镜略微提亮偏黄；@ 提及已支持点击资料卡、被 @ 高亮与即时 toast 提醒，暂无单独的 @ 消息汇总页
- 暂未做：消息撤回/编辑/引用、桌面通知、文件分片上传与断点续传、视频缩略图/转码、移动端、找回密码、个人状态/企业勋章/二维码名片
- 暂无签入仓库的自动化测试（已做过接口脚本与真实 Chrome 界面验证）
- Docker Compose 已支持完整服务（`app` + `postgres`）；本地开发仍可只启动 PostgreSQL 连接本机 Windows 进程；离线安装包构建脚本见 `deploy/build-offline.ps1`（不依赖 CI）

## 目录结构

```
etone/
├─ docker-compose.yml        # 本地开发：postgres（宿主机 25432）+ app（可选，构建镜像）
├─ deploy/
│  ├─ Dockerfile             # 多阶段镜像：Node 前端 + Go 服务 + Linux SenseVoice worker + 运行环境
│  ├─ build-offline.ps1      # 本地构建离线安装包流水线（镜像+PostgreSQL+模型+Compose+配置）
│  └─ offline/               # 离线包 Compose 模板、env 模板、安装脚本、部署说明
├─ server/                   # Go 后端
│  ├─ cmd/etone/main.go
│  └─ internal/
│     ├─ api/                # HTTP 路由、认证、组织、聊天、文件、会议、日历待办、WS
│     ├─ ai/                 # SenseVoice / LLM；Windows C# worker + Linux C worker 源码
│     ├─ auth/               # bcrypt + JWT
│     ├─ config/             # 环境变量配置
│     ├─ db/                 # pgx 连接 + 内嵌 SQL 迁移
│     ├─ realtime/           # WebSocket Hub（按组织/用户推送）
│     └─ storage/            # 本地文件存储
└─ web/                      # React + Vite 前端
   └─ src/
      ├─ App.tsx             # 会话/组织/实时事件主状态
      ├─ AuthPage.tsx
      ├─ ConversationList.tsx
      ├─ ChatView.tsx        # 消息气泡、文件卡片、会议卡片
      ├─ ContactsView.tsx    # 通讯录 + 部门树 + 成员管理
      ├─ MeetingOverlay.tsx  # WebRTC 会议浮层
      ├─ CalendarView.tsx    # 日历（日/周/月）与待办
      ├─ MeetingTodoPanel.tsx# 会议纪要文档内的待确认待办面板
      ├─ api.ts / realtime.ts
      └─ styles.css
```

## 快速开始

环境要求：Go 1.24+、Node 18+、Docker。

### 方式 0：Docker 一键启动完整服务

```powershell
docker compose up -d --build
```

- `postgres` 仍映射宿主机 `25432`（兼容本机开发）；`app` 映射 `28080`，内部连接 `postgres:5432`。
- 应用镜像内置 Linux SenseVoice 运行时与持久化 worker、ffmpeg、Chromium 和中文字体；SenseVoice 模型权重通过只读挂载使用本地 `server/data/models/sensevoice/model.int8.onnx` 与 `tokens.txt`（需先准备好模型文件）。
- 默认从可访问的镜像源构建：可通过 `BASE_REGISTRY` 覆盖（默认 `docker.m.daocloud.io/library`）；镜像内 apt/npm/Go 模块也使用国内镜像，可用 `deploy/Dockerfile` 构建参数覆盖。
- 数据卷：`etone-pgdata`（数据库）、`etone-data`（上传与应用数据）。
- 只启动数据库供本机进程开发时，仍可执行 `docker compose up -d postgres`。

### 1. 启动数据库

```powershell
docker compose up -d postgres
```

默认连接串：`postgres://etone:etone@127.0.0.1:25432/etone?sslmode=disable`
（宿主机用 25432，避免与本机其他 PostgreSQL 冲突。）

### 2. 方式 A：生产构建后由 Go 直接托管（推荐，单端口 28080）

```powershell
cd web
npm install
npm run build

cd ..\server
$env:ETONE_WEB_DIR = "..\web\dist"
go run .\cmd\etone
```

打开 <http://localhost:28080>。注册两个账号，在「通讯录」里把对方加进自己的组织，就可以聊天、传文件、开会。

### 方式 B：前端开发热更新

```powershell
# 终端 1：后端
cd server
go run .\cmd\etone

# 终端 2：前端（Vite 5173，/api 与 /ws 代理到 28080）
cd web
npm run dev
```

打开 <http://localhost:5173>。

## 离线安装包构建（本地脚本，不依赖 CI）

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File .\deploy\build-offline.ps1 -Version 2026.12.31
```

```bash
# Linux / macOS / WSL / Git Bash（与 PS1 等价）
bash deploy/build-offline.sh --version 2026.12.31
```

输出：

- 目录 `dist/etone-offline-<版本>/`
  - `images/etone-app-<版本>.tar`：完整应用镜像（前端 + Go 服务 + Linux SenseVoice 运行时/worker + ffmpeg + Chromium/中文字体）
  - `images/postgres-16.tar`：PostgreSQL 16 镜像
  - `models/sensevoice/model.int8.onnx`、`models/sensevoice/tokens.txt`：SenseVoice 模型权重
  - `docker-compose.yml`：离线启动编排（镜像 tag 已写入）
  - `.env.example`：基础配置模板
  - `install.ps1` / `install.sh` / `部署说明.md`
  - `manifest.json` / `checksums.sha256`
- 压缩包 `dist/etone-offline-<版本>.tar.gz`

说明：

- 脚本首次运行会从清华 PyPI 镜像下载 sherpa-onnx v2.0.4 Linux x64 运行时 wheel，并缓存到 `.build-cache/linux-runtime/`，然后暂存到 `.docker-runtime/` 供 Docker 构建使用；可重复构建，不需要重新下载。
- 模型权重默认取 `server/data/models/sensevoice/`，可用 `-ModelDir` 指定其他目录。
- 构建镜像时会通过 `docker.m.daocloud.io/library`（可用 `-BaseRegistry` 覆盖）拉取 Node/Go/Debian 基础镜像；apt 用腾讯云源、npm 用 npmmirror、Go 用 goproxy.cn。
- 支持 `-SkipBuild`（复用已有 `etone-app:<版本>` 镜像只重新打包）和 `-SkipArchive`（只生成目录不压缩）。
- 离线包不包含任何 API Key；目标机器解压后执行 `powershell -ExecutionPolicy Bypass -File .\install.ps1` 或 `bash install.sh` 即可加载镜像并启动，详见包内 `部署说明.md`。

## 单机多账号与会议调试

一台电脑就能同时测试多个用户和音视频会议：

1. **多标签页独立登录**：直接打开 `http://localhost:28080/?multitab=1`。该标签页的登录状态存到 `sessionStorage`，与其他标签页互不影响；再开一个新标签页访问同一地址即可登录第二个账号；也不影响普通标签页使用 `localStorage` 共享登录。登录页不显示相关调试开关。
2. **设置 → 视频会议 → 音视频设备调试**：点击左上角用户头像 →「设置」→「视频会议」，点「开始设备检测」可预览摄像头、查看麦克风输入电平条、选择麦克风/摄像头/扬声器并播放测试提示音。默认使用真实设备；只有在该设置里显式勾选「使用虚拟摄像头 / 麦克风（仅测试用）」才会用虚拟设备（会议顶部会标注“测试模式”）。
3. 用普通窗口 + 无痕窗口、或两个不同浏览器，也能同时登录两个账号（不需要调试开关）。
4. 提示：受限的内置浏览器可能收集不到 UDP ICE 候选导致媒体不通，音视频测试请使用 Chrome / Edge 等常规浏览器。

## 组织体系与全局管理后台

易通有两层组织管理：

1. **内置超级管理员**
   - 账号：用户名 `superadmin`（登录时也接受 `super admin` / `super_admin`，不区分大小写/空格/下划线/短横线写法），显示名 `super admin`，默认密码 `superadmin123`。
   - 服务启动时自动创建并保证具备超级管理员 + 平台管理员权限、个人组织；`ETONE_SUPERADMIN_PASSWORD` 可设置首次创建时的初始密码（账号已存在时不会覆盖密码）。
   - 界面和资料卡中带「超级管理员」橙色标识；该用户名被保留，其他用户无法注册为 `superadmin` 的各种写法。
   - 该账号拥有平台管理后台的「管理」入口，可管理所有组织与用户。

2. **平台管理层（全局视角）**
   - 除了内置超级管理员，也可用环境变量 `ETONE_PLATFORM_ADMINS=zhangsan,wangwu` 指定额外的平台管理员（逗号分隔用户名，启动时生效）；已有数据库中最早注册的用户在升级时可能已被设为平台管理员（例如张三）。
   - 平台管理员登录后，左侧会出现「管理」入口：
     - **组织**：查看全部组织（个人/团队、成员数），新建组织；选中组织后左侧为**可编辑的多级部门树**（新建根部门/子部门、重命名、移动调整上级、删除、设置负责人，移动时禁止移动到自身或子部门），右侧为分页成员列表（支持按部门筛选、搜索、按用户名添加成员、调整角色或移出组织）；也可一键切换到该组织去通讯录里管理。
     - **用户**：全局注册用户分页列表，支持按用户名/显示名搜索、按组织筛选，展示超级管理员/平台管理员标记、所属组织/部门与角色；不再一次性返回全部用户。
   - 非平台管理员访问管理接口会被拒绝（403）。

3. **组织内管理**
   - 组织所有者/管理员在「通讯录」中：可折叠/展开的**递归树形部门架构**（面包屑显示当前部门路径、支持搜索与分页），可新建子部门、重命名、移动、删除、设置部门负责人，添加/移出部门成员；按用户名添加组织成员、移出成员。
   - **邀请加入**：组织所有者/管理员可「生成邀请链接」，列表显示邀请码、已加入人数、状态，可复制链接或撤销。邀请链接形如 `http://<host>/?invite=CODE`：对方打开后登录或注册，会自动加入该组织并切换过去（未登录时会记录待处理邀请，登录后继续完成）。没有链接的人也可以在左上角用户头像菜单点「加入组织」输入邀请码加入。
   - 组织所有者可以在成员列表里把成员设为「管理员」或降回「成员」；管理员不能改角色。
   - 被移出组织后，对方实时收到通知并失去该组织访问权限。

4. **组织架构与成员资料（个人资料卡）**
   - 点击通讯录里的成员、聊天消息头像，打开资料卡：头像、姓名、用户名、个性签名、角色标识，以及组织/部门/职位/直属上级/企业邮箱/手机号/工号/人员类型/组织角色；查看自己的资料可通过左上角用户头像菜单 →「我的个人名片」。
   - 左上角头像菜单里可以直接编辑个性签名（失焦或回车即保存）。
   - **个人状态（飞书式）**：任何用户都可以在头像菜单 →「＋ 状态」设置自己的状态，并从预设（请勿打扰、会议中、休息中、休假中、出差中、正在路上、就餐中、专注工作中、居家办公、学习中、身体不适等）或「新建状态」中自定义图标、状态名称；支持自动过期时间（不自动过期 / 30 分钟 / 1 小时 / 4 小时 / 8 小时 / 今天结束 / 自定义日期时间），到期后自动消失；**只能修改自己的状态**（接口不提供修改他人的入口，请求体中的他人用户 ID 会被忽略）；状态以「图标 + 灰色小字」显示在聊天头部对方姓名右侧、个人资料卡姓名右侧及账号菜单自己姓名右侧；聊天头部「在线 / 离线」状态指示已做绿色 / 灰色区分。**自动过期与实时同步**：服务端内置状态时钟：状态详情存独立 `user_statuses` 小表（只有设置了状态的用户才有记录），限时状态的到期队列单独存 `user_status_expirations` 极小表（仅 `user_id + expires_at`，不重复存图标/文案等详情），不占用、不扫描百万级 `users` 表；后台协程按 `ETONE_STATUS_SWEEP_SECONDS` 默认每 5 分钟（300 秒）只扫描到期队列表的 `expires_at` 索引，启动时补扫一次，原子删除到期队列记录并按主键删除对应状态详情、广播空状态，无需为每个用户建内存定时器；WebSocket 采用**按需订阅**（`status.subscribe`）——客户端只订阅当前打开的 1:1 会话对象及打开资料卡的用户（每条连接也自动订阅自己），状态变化只推送给订阅者；每次订阅都会立即补发目标当前状态快照，避免打开聊天/资料卡时拿到过期缓存；客户端本地到期隐藏仅作体验兜底，数据库与推送以服务端时钟为准。

### 设计参考（飞书帮助中心）

界面信息架构参考了飞书官方帮助文档中与当前能力对应的部分，而非照搬全部功能：


- [更换主题模式和主题色](https://www.feishu.cn/hc/zh-CN/articles/784578188399)：个人头像 > 设置 > 通用，主题模式（浅色 / 深色 / 跟随系统）+ 主题色
- [第三步：完善个人设置](https://www.feishu.cn/hc/zh-CN/articles/420641925884)：点击左上角个人头像修改签名、查看个人名片、进入设置
- [飞书会议常见问题 / 设备测试](https://www.feishu.cn/hc/zh-CN/articles/360049068011)：麦克风音量条、测试扬声器与麦克风、摄像头预览
   - 组织所有者/管理员可以点「编辑资料」维护成员的职位、人员类型、工号、企业邮箱、手机号、直属上级、个性签名；成员本人可以修改自己的手机号和个性签名。
   - 部门可设置负责人（在通讯录选中部门后在顶部选择），部门树支持多级。

## 环境变量（服务端）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `ETONE_ADDR` | `:28080` | 监听地址 |
| `ETONE_DATABASE_URL` | `postgres://etone:etone@127.0.0.1:25432/etone?sslmode=disable` | PostgreSQL 连接串 |
| `ETONE_DATA_DIR` | `./data` | 数据目录（上传文件在 `<dir>/uploads`） |
| `ETONE_WEB_DIR` | 空 | 前端构建产物目录；设置后由服务端托管 SPA |
| `ETONE_JWT_SECRET` | `etone-dev-secret-change-me` | JWT 签名密钥，生产环境务必修改 |
| `ETONE_MAX_UPLOAD_MB` | `500` | 单文件上传上限（MB） |
| `ETONE_ICE_SERVERS` | `[{"urls":["stun:stun.l.google.com:19302"]}]` | 会议用 ICE 配置，JSON 数组，可加 TURN |
| `ETONE_PLATFORM_ADMINS` | 空 | 额外指定平台管理员的用户名，逗号分隔（启动时生效） |
| `ETONE_SUPERADMIN_PASSWORD` | `superadmin123` | 内置超级管理员 `superadmin` 首次创建时的初始密码 |
| `ETONE_LLM_ENABLED` / `_BASE_URL` / `_API_KEY` / `_MODEL` | 空 | 会议摘要大模型（OpenAI 兼容接口）初始配置；也可在管理后台 → AI 配置中修改（后台值优先） |
| `ETONE_ASR_PROVIDER` | `disabled` | 语音识别方式初始值：`sensevoice`（本地 SenseVoice Small）/ `qwen`（千问 3 ASR API）/ `disabled`；旧 `builtin` / `command` 自动迁移为 `sensevoice` |
| `ETONE_ASR_BASE_URL` / `_API_KEY` / `_MODEL` / `_LANGUAGE` | 空 / 空 / 空 / `zh` | 千问 3 ASR API 配置（OpenAI 兼容 `/audio/transcriptions`）；模型 ID 需完整，如 `Qwen/Qwen3-ASR-1.7B`（缺少命名空间前缀会自动补全 `Qwen/`） |
| （本地 SenseVoice） | — | 运行引擎与模型由管理后台「AI 配置」一键下载到 `data/models/sensevoice/`，无需手工填写路径 |
| `ETONE_MEETING_INVITE_TIMEOUT_SECONDS` | `30` | 会议邀请响铃超时秒数，超时后邀请状态记为未接听（`missed`） |
| `ETONE_STATUS_SWEEP_SECONDS` | `300` | 个人状态到期清扫间隔（秒，默认 5 分钟）；后台时钟按此周期只扫描 `user_status_expirations` 到期队列并删除过期状态详情、推送 `user.status` 空状态（到期状态最晚延迟一个周期消失，不扫描 `users` 大表） |
| `ETONE_MEETING_SUMMARY_INTERVAL_SECONDS` | `20` | 会议进行中阶段更新纪要的间隔（秒）；每次只发送已有摘要 + 新增发言以节省大模型 token |
| `ETONE_SENSEVOICE_DIR` | `<ETONE_DATA_DIR>/models/sensevoice` | SenseVoice 目录（模型权重、tokens 与 `runtime/` 运行时）；Docker 镜像中设为 `/opt/etone/sensevoice`，模型权重通过只读挂载进入 |
| `ETONE_SENSEVOICE_WORKER` | 自动探测 `sensevoice-worker.exe`（Windows）/ `sensevoice-worker`（Linux） | 本地 SenseVoice 常驻推理 worker 路径/目录（复用已加载模型，显著降低转写延迟；Windows 使用 C# worker，Linux 使用 C worker，均调用 sherpa-onnx C API） |
| `ETONE_SENSEVOICE_THREADS` | `4` | SenseVoice 本地推理线程数（worker 与 CLI 兜底共用） |
| `ETONE_CHROME_PATH` | 空 | 导出 PDF 使用的 Chrome / Edge 可执行文件路径；留空时自动探测系统 Chrome / Edge |

## 多组织与身份模型

- `users`：全局账号；登录拿到 JWT，token 只标识用户
- `orgs` / `org_members`：组织与成员角色；每个新用户注册时自动获得一个 `is_personal=true` 的个人组织
- `departments`：组织内的树形部门；`department_members` 维护成员归属
- 组织相关接口通过请求头 `X-Org-Id` 指定当前组织，服务端校验成员身份
- 会话、消息、文件、会议均归属于某个组织；切换组织等效登出再登录：断开 WebSocket、清空组织内状态并整页重新初始化（重新拉取 `/api/me`、组织数据并重建实时连接）

## 主要接口

```
POST   /api/auth/register            注册（自动创建个人组织）
POST   /api/auth/login               登录
GET    /api/me                       当前用户 + 所属组织列表
POST   /api/orgs                     创建组织
GET    /api/org                      当前组织信息（X-Org-Id）
GET    /api/org/members              成员列表
POST   /api/org/members              添加成员（管理员）
PATCH  /api/org/members/{id}         调整成员角色（所有者）
PATCH  /api/org/members/{id}/profile 修改成员组织资料（管理员：职位/工号/人员类型/邮箱/手机/上级/签名）
PATCH  /api/me/profile               修改自己的手机号与个性签名
PUT    /api/me/status                设置/清除自己的个人状态（图标、名称、可选自动过期时间；仅本人，广播 user.status）
POST   /api/me/password              修改自己的登录密码
DELETE /api/org/members/{id}         移除成员（管理员）
GET    /api/org/invites              邀请列表（管理员）
POST   /api/org/invites              生成邀请（管理员）
DELETE /api/org/invites/{id}         撤销邀请（管理员）
POST   /api/invites/redeem           使用邀请码加入组织
GET    /api/admin/overview           全局组织/用户总览（平台管理员）
POST   /api/admin/orgs/{id}/members  平台管理员向任意组织加人
PATCH  /api/admin/orgs/{id}/members/{uid}   平台管理员调整角色
DELETE /api/admin/orgs/{id}/members/{uid}   平台管理员移出成员
GET    /api/org/departments          部门列表（含成员 id）
POST   /api/org/departments          创建部门（支持 parent_id）
PATCH  /api/org/departments/{id}     设置部门负责人（管理员）
DELETE /api/org/departments/{id}     删除部门
POST   /api/org/departments/{id}/members        成员加入部门
DELETE /api/org/departments/{id}/members/{uid}  移出部门
GET    /api/org/online               当前在线成员
GET    /api/conversations            会话列表
POST   /api/conversations/direct     创建/获取单聊
POST   /api/conversations/group      创建群聊
GET    /api/conversations/{id}       会话详情
GET    /api/conversations/{id}/messages?before=&limit=   历史消息（返回本会话消息的表情聚合 reactions；仅本人发送的消息带 read_by 已读成员 ID 列表）
GET    /api/conversations/{id}/messages?around=SEQ      加载某条消息前后窗口（搜索结果跳转）
GET    /api/conversations/{id}/search?q=&kind=           会话内搜索（文本/文件名/会议标题/发送人）
GET    /api/search?q=&type=&offset=&limit=                综合搜索：不传 type 返回人/群聊/组织层级/文档四类首屏（各 5 条，按此人→群聊→组织层级→文档顺序），传 type=people|groups|departments|docs + offset 调用用于各 section 继续加载
POST   /api/conversations/{id}/members                   拉人入群 / 单聊转群聊（保留历史消息）
PATCH  /api/conversations/{id}                           修改群名称
PATCH  /api/conversations/{id}/settings                  免打扰 / 置顶 / 清空聊天记录
POST   /api/conversations/{id}/leave                     退出群聊
POST   /api/conversations/{id}/messages                  发消息（text/file/meeting/system）
POST   /api/conversations/{id}/read                      上报已读
POST   /api/messages/{id}/reactions                      切换消息表情回复（emoji），广播 message.reactions
POST   /api/files                    上传文件（multipart，字段名 file）
GET    /api/files/{id}?token=        下载/预览（支持 Range，?download=1 强制下载）
POST   /api/meetings                 创建会议（自动发会议卡片消息并加入）
GET    /api/meetings/{id}            会议详情
POST   /api/meetings/{id}/join       加入会议
POST   /api/meetings/{id}/leave      离开会议
POST   /api/meetings/{id}/end        结束会议（发起人或管理员），稍后自动生成记录与摘要
POST   /api/meetings/{id}/audio      上传参会者本地音频分段（multipart audio，约 5 秒 WAV/WebM）→ 服务端 VAD 静音/噪声分段直接跳过，人声分段 ASR 转写、广播 meeting.transcript 并按间隔调度增量摘要
GET    /api/meetings/{id}/minutes    会议发言人记录 + 摘要状态/内容 + 已摘要片段数
POST   /api/meetings/{id}/summary    手动触发/重新生成摘要（全量重算）
POST   /api/meetings/{id}/invite     邀请成员加入会议（发送响铃邀请）
GET    /api/me/meeting-invites       当前用户待处理的会议邀请
POST   /api/meeting-invites/{id}/accept  接听 / 加入会议
POST   /api/meeting-invites/{id}/reject  拒绝会议邀请
GET    /api/docs/overview            云文档首页（我加入的空间、最近文档、与我共享）
POST   /api/docs/spaces              创建知识空间
PATCH  /api/docs/spaces/{id}         修改空间信息（空间管理员）
DELETE /api/docs/spaces/{id}         删除空间（空间所有者；会议纪要空间不可删）
GET    /api/docs/spaces/{id}/tree    空间目录树（含每个节点的有效角色）
GET/POST /api/docs/spaces/{id}/members            空间成员列表 / 添加成员（空间管理员）
PATCH/DELETE /api/docs/spaces/{id}/members/{uid}  调整空间角色 / 移除成员
POST   /api/docs/spaces/{id}/nodes   新建文件夹或文档（支持 parent_id 目录层级）
GET/PATCH/DELETE /api/docs/nodes/{id}            查看 / 编辑标题与内容 / 删除文档（权限校验）
GET/PUT /api/docs/nodes/{id}/permissions         查看 / 设置文档单独权限（所有者）
DELETE /api/docs/nodes/{id}/permissions/{uid}    移除文档授权（所有者）
PUT    /api/docs/nodes/{id}/org-permissions      添加/更新文档或文件夹的组织节点权限（可查看/可编辑）
DELETE /api/docs/nodes/{id}/org-permissions/{deptId} 移除文档或文件夹的组织节点权限
GET/PUT /api/docs/spaces/{id}/org-permissions    空间组织节点权限列表 / 设置
DELETE /api/docs/spaces/{id}/org-permissions/{deptId} 移除空间组织节点权限
GET    /api/docs/nodes/{id}/export?format=md|docx|pdf|csv 导出文档 / 表格（格式按内容类型支持）
GET    /api/docs/search?q=           搜索当前用户可访问的文档（标题 / 内容 / 空间）
GET    /api/admin/settings/ai        AI 配置（平台管理员，API Key 只返回是否已配置）
PUT    /api/admin/settings/ai        保存 AI 配置（平台管理员）
GET    /api/admin/asr/models         本地 SenseVoice 运行引擎/模型状态（平台管理员）
POST   /api/admin/asr/runtime/download 下载安装 sherpa-onnx 运行组件（平台管理员）
POST   /api/admin/asr/models/{id}/download 下载 SenseVoice Small 模型（平台管理员）
POST   /api/admin/asr/models/{id}/activate 启用本地 SenseVoice Small（平台管理员）
DELETE /api/admin/asr/models/{id}    删除本地 SenseVoice 模型（平台管理员）
GET    /ws?token=&org=               WebSocket 实时事件
GET    /api/health                   健康检查
```

WebSocket 事件（服务端 → 客户端）：`message.new`（含 `meeting_doc` 会议文档卡片）、`message.reactions`、`conversation.new`、`read.updated`、`presence`、`user.status`（个人状态变更/到期，按订阅推送）、`meeting.started`、`meeting.participant`、`meeting.updated`、`meeting.transcript`、`meeting.summary`、`meeting.invite` / `meeting.invite.updated` / `meeting.invite.result`、`rtc.signal`、`docs.changed`。
客户端 → 服务端：`status.subscribe`（`user_ids` 列表，替换当前连接关注的状态用户集合；服务端校验同组织成员并立即回发当前状态快照）。
客户端 → 服务端：`rtc.signal`（携带 `to_user_id`、`meeting_id`、`data`，`data.type` 支持 `offer / answer / candidate / media` 媒体开关状态、摄像头重开时的 `renegotiate`，由服务端定向转发给同一组织内的目标用户）。

## 数据库迁移

迁移脚本内嵌在 `server/internal/db/migrations/*.sql`，服务启动时自动按文件名顺序执行并记录到 `schema_migrations` 表。

## 后续路线建议

1. 会议接入 SFU（LiveKit/mediasoup）+ TURN，支持 6 人以上稳定通话与屏幕共享
2. 消息能力补齐：撤回、引用回复、@成员、表情回应、已读回执展示
3. 文件：分片上传/断点续传、图片压缩与缩略图、视频转码与封面
4. 组织：邀请链接、管理员后台、成员禁用、部门批量导入
5. 客户端：Electron/Tauri 桌面端、消息系统通知
6. 工程质量：接口/前端自动化测试、CI
