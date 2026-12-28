# 微信控制 T3 Code

通过微信 ClawBot 私聊操作 T3 Code 的会话

- 登记本机项目
- 发起任务、续聊
- 查看执行状态与工作区改动
- 回答 Agent 提问
- 处理审批并停止任务。

## 结构

```mermaid
flowchart LR
    W[微信 ClawBot] -->|消息事件| X[微信协议层]
    X --> B[会话桥接 Bridge]
    B --> T[T3 MCP 与 CLI]
    T --> S[T3 Code 0.1.15]
    S --> P[已登记 Provider]
    S --> D[T3 桌面与 Web]
    B --> G[工作区 Git]
    B --> F[本地状态 data]
```

- `direct/weixin.mjs`：微信扫码登录、收发消息、长轮询与状态持久化。
- `direct/bridge.mjs`：当前会话、项目解析、命令路由、T3 事件监听与通知。
- `direct/t3.mjs`：T3 MCP 客户端与 `t3` CLI 调用。
- `direct/workspace.mjs`：读取项目工作区的 Git 状态与差异。
- `direct/policy.mjs`：指令解析、消息分块、状态映射与格式化等纯函数。

项目通过 T3 项目列表或消息中的本机路径在运行时解析，会话、线程、模型选择与通知状态保存在 `data/direct-state.json`。

## 启动

1. 按[运行说明](docs/setup.md)配置 `direct/config.json`（macOS 可参考 `direct/config.macos.example.json`）。
2. 在仓库根目录执行 `npm ci`（首次或依赖变更时用 `npm install`）安装二维码与拼音依赖。
3. 执行 `node direct/weixin.mjs check` 检查 T3 配置，再执行 `node direct/weixin.mjs login`，用微信 ClawBot 扫码绑定。
4. Windows 执行 `& .\direct\start.ps1`，macOS 执行 `./direct/start.sh`。在 ClawBot 私聊说“菜单”，按[语音操作说明](docs/setup.md#语音操作)选择项目、模型并新建会话。也可以发送 `/project <名称或本机路径>` 选择项目，再直接发送任务；也可在消息开头写本机路径，例如 `C:\projects\Reya 修复登录校验` 或 `/Users/you/projects/Reya 修复登录校验`。

详细命令、权限流和工作区查看方式见[运行说明](docs/setup.md)。

## 文档

- [产品需求文档](docs/PRD.md)
- [产品与机制设计](docs/design.md)
- [实施任务](docs/tasks.md)
- [关键变更的人工验收记录](docs/agent-acceptance.md)

## 联调验收记录

以下为授权微信 ClawBot 私聊的实机截图，覆盖任务发起与受理、审批处理、完成结果与改动查看，以及与 T3 Web 共享同一线程的续聊。

### 发起任务与受理回执

![用 /new 发起任务并收到受理回执](docs/images/wechat-new-task.jpg)

用 `/new` 发起任务后，微信收到含会话短号、模型、任务原文与 T3 线程链接的受理回执，随后推送执行中与待审批事项。

### 查看状态与审批

![用 /status 查看会话并批准审批](docs/images/wechat-approval.jpg)

`/status` 显示当前会话状态与待审批命令，`/approve all` 批准后会话继续执行。

### 完成结果与改动

![完成通知与 /changes 改动查询](docs/images/wechat-result-changes.jpg)

任务完成通知包含命令执行、本次改动与最终回复；`/changes` 用于确认本次任务改动。

### 手机与 T3 Web 共享同一线程

![微信同一会话与 T3 网页显示同一线程](docs/images/wechat-web-sync.png)

`/new` 后在微信继续发送消息，`/status` 显示的线程与 T3 网页地址指向同一线程，两端显示相同的会话历史与最终回复。
