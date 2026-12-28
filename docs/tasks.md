# 实施任务

| 任务包 | 目标 | 代码入口 | 依赖 | 预期改动 | 验证命令 | 完成条件 |
| --- | --- | --- | --- | --- | --- | --- |
| T1 锁定 T3 接口 | 确认 T3 0.1.15 的项目、线程、事件、待处理请求与中断接口 | `direct/t3.mjs` | 本机 T3 已运行 | MCP 会话复用、令牌刷新、`t3 thread` 与 `t3 project` 封装 | 使用真实 T3 启动线程并执行 `t3_thread_read`、`t3_thread_interrupt`、`t3_pending_request` | 调用返回线程 ID、状态、活动项结构与待处理请求列表 |
| T2 微信渠道适配 | 扫码绑定、长轮询收发、消息分块发送与上下文持久化 | `direct/weixin.mjs` | 微信 ClawBot 绑定、`qrcode@1.5.4` | 独立消息循环与线程轮询循环；失败重启与日志 | 真实微信扫码绑定，私聊收发消息 | 手机消息进入桥接，回执可送达同一私聊 |
| T3 权限与状态模型 | 仅授权身份可用；消息去重；会话和线程持久化；重启恢复 | `direct/policy.mjs`、`direct/bridge.mjs` | T2 | `inboundMessageId`、游标与 `message_id` 持久化、按 `threadId` 保存会话与通知进度 | `node --test direct\policy.test.mjs` | 未绑定身份被拒绝；重放消息只处理一次；重启沿用状态 |
| T4 项目与会话路由 | 运行时解析或登记项目；普通消息续聊；`/new`、`/threads`、`/use`、`/provider` | `direct/bridge.mjs`、`direct/t3.mjs` | T1、T3 | 路径解析、别名匹配、项目登记、会话切换、Provider 目录查询与模型选择 | `node --test direct\bridge.test.mjs`；真实 T3 路径与 Provider 联调 | 多行任务原文传入 T3；连续新建会话保留历史；两种 Provider 均能创建线程 |
| T5 事件与工作区反馈 | 推送执行、审批、提问、终态；在微信内处理审批并查看实际改动与差异 | `direct/bridge.mjs`、`direct/workspace.mjs`、`direct/t3.mjs` | T1、T4 | 增量读取活动项、阶段通知、审批请求读取与 WebSocket 决定提交、问题回答、Git 状态与差异、任务改动基线、终态摘要 | `node --test direct\policy.test.mjs direct\bridge.test.mjs`；真实微信审批与提问联调 | 手机上能看到等待事项并回复提问；`/approve`、`/reject` 在微信内生效；终态包含回复、命令结果与本次改动；`/diff` 与 Git 结果一致 |
| T6 启动与交付 | 启动失败可见；运行与设计文档、验收记录完整 | `direct/start.ps1`、`direct/start.sh`、`docs/setup.md`、`docs\design.md`、`README.md` | T2–T5 | 配置检查、进程存活检查、错误日志输出；Windows 与 macOS 启停脚本；文档更新 | `& .\direct\start.ps1`、`& .\direct\stop.ps1`、`./direct/start.sh`、`./direct/stop.sh` | 启动脚本在进程退出时返回失败并打印错误；两种平台后台网关可启动并停止 |

运行依赖：Windows 或 macOS、Node.js 22+、T3 Code 0.1.15（`pingdotgg/t3code` `v0.1.15`，上游提交 `4a68c84103da3859d8b363a009216590b1b795ed`；macOS 兼容性预检使用 0.1.17）、Git；微信发送依赖根目录 `package.json` 中的 `qrcode@1.5.4`。微信登录凭证、长轮询游标和线程记录保存在被 Git 忽略的 `data` 目录，`direct/config.json` 只保存本机 T3 路径与 MCP 地址。
