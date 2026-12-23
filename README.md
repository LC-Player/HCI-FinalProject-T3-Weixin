# 微信控制 T3 Code

授权用户通过微信 ClawBot 私聊操作本机 T3 Code 的会话：指定或登记本机项目、发起任务、续聊、查看执行状态与工作区改动、回答 Agent 提问、处理审批并停止任务。运行入口为[微信直连程序](direct/README.md)。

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

应用配置只包含 T3 连接参数；项目通过 T3 项目列表或消息中的本机路径在运行时解析，会话、线程、模型选择与通知状态保存在 `data/direct-state.json`。

## 启动

1. 按[运行说明](direct/README.md)配置 `direct/config.json`（macOS 可参考 `direct/config.macos.example.json`）。
2. 执行 `npm install --prefix weixin-runtime --no-save --no-package-lock qrcode@1.5.4 pinyin-pro@3.29.5` 安装二维码和本地拼音依赖。
3. 执行 `node direct/weixin.mjs check` 检查 T3 配置，再执行 `node direct/weixin.mjs login`，用微信 ClawBot 扫码绑定。
4. Windows 执行 `& .\direct\start.ps1`，macOS 执行 `./direct/start.sh`。在 ClawBot 私聊说“菜单”，按[语音操作说明](direct/README.md#语音操作)选择项目、模型并新建会话。也可以发送 `/project <名称或本机路径>` 选择项目，再直接发送任务；也可在消息开头写本机路径，例如 `C:\projects\Reya 修复登录校验` 或 `/Users/you/projects/Reya 修复登录校验`。

详细命令、权限流和工作区查看方式见[运行说明](direct/README.md)。

## 文档

- [产品与机制设计](docs/design.md)
- [实施任务](docs/tasks.md)
- [联调验收记录](evidence/acceptance.md)
