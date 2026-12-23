# 微信直连 T3

本程序按[腾讯公布的微信后端协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)连接 ClawBot，通过 T3 的外部 MCP 与主机 CLI 操作本机 T3 Code 0.1.15 的项目和线程。

## 语音操作

启动后，在已绑定的微信私聊里说“菜单”。每句话单独发送，等机器人回复后再继续。以下编号仅为示例，以实际列表为准。

首次登记项目时，说“新建项目”或发送 `/create`。两分钟内手动输入或粘贴电脑上已有目录的绝对路径（可包含空格）。登记成功后自动切换，已登记的项目会直接复用。不会创建文件夹或启动任务。

1. 说“选择项目”，看到列表后说“选第二个”。
2. 说“设置模型”，先说“选第一个”选择 Provider，再从模型列表中说“选第二个”。选择后立即更新当前会话，并作为新会话默认模型。
3. 说“新建会话”，收到提示后口述任务。也可以直接说“新建会话，检查登录流程”。如果尚未选项目，选择项目后就会启动这条任务。
4. 收到审批通知后，核对当前会话和操作。说“批准第一项”或“拒绝第一项”，检查回显后说“确认批准”或“确认拒绝”。只有一项时可以省略编号。看不清操作时说“取消”，到 T3 查看详情。

5. 说“终止当前会话”可停止当前运行的任务，保留历史记录。也能识别“中止当前绘画”等转写。新建时可说“新建会话，检查测试”，即使识别为“新建绘画，检查测试”也可用。任务正文保持原样。

模型和权限切换都沿用当前线程，保留历史记录。已开始的工具调用不会回退或重跑。若 T3 因任务忙碌而拒绝切换，请等任务结束后重试。桥接不会自动中断任务。

### 设置模型思考量

说或发送“设置思考量”查看当前档位和可选值。两分钟内回复“选第三个”或直接说档位名称，例如“高”。也可以一步说“把模型思考量设置为高”，或发送 `/effort high`。用 `/effort default` 选择模型公布的默认档位。

可用档位由当前模型提供。已有会话会直接更新配置，其他模型选项保持不变。服务商与模型相同的新会话会沿用已保存的档位。已经开始的推理不会重新执行。

### 同音指令识别

语音转写和文字输入共用本地拼音匹配。比如“心建橡木”可打开“新建项目”，“设置模形”可打开模型选择。匹配忽略声调，要求音节逐一相同。原词优先，多个不同操作同音时不猜测。

在 `voice.mjs` 的指令词表中加入标准说法即可复用 `phonetic.mjs`。新建会话只检查开头，口述任务时可在指令后停顿，例如“新建绘画，检查绘画工具”。审批、权限确认词和序号不进行同音替换。

### 授权微信桥接访问 T3

在运行 T3 的电脑上执行 `node direct/weixin.mjs authorize`，用本机浏览器打开输出的链接，在 T3 中核对 Weixin T3 Bridge 并选择要授予的权限。链接等待 30 分钟。完全访问可能允许绑定的微信账号无需逐次确认就能发起命令和文件修改。

授权完成后，运行 `node direct/weixin.mjs check` 查看 MCP 权限上限。桥接自动读取新授权，菜单只提供当前授权和模型供应商同时支持的权限。若会话超过上限，可重新授权或改回“需要审批”，再重发消息。

授权文件 `data/t3-grant.json` 绑定本机 MCP 地址和微信账号，含敏感令牌，请勿分享。需要撤销时在 T3 中撤销客户端授权，并删除本地授权文件。授权过期后可重新运行授权命令。

### 设置工具调用权限

选择项目和服务商后，说或发送“设置工具调用权限”，按列表回复“选第一个”等。可选模式包括需要审批、自动接受编辑、自动模式、完全访问，以服务商支持的选项为准。放宽权限前需要在一分钟内复述提示中的确认词，例如“确认完全访问”。可以说“取消”退出。

设置按项目和服务商保存，重启后保留。确认后立即更新当前会话，并用于该项目和服务商的新会话。切换模型时保留当前会话权限。完全访问可能允许直接修改文件或执行命令。恢复默认时重新打开菜单，选择“需要审批”。

选择列表两分钟有效，审批确认一分钟有效。说“取消”可退出选择、确认或等待新任务的状态，不会停止已启动的任务。中文控制短语也适用于文本，原斜杠命令仍可用。

机器人以文字回复。语音消息依赖[腾讯协议中的可选转写字段](https://github.com/Tencent/openclaw-weixin/blob/main/src/api/types.ts) `voice_item.text`。没有转写时请用输入法听写后发送文字。程序不下载语音或调用额外的识别服务。

## 运行条件

- Windows 或 macOS、Node.js 22+（微信审批通道使用内置 WebSocket）。
- 本机 T3 Code 已运行；项目锁定版本为 0.1.15，macOS 兼容性预检使用 0.1.17。MCP 地址默认为 `http://127.0.0.1:3773/mcp`，可用 `t3 mcp url` 确认。
- 本机已安装 `t3` CLI：macOS 用 `command -v t3` 确认路径，Windows 配置示例使用安装目录下的 `t3.exe`。
- 审批可在微信内直接处理；T3 线程链接保留在受理回执与 `/status` 中，需要时可在 T3 网页或桌面查看完整会话。

## 配置与启动

Windows 从 `config.example.json` 复制为 `config.json`，macOS 从 `config.macos.example.json` 复制，然后填写 `t3Executable` 和 `t3McpUrl`。

Windows：

```json
{
  "t3Executable": "C:\\Users\\YOURNAME\\.t3\\runtime\\versions\\0.1.15\\t3.exe",
  "t3McpUrl": "http://127.0.0.1:3773/mcp"
}
```

macOS：

```json
{
  "t3Executable": "/Users/YOURNAME/.local/bin/t3",
  "t3McpUrl": "http://127.0.0.1:3773/mcp"
}
```

两个平台都先安装二维码和本地拼音依赖并运行配置检查，再扫码绑定：

```bash
npm install --prefix weixin-runtime --no-save --no-package-lock qrcode@1.5.4 pinyin-pro@3.29.5
node direct/weixin.mjs check
node direct/weixin.mjs login
```

Windows 启动与停止：

```powershell
& .\direct\start.ps1
& .\direct\stop.ps1
```

macOS 启动与停止：

```bash
chmod +x direct/start.sh direct/stop.sh
./direct/start.sh
./direct/stop.sh
```

`check` 会验证 T3 CLI、MCP 授权、Provider/项目读取，并提示微信是否已绑定。绑定二维码保存在 `data/bind-qr.svg`，在 login 等待期间（最长 8 分钟）用微信扫码；要求 PIN 校验时请使用官方插件绑定。登录凭证保存在被 Git 忽略的 `data/account.json`。启动脚本会在启动后确认进程仍在运行，失败时输出错误日志；运行日志位于 `data`。

## 微信操作

应用配置不保存项目清单。微信私聊维护一份会话状态：当前项目、每个项目最近使用的会话、会话历史与所选模型。

| 发送内容 | 行为 |
| --- | --- |
| `C:\projects\Reya 修复登录校验` | 首次消息以本机路径开头时，在 T3 查找或登记该项目并创建会话 |
| 普通消息 | 有当前会话时原样续聊当前会话；当前项目没有会话时创建新会话 |
| `/create` | 等待手动输入目录路径，登记并切换项目 |
| `/project [名称或路径]` | 查看 T3 项目；按项目名称、目录名或路径选择项目，路径未登记时自动添加到 T3 |
| `/new [任务]` | 在当前项目开始新会话；不带任务时等待下一条消息作为任务内容 |
| `/threads` | 列出当前项目最近的会话 |
| `/use <序号或编号>` | 切换当前会话，例如 `/use 2` 或 `/use 8a9787` |
| `/provider [名称] [模型]` | 查看或选择 T3 已配置的 Provider 与模型，例如 `/provider claude claude-haiku-5-5`、`/provider opencode deepseek-v4.1-flash-free` |
| `/status` | 查看当前会话状态、模型、最近步骤和 T3 链接 |
| `/approve [序号\|all]` | 批准当前会话的等待审批项；只有一项时可省略序号 |
| `/reject [序号] [原因]` | 拒绝当前会话的等待审批项；单条审批时可直接附原因 |
| `/effort [档位]` | 查看或设置当前模型的思考量，例如 `/effort high`、`/effort 高` |
| `/permissions` | 设置工具调用权限，立即更新当前会话，并保存新会话默认值 |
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
- 新会话默认以 `approval-required` 权限运行。Agent 请求编辑文件或执行命令时，微信推送审批事项清单，直接回复 `/approve [序号|all]` 或 `/reject [序号] [原因]`，网关通过 T3 审批通道提交决定。审批后不再推送“继续执行中”，任务结束时直接给出结果。
- 任务前工作区已有的未提交改动不计入本次改动。失败时给出原因与重试方式。
- 同一项目新建会话不会覆盖旧会话；旧会话继续被跟踪并在结束时推送结果，后台旧会话的简短回复会带会话编号。

## 授权、去重与恢复

绑定时返回的 `ilink_user_id` 作为唯一授权身份，其他微信身份的消息不会触发 T3 操作。`message_id` 与长轮询游标保存在 `data/direct-state.json`，重启后沿用；T3 创建与发送请求携带由消息 ID 生成的 `clientRequestId`。网关重启后会对未结束的会话重新查询 T3 状态并恢复通知。

审批通过 T3 本机 HTTP 线程快照读取待处理请求编号，再通过 T3 WebSocket `orchestration.dispatchCommand` 提交 `runtime-request.respond`；两种调用都使用 `t3 auth session issue` 签发的短期令牌。

## 测试

离线回归覆盖消息授权与去重、命令与路径解析、多行消息保留、Provider 路由、简短续聊只返回最终回复、长任务进度、微信审批与拒绝、提问回答、停止竞态、工作区改动与差异、任务改动归属、重启恢复等场景：

Windows PowerShell：

```powershell
node --test direct\policy.test.mjs direct\bridge.test.mjs direct\voice.test.mjs
```

macOS：

```bash
node --test direct/policy.test.mjs direct/bridge.test.mjs direct/voice.test.mjs
```

真实微信联调记录见[验收记录](../evidence/acceptance.md)，macOS 配置预检见 [macOS 配置验证](../evidence/macos-setup.md)。

## 排错

- `操作失败：无法连接 T3 MCP`：确认 T3 已启动且 `t3McpUrl` 正确。
- `操作失败：T3 MCP HTTP 401`：确认 `t3Executable` 指向可执行且已登录的 T3 0.1.15。
- `处理微信审批需要 Node.js 22 及以上版本`：升级运行网关的 Node.js。
- `/changes` 返回“不是 Git 仓库”：改动与差异查询依赖 Git 工作区。
- 启动脚本输出“微信桥接启动失败”：查看终端打印的 `data/bridge.stderr.log` 末尾内容。
- 启动脚本提示缺少 `direct/config.json`：Windows 复制 `direct/config.example.json`，macOS 复制 `direct/config.macos.example.json`。
- macOS 上找不到 `t3`：用 `command -v t3` 找到可执行文件绝对路径，写入 `t3Executable`。
