# 产品与机制设计

## 目标与范围

目标用户是离开工位后仍需跟进本机 T3 Code 任务的开发者。交付范围为一位授权微信用户、一台运行 T3 Code 0.1.15 的 Windows 或 macOS 主机、微信 ClawBot 私聊渠道，以及与 T3 已登记工作区的联调。

微信端负责接收任务、展示必要进展与结果、回答 Agent 提问、查看工作区改动并停止运行。Provider 登录、项目工作区、模型目录与权限审批由 T3 负责。

## 移动场景与痛点

- 离开电脑后，无法在第一时间知道任务是否完成、Agent 是否停在审批或提问。
- 任务文本经过拆分重组会破坏多行指令、日志和缩进；回执只显示“已发送”，无法确认实际送达内容。
- 只看到一个终态文字，看不到改了哪些文件、执行了哪些命令、检查是否失败。
- 同一项目新建任务时旧线程被覆盖，旧任务失去通知与停止入口。
- 手机端只能停止任务，审批仍要回到电脑前操作。

## 交互模型

应用配置 `direct/config.json` 只保存 T3 可执行文件路径与 MCP 地址。运行时会话状态保存在 `data/direct-state.json`，记录微信上下文、已处理消息、当前项目、各项目当前会话、线程记录、Provider/模型选择与通知进度。

### 项目解析

项目在运行时从 T3 项目列表解析：

- 项目名称或目录名作为别名匹配 T3 已登记项目。
- 绝对路径先检查目录存在，再按工作区根路径匹配 T3 项目；未登记时调用 `t3 project add <路径> --title <目录名>` 登记后重新读取项目列表。
- 第一条消息没有指定项目且 T3 只有一个项目时直接使用；T3 有多个项目且未选择时返回项目列表供 `/project` 选择。

### 会话与命令

每个 T3 线程是一段会话。当前项目对应的最近会话记录在线程映射中；普通微信消息按原文续聊当前会话。线程结束后继续发送普通消息会在线程中开始下一轮。

| 命令 | 作用 |
| --- | --- |
| `/create` | 等待手动输入本机已有目录的绝对路径，登记并切换项目；不创建文件夹、不启动任务 |
| `/project [名称或路径]` | 列出项目或切换当前项目；路径未登记时加入 T3 |
| `/new [任务]` | 在当前项目创建新线程；不带任务时把下一条普通消息作为任务 |
| `/threads` | 列出当前项目最近 10 个线程、短编号与状态 |
| `/use <序号或编号>` | 切换当前会话，并同步当前项目 |
| `/provider [名称] [模型]` | 从 T3 `orchestrator_capabilities` 读取可用 Provider 与模型，通过 `t3_thread_configure` 更新当前线程，并保存新会话默认值 |
| `/status` | 读取 T3 当前线程，显示状态、模型、最近步骤、等待事项与线程链接 |
| `/approve [序号\|all]` | 读取待处理审批并提交 `accept` 决定 |
| `/reject [序号] [原因]` | 读取待处理审批并提交 `decline` 决定与可选反馈 |
| `/effort [档位]` | 查看或设置当前模型思考量（如 `/effort high`、`/effort default`），同服务商与模型的新会话沿用 |
| `/permissions` | 设置当前会话与新会话的工具调用权限，放宽权限需二次确认 |
| `/stop` | 调用 `t3_thread_interrupt`，等待并返回 T3 实际终态 |
| `/changes [all]` | 对比任务提交前的工作区指纹，列出本次任务改动文件与行数统计；`all` 列出整个工作区未提交改动 |
| `/diff <序号或路径> [页码]` | 读取指定文件相对 `HEAD` 的差异，未跟踪文件生成新增差异，长差异分页 |
| `/help` | 显示命令说明 |

新会话的 Provider/模型优先级依次为 已保存的模型选择、T3 项目默认模型、T3 返回的首个可用 Provider 的模型。`/provider` 选择会持久化，后续 `/new` 沿用。若当前会话已结束且 T3 不再接受模型切换，`/provider` 仍会保存新会话默认模型，并提示通过 `/new` 使用新模型。

## 部署与模块

```mermaid
flowchart TB
    subgraph Phone[手机微信]
        W[ClawBot 私聊]
    end
    subgraph Host[本机 Windows 或 macOS]
        subgraph Bridge[微信直连网关]
            WX[weixin.mjs\n扫码登录 长轮询 发送消息]
            BR[bridge.mjs\n会话路由 事件通知]
            T3C[t3.mjs\nMCP 客户端 CLI]
            WS[workspace.mjs\nGit 状态 差异]
            ST[(data/direct-state.json)]
        end
        T3[T3 Code 0.1.15]
        SUB[已登记 Provider]
        GIT[项目 Git 工作区]
    end
    W <-->|ClawBot 协议| WX
    WX --> BR
    BR --> T3C --> T3
    BR --> WS --> GIT
    BR --> ST
    T3 --> SUB
    T3 --> GIT
```

| 模块 | 职责 |
| --- | --- |
| `direct/weixin.mjs` | 微信扫码绑定、getupdates 长轮询、sendmessage 分块发送、上下文令牌与运行状态持久化 |
| `direct/bridge.mjs` | 授权检查、消息去重、命令路由、项目与会话状态、T3 事件轮询、审批与提问处理、通知格式化 |
| `direct/t3.mjs` | 签发 MCP 与审批通道令牌、复用 MCP 会话、封装 `t3_thread_*` / `t3_project_*` / `t3_pending_request` 工具、执行 `t3 project add`、读取线程待处理请求并通过 WebSocket 提交审批决定 |
| `direct/workspace.mjs` | `git status --porcelain`、`git diff --numstat`、`git diff HEAD -- <文件>`、未跟踪文件差异生成 |
| `direct/policy.mjs` | 微信消息 ID 校验、命令解析、路径前缀解析、问题答案映射、消息分块、状态阶段映射与格式化 |

## T3 接口

锁定版本：`pingdotgg/t3code` 标签 `v0.1.15`（上游提交 `4a68c84103da3859d8b363a009216590b1b795ed`）；macOS 兼容性预检使用 T3 0.1.17，正式验收仍需在锁定的版本上重新确认。网关使用 T3 已有入口：

- `t3 auth session issue --subject mcp-client --scope orchestration:read --scope orchestration:operate --ttl 5m --token-only` 获取 MCP 访问令牌；`--subject weixin-bridge` 获取审批通道令牌。
- MCP 工具：`t3_project_list`、`t3_project_read`、`orchestrator_capabilities`、`t3_thread_launch`、`t3_thread_send`、`t3_thread_read`、`t3_thread_list`、`t3_thread_interrupt`、`t3_pending_request`。
- 线程审批通道：`GET /api/orchestration/threads/<threadId>` 读取 `runtimeRequests` 中的待处理请求编号；`/api/auth/websocket-ticket/rpc` 获取票据后连接 `/ws`，以 `orchestration.dispatchCommand` 提交 `runtime-request.respond`（`decision` 为 `accept` 或 `decline`）。
- 主机 CLI：`t3 project add <路径> --title <标题>` 登记消息中提供的新项目路径。

MCP 会话与令牌在进程内复用，令牌到期前刷新；调用失败时清理会话并重试一次。线程创建与续聊请求携带 `clientRequestId`。

## 关键时序

### 任务提交、审批与完成

```mermaid
sequenceDiagram
    participant U as 微信用户
    participant B as Bridge
    participant T as T3 MCP
    participant W as 工作区
    U->>B: 普通消息或 /new 任务
    B->>T: t3_thread_launch / t3_thread_send
    T-->>B: threadId runId status link
    loop 每 1.5 秒
        B->>T: t3_thread_read afterPosition
        T-->>B: 线程状态、pendingRequestCount、增量事件
    end
    opt 执行超过 30 秒仍未结束
        B-->>U: 执行中
    end
    T-->>B: approval_request waiting
    B-->>U: 等待审批（事项清单与 /approve 指引）
    U->>B: /approve 或 /reject
    B->>T: orchestration.dispatchCommand runtime-request.respond
    B-->>U: 已批准 / 已拒绝
    B->>W: git status / numstat 对比提交前指纹
    B-->>U: 最终回复（有命令或改动时附摘要）
```

### 停止与提问

```mermaid
sequenceDiagram
    participant U as 微信用户
    participant B as Bridge
    participant T as T3 MCP
    U->>B: /stop
    B->>T: t3_thread_interrupt stop=true
    B->>T: t3_thread_read（每 0.5 秒，最多 6 秒）
    T-->>B: interrupted / completed / failed
    B-->>U: 实际终态
    U->>B: 普通消息（线程等待提问时）
    B->>T: t3_pending_request list / read
    B->>T: t3_pending_request respond answers
    T-->>B: 线程继续并完成
```

## 身份、路由与状态

- 绑定返回的 `ilink_user_id` 是唯一授权身份。`inboundMessageId` 校验发送者、消息类型与消息状态；未绑定身份的消息不进入路由。
- `message_id` 与长轮询游标持久化，重复投递或重启重放的同一条消息只处理一次。
- 每个 T3 线程以 `threadId` 为键保存记录，短编号取线程 ID 最后一段（冒号后）去掉非字母数字字符后的前 6 位并转小写，用于手机展示；该段为空时用 `thread`。`/threads` 与 `/use` 在 T3 线程列表和本地记录之间切换。
- 本地记录保存线程状态、最近事件位置、`notifiedTerminal`、`progressNotified`、`runStartedAt`、待处理签名 `pendingKey` 与最近待处理数量。重复轮询只更新位置并保存，不重复发送相同通知。

## 事件与状态转换

T3 线程状态包括 `preparing`、`starting`、`queued`、`running`、`waiting`、`completed`、`failed`、`interrupted`、`cancelled`、`rolled_back` 与 `idle`。审批或提问等待期间 T3 的线程状态可能保持 `running`，`pendingRequestCount > 0` 表示存在待处理请求。

网关按用户需要组织通知：

- 提交：T3 确认接收普通消息或 `/new <任务>` 后，微信收到包含会话短号的受理回执。T3 明确报告排队或执行时，回执会显示对应状态。结果仍待核实的提交保留原有核实提示。
- 进度：受理后首次确认排队时推送一次“排队中”。若受理回执已包含排队状态，该次排队提醒已完成。线程持续执行超过 30 秒且没有待处理请求时，推送一次“执行中”。
- 等待：`pendingRequestCount > 0` 或状态为 `waiting` 时读取待处理请求并立即推送；问题通过 `t3_pending_request read` 读取题干与选项，审批从活动项的 `approval_request` 提取 `title` 与 `text`，并从线程快照匹配待处理请求编号。
- 终态：`completed`、`failed`、`interrupted`、`cancelled`、`rolled_back` 时读取该轮全部活动项、最近运行耗时与工作区 Git 状态。`completed` 且没有命令执行、没有本次改动时只发送最终回复；包含命令或改动时，同一条消息附命令结果与本次改动；失败时附原因与重试方式。

增量读取使用 `t3_thread_read` 的 `afterPosition`，记录已读最大位置。轮询与微信长轮询在独立循环中运行，微信空闲长轮询不会阻塞线程状态更新。

## 权限与审批流

新线程默认使用 `approval-required`。用户可通过“设置工具调用权限”调整当前线程权限。放宽权限需二次确认，通过 WebSocket 发送 `thread.runtime-mode.set` 并回读验证，按项目和服务商保存新线程默认值。提问通过外部 MCP `t3_pending_request respond` 回答，审批通过 T3 本机 WebSocket 命令提交，两类等待都在微信内完成。

- 提问等待：微信推送问题、选项与回复方式；单问题直接回复答案，多问题按行对应；网关调用 `t3_pending_request respond` 提交答案。
- 审批等待：网关从活动项提取事项说明，并从线程快照 `runtimeRequests` 读取待处理请求编号；微信推送按序号排列的审批清单。用户发送 `/approve [序号|all]` 或 `/reject [序号] [原因]`，网关以 `runtime-request.respond` 提交 `accept` 或 `decline`。
- 审批期间向该会话发送普通消息会提示先处理审批，避免被 Provider 当作对请求的回复。
- 审批完成后不发送“继续执行中”，线程恢复运行后直接等待下一次等待事项或最终结果。
- `/status` 保留 T3 线程链接，可在 T3 网页或桌面查看完整会话；处理审批不需要进入 T3 界面。

## 消息内容处理

- 入站只取 `item_list` 中类型 1 的文本项，连续文本项以换行拼接。
- 任务创建与续聊把文本原样放入 MCP 请求的 `message` 字段；仅去除命令关键字后的首尾空白，内部换行、缩进和连续空白保留。
- 单条入站文本限制 1 至 20000 字。
- 出站消息按 1400 字分块，优先在换行处分块，单行过长时按字符切分；最终回复完整发送。
- 网关按文本消息处理微信内容，不把图片、语音或文件写入工作区。

## 验收指标

- 未绑定身份发送同样消息时，T3 不产生新线程，已处理消息重放不触发第二次操作。
- 微信任务原文与 T3 线程中 `user_message` 文本逐字符一致。
- 同一项目连续创建会话后，历史线程全部保留，旧线程结束仍能收到带短编号的结果通知。
- 简短续聊由受理回执确认提交成功。没有命令和文件改动时，结果消息直接显示 Agent 的最终回复。
- 等待审批或提问时，手机在 2 秒内收到包含具体事项与操作方式的通知；`/approve`、`/reject` 在微信内完成审批。
- 停止请求在 6 秒内返回 T3 实际终态或当前状态，终态到达后不重复通知。
- `/changes`、`/diff` 输出与工作区 `git status`、`git diff` 一致；完成消息与 `/changes` 默认只列出任务期间发生变化的文件。

## 体验评估

| Nielsen 准则 | 原工作流问题 | 本项目的改进 |
| --- | --- | --- |
| 系统状态可见性 | 离开电脑后只能回到 T3 查看任务是否完成或停在等待状态 | 独立事件轮询在等待审批/提问和终态时及时推送，长任务超过 30 秒推送一次进度；短任务只返回结果，缺少命令与改动时只发送最终回复 |
| 用户控制与自由 | 手机端只能停止任务，审批必须回到电脑前；新任务会顶掉旧任务 | 审批事项在微信内直接 `/approve` 或 `/reject`；`/stop` 等待并回传实际终态；全部会话保留，可 `/threads` 查看并用 `/use` 切换，旧会话继续收到通知 |
| 识别优于记忆 | 要记住项目别名、`/send` 命令与线程 ID；看不到模型与改动文件 | 普通消息直接续聊，项目可用路径或名称自动解析；短编号、`/status`、`/changes`、`/diff` 展示当前会话、模型与本次任务实际改动 |
