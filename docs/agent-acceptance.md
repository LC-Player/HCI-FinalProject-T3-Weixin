# 关键变更的人工验收记录

本项目主要代码变更由 Coding Agent 实现。下表记录关键变更的实现范围、自动化验证与人工验收结论；人工验收均在真机微信 ClawBot 私聊与 T3 Code 上完成，联调证据见 [README 联调验收记录](../README.md#联调验收记录) 及后续补充的网页端录屏。

## 验收环境

| 项 | 值 |
| --- | --- |
| 上游 | `pingdotgg/t3code` 标签 `v0.1.15`，提交 `4a68c84103da3859d8b363a009216590b1b795ed` |
| 运行时 | Node.js 24.14.0（要求 22+）、Windows 11 / Windows PowerShell |
| 依赖 | `qrcode@1.5.4`、`pinyin-pro@3.29.5`，由 `package.json` 与 `package-lock.json` 锁定，`npm ci` 安装 |
| 移动渠道 | 微信 ClawBot 真机私聊 |
| 自动化回归 | `npm test`（`direct/*.test.mjs`） |

## 关键变更

| 变更 | 实现内容 | 主要代码入口 | 自动化验证 | 人工验收 | 合并提交 |
| --- | --- | --- | --- | --- | --- |
| PR #2 断线/重启恢复 | 持久化入站消息与待发通知；游标仅在能从本地状态恢复后前进；stock 与扩展 T3 两种恢复边界；审批、回答、停止在疑似已发出后不自动重发；拆分为 state/outbox/recovery 模块 | `direct/recovery.mjs`、`direct/outbox.mjs`、`direct/state.mjs`、`direct/state-store.mjs`、`direct/bridge.mjs` | `recovery` / `control-recovery` / `t3-recovery` 测试通过 | 断开并重启网关后会话与待处理通知恢复；同一事件重放两次只触发一次；通过 | `4ae0262` |
| PR #3 T3 Web 消息同步 | 将 T3 网页/桌面以用户身份发送的消息转发到微信，并在该轮结束时回传结果 | `direct/web-message-sync.mjs`、`direct/web-activity.mjs` | `web-message-sync` 测试通过 | T3 网页发消息后微信收到带线程/消息编号的转发与该轮结果；通过 | `4ae0262` |
| PR #4 受理与排队状态 | 受理回执与排队状态推送，区分受理、排队、执行与终态 | `direct/task-feedback.mjs`、`direct/thread-monitor.mjs` | `task-feedback` 测试通过 | 微信收到“已受理”与“排队中”，终态只通知一次；通过 | `4ae0262` |
| PR #1 macOS 与语音/权限 | macOS 支持；语音与同音指令；`/create`、`/effort`、`/permissions`；OAuth 授权上限；移植到模块化结构 | `direct/settings-commands.mjs`、`direct/voice.mjs`、`direct/phonetic.mjs`、`direct/authorize.mjs`、`direct/t3-mutations.mjs` | 全量离线回归 `npm test` 通过 | 真机语音/文字验证菜单、选项目与模型、新建会话、权限与思考量、审批、停止；通过 | `23d27aa` |
| PR #5 文档对齐 | 新增 PRD、命令表对齐、联调截图、direct 文档整理 | `docs/` | 命令表与 `direct/policy.mjs` 的 15 个命令一致 | 文档审阅通过 | `b607414` |

上述合并提交均已进入 `main`。
