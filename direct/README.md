# 微信直连 T3

本程序按[腾讯公布的微信后端协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)连接 ClawBot，通过 T3 的外部 MCP 与主机 CLI 操作本机 T3 Code 0.1.15 的项目和线程。

## 运行条件

- Windows、Node.js 22+（微信审批通道使用内置 WebSocket）。
- 本机 T3 Code 0.1.15 已运行，MCP 地址为 `http://127.0.0.1:3773/mcp`。
- 审批可在微信内直接处理；T3 线程链接保留在受理回执与 `/status` 中，需要时可在 T3 网页或桌面查看完整会话。

## 配置与启动

复制 `config.example.json` 为 `config.json`，填写 `t3Executable` 和 `t3McpUrl`：

```json
{
  "t3Executable": "C:\\Users\\YOURNAME\\.t3\\runtime\\versions\\0.1.15\\t3.exe",
  "t3McpUrl": "http://127.0.0.1:3773/mcp"
}
```

```powershell
npm install --prefix weixin-runtime --no-save --no-package-lock qrcode@1.5.4
if (!(Test-Path direct\config.json)) { Copy-Item direct\config.example.json direct\config.json }
node direct\weixin.mjs login
& .\direct\start.ps1
```

绑定二维码保存在 `data/bind-qr.svg`，在 login 等待期间（最长 8 分钟）用微信扫码；要求 PIN 校验时请使用官方插件绑定。登录凭证保存在被 Git 忽略的 `data/account.json`。`start.ps1` 会在启动后确认进程仍在运行，失败时输出错误日志。执行 `& .\direct\stop.ps1` 停止后台网关，运行日志位于 `data`。

## 微信操作

应用配置不保存项目清单。微信私聊维护一份会话状态：当前项目、每个项目最近使用的会话、会话历史与所选模型。

| 发送内容 | 行为 |
| --- | --- |
| `C:\projects\Reya 修复登录校验` | 首次消息以本机路径开头时，在 T3 查找或登记该项目并创建会话 |
| 普通消息 | 有当前会话时原样续聊当前会话；当前项目没有会话时创建新会话 |
| `/project [名称或路径]` | 查看 T3 项目；按项目名称、目录名或路径选择项目，路径未登记时自动添加到 T3 |
| `/new [任务]` | 在当前项目开始新会话；不带任务时等待下一条消息作为任务内容 |
| `/threads` | 列出当前项目最近的会话 |
| `/use <序号或编号>` | 切换当前会话，例如 `/use 2` 或 `/use 8a9787` |
| `/provider [名称] [模型]` | 查看或选择 T3 已配置的 Provider 与模型，例如 `/provider claude claude-haiku-5-5`、`/provider opencode deepseek-v4.1-flash-free` |
| `/status` | 查看当前会话状态、模型、最近步骤和 T3 链接 |
| `/approve [序号\|all]` | 批准当前会话的等待审批项；只有一项时可省略序号 |
| `/reject [序号] [原因]` | 拒绝当前会话的等待审批项；单条审批时可直接附原因 |
| `/stop` | 停止当前运行中的任务，返回 T3 实际状态 |
| `/changes [all]` | 查看本次任务改动文件与行数统计；`all` 列出工作区全部未提交改动 |
| `/diff <序号或路径> [页码]` | 查看具体文件的 Git 差异，长差异按页返回 |
| `/help` | 查看命令说明 |

任务与续聊内容按微信原文传给 T3，保留换行、缩进与空白。消息长度限制为 1 至 20000 字。多行任务可以先发送 `/new`，再把完整内容作为下一条消息发送。

### 消息与进度

- 普通消息与 `/new <任务>` 提交后不发送受理、执行回执，直接等待结果。简短对话没有命令执行和文件改动时，只发送 Agent 的最终回复。
- 任务包含命令执行或文件改动时，同一条完成消息附命令数量与结果、本次任务改动文件以及最终回复。
- 线程执行超过 30 秒仍未结束时推送一次进度；等待回答、等待审批、失败与停止会立即推送。
- 等待回答时，直接回复微信消息即可提交答案；多个问题按顺序每行回答一个，提交后不发送额外确认。
- 新会话以 `approval-required` 权限运行。Agent 请求编辑文件或执行命令时，微信推送审批事项清单，直接回复 `/approve [序号|all]` 或 `/reject [序号] [原因]`，网关通过 T3 审批通道提交决定。审批后不再推送“继续执行中”，任务结束时直接给出结果。
- 任务前工作区已有的未提交改动不计入本次改动。失败时给出原因与重试方式。
- 同一项目新建会话不会覆盖旧会话；旧会话继续被跟踪并在结束时推送结果，后台旧会话的简短回复会带会话编号。

## Reconnect recovery

The gateway resumes accepted WeChat messages and pending notifications from `data/direct-state.json`. Keep this file with the account data when restarting the gateway. If a launch or send on original T3 has an unknown outcome after the original bearer is unavailable, use `/status` to find the pending operation and verify it in T3 before sending a replacement. The gateway retains the original request identity. Approval, answer, and stop operations with an unknown outcome also require verification in T3.

For the extended T3 fork, opt in by adding `"t3McpIntegrationId": "weixin-bridge"` to `direct/config.json`. Choose a stable integration ID for this gateway and keep it across restarts. The gateway uses the local T3 executable to issue the integration bearer and checks request lookup before submitting an extended launch or send. Use the same T3 home as the host serving the configured MCP URL. Ordinary project, read, and control operations continue to use the existing T3 interfaces.

After a disconnect, a WeChat notification may repeat if WeChat accepted it and the gateway lost the confirmation. Each retry preserves the same client identifier for that text chunk.

See the [direct gateway architecture](../docs/direct/).

审批通过 T3 本机 HTTP 线程快照读取待处理请求编号，再通过 T3 WebSocket `orchestration.dispatchCommand` 提交 `runtime-request.respond`；两种调用都使用 `t3 auth session issue` 签发的短期令牌。

## 测试

离线回归覆盖消息授权与去重、命令与路径解析、多行消息保留、Provider 路由、简短续聊只返回最终回复、长任务进度、微信审批与拒绝、提问回答、停止竞态、工作区改动与差异、任务改动归属、重启恢复等场景：

```powershell
node --test direct\policy.test.mjs direct\bridge.test.mjs
```

真实微信联调记录见[验收记录](../evidence/acceptance.md)。

## 排错

- `操作失败：无法连接 T3 MCP`：确认 T3 已启动且 `t3McpUrl` 正确。
- `操作失败：T3 MCP HTTP 401`：确认 `t3Executable` 指向可执行且已登录的 T3 0.1.15。
- `处理微信审批需要 Node.js 22 及以上版本`：升级运行网关的 Node.js。
- `/changes` 返回“不是 Git 仓库”：改动与差异查询依赖 Git 工作区。
- 启动脚本输出“微信桥接启动失败”：查看终端打印的 `data/bridge.stderr.log` 末尾内容。
