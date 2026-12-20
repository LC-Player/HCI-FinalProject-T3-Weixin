# macOS 配置验证

- 日期：2026-12-20
- 分支：`feat/macos-support`

## 环境

- macOS 26.3（arm64）
- Node.js v26.13.0
- T3 Code 0.1.17（Beta），`t3` CLI：`/Users/julius/.local/bin/t3`
- T3 MCP：`http://127.0.0.1:3773/mcp`
- 本机 T3 项目：1 个
- 项目锁定版本为 T3 Code 0.1.15；本次是 macOS 接入兼容性验证，正式验收仍需在 0.1.15 上重新确认。

## 已通过的检查

### T3 配置预检

```bash
node direct/weixin.mjs check
```

```text
T3 版本：t3 v0.1.17
T3 MCP：http://127.0.0.1:3773/mcp 连接成功
可用 Provider：Codex(1)、Antigravity(8)
T3 项目：1 个
微信：尚未绑定，请执行 node direct/weixin.mjs login
```

`check` 会实际调用 T3 CLI 签发会话令牌，并通过 MCP 读取 Provider 能力与项目列表；以上说明 macOS 配置和 T3 接入已经可用。本机 T3 当前将 OpenCode、Claude 等 Provider 标记为禁用；如果需要复现 Windows 验收中的 OpenCode/Claude 两条路由，需要先在 T3 中启用并配置它们。

### 离线回归

```bash
node --test direct/policy.test.mjs direct/bridge.test.mjs
```

结果：39 项通过，0 项失败（增加了一条 macOS 路径解析与项目别名匹配用例）。

### 启停脚本

- `bash -n direct/start.sh direct/stop.sh` 通过。
- 未绑定微信时执行 `./direct/start.sh`，脚本检测到进程退出、删除 PID 文件并输出 `微信桥接启动失败：请先执行 login 绑定微信`，启动失败路径正常。
- 随后执行 `./direct/stop.sh` 返回“微信桥接未运行”。

### 微信登录预检

执行 `node direct/weixin.mjs login` 可以正常请求登录二维码并生成 `data/bind-qr.svg`（SVG，3009 字节），随后终止了等待扫码的进程，未完成绑定、未写入 `data/account.json`。

## 尚未完成的真实联调

本机没有微信绑定凭证（`data/account.json` 不存在），因此还没有在 macOS 上完成真实手机收发、审批和停止流程。完整联调需要先运行 `node direct/weixin.mjs login` 并用微信 ClawBot 扫码；之后使用 `./direct/start.sh` 启动网关。具体步骤见 [运行说明](../direct/README.md)。
