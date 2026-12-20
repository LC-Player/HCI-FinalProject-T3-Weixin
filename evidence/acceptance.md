# 联调验收记录

环境：Windows 11，本机 T3 Code 0.1.15，Node.js 24.14.0，Git，微信 ClawBot 私聊。真实绑定账号保存在被 Git 忽略的 `data/account.json`，T3 访问令牌由 `t3 auth session issue` 临时签发。

## 真实微信联调

以下记录来自手机微信 ClawBot 私聊的实际收发，并与 T3 线程状态交叉核对。联调项目为 `C:\projects\Reya`。

| 场景 | 手机端结果 | T3 与工作区结果 |
| --- | --- | --- |
| 项目登记与选择 | `/project C:\projects\Reya` 返回“当前项目：Reya（C:\projects\Reya）”，提示发送任务或 `/new` | T3 登记并匹配项目 `Reya` |
| OpenCode 任务完成 | `/provider opencode opencode/deepseek-v4.1-flash-free` 后 `/new 读取 README.md，只回复它的标题，不要修改文件。` 返回线程 `b85df5`，最终回复 `# Reya` | 线程 `mcp:launch:b85df511953a66bb70875b256b3502c61fb3c6e90a14bb13bb8cc188e25542b4` 使用 `opencode / opencode/deepseek-v4.1-flash-free`，状态 `completed` |
| 普通消息直接续聊 | 在同一会话发送 `再回复一句：续聊成功` 与 `再回复一句：改动对比测试`，无需 `/send`；回复分别为“续聊成功”“改动对比测试” | 线程 `b85df5` 继续执行，最终状态 `completed` |
| 状态与会话列表 | `/status` 显示项目、模型、标题和 T3 链接；`/threads` 列出 `fc2e2f` 与 `b85df5`；`/use 2` 切回 `b85df5` 并显示其模型 | 会话历史全部保留 |
| Claude Provider 路由 | `/provider claude claude-haiku-5-5` 提示新会话生效、当前会话保持 OpenCode；`/new 读取 README.md，只回复它的第一行标题，不要修改文件。` 返回线程 `fc2e2f`，回复 `# Reya` | 线程 `fc2e2f` 使用 `claudeAgent / claude-haiku-5-5`，状态 `completed` |
| 命令任务完成与结果摘要 | Claude 线程 `ee0cf9` 执行 `node --version` 完成，回复 `v24.14.0`；完成回执显示命令执行数量与结果 | 线程活动项包含 `node --version` 输出 `v24.14.0`，状态 `completed` |
| 任务前已有改动不进入完成消息 | 只读取文件的续聊完成后只收到 Agent 最终回复，不包含 Reya 的 25 个未提交改动 | 工作区改动未变化 |
| `/changes` 任务改动归属 | 在 Reya 上执行 `/changes` 返回“本次任务改动：无。工作区另有 25 个任务前已有改动，发送 /changes all 查看。” | 与 `git status` 一致 |
| 审批与微信内批准 | OpenCode 线程 `5e728d` 执行 `node --version` 时推送“等待审批：1. 执行命令：node --version”；`/status` 显示等待审批事项；发送 `/approve all` 后返回“已批准会话 5e728d 的审批：执行命令：node --version”，线程执行完成并回复 `v24.14.0` | 线程 `mcp:launch:5e728d67fb179be5f22c909161af1700ab4f125e692fb4b573be7780505c27e1` 通过 T3 WebSocket 审批命令继续并完成 |
| 审批与微信内拒绝 | OpenCode 线程 `203e48` 等待审批后发送 `/reject`，返回“已拒绝会话 203e48 的审批：执行命令：node --version”，线程继续并结束，被拒绝命令记为失败 | 线程 `mcp:launch:203e4883e62242ea309f5b79460129167ee50380e16b701218dcea5fe4d6c9dc` 状态 `completed`，被拒绝命令未执行 |

## 离线回归

执行：

```powershell
node --test direct\policy.test.mjs direct\bridge.test.mjs
```

结果：38 项通过，0 项失败。覆盖内容：

- 未绑定身份拒绝、同一消息 ID 重放只处理一次、重启后沿用已处理消息与当前会话。
- 命令解析与多行任务原文保留、路径前缀解析、项目别名与根路径匹配、问题答案映射、审批参数解析、消息分块与输出截断。
- 首次消息通过本机路径登记项目并创建线程、普通消息直接续聊、同一项目连续新建会话保留历史、`/threads` 与 `/use` 切换。
- OpenCode 与 Claude 两种 Provider 的模型选择与线程创建参数。
- 提交任务不发送受理与执行中消息；简短续聊只返回一条最终回复；执行超过 30 秒只推送一次进度。
- 审批等待、完成结果、失败原因与重试提示的通知；新建会话后旧会话继续收到完成通知；同一线程续聊只汇报最新一轮。
- 等待提问时普通回复通过 `t3_pending_request respond` 提交且不发送额外确认；等待审批时普通消息被拦截并提示 `/approve`、`/reject`。
- 微信内 `/approve`、`/reject`、`/approve all` 提交审批决定并推动线程继续。
- `/stop` 在停止请求后返回 T3 实际终态且不重复通知。
- `/changes`、`/diff` 返回工作区改动与差异；任务前已有改动不进入任务改动列表。
