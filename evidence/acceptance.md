# 联调验收记录

环境：Windows，本机 T3 Code 0.1.15，Node.js 24.14.0，微信 ClawBot 私聊。微信账号和 T3 凭证均保存在本机忽略提交的数据目录中。

| 场景 | 手机端结果 | T3 侧结果 |
| --- | --- | --- |
| 绑定与项目选择 | 扫码确认后，`/project demo` 返回“当前项目：demo” | 未创建线程 |
| 创建任务 | `/new 读取 README.md，只回复它的标题，不修改文件` 返回线程 ID | 线程 `mcp:7694ffdb-e872-493b-ba6c-e67d9c059504` 使用 `opencode/deepseek-v4.1-flash-free`，回复“T3 联调测试项目” |
| 同线程续聊 | `/send 再回复一句：续聊成功` 返回原线程 ID | 原线程 `runCount=2`，回复“续聊成功” |
| 停止运行 | `/new` 后立即 `/stop`，手机收到 `starting`，随后收到 `interrupted` | 线程 `mcp:launch:430c21b90b1ac7aaf6741717b0d6d6d1c32536a9d6d8e56e2a388f63f9c907a2` 状态为 `interrupted` |
| 网关重启恢复 | 重启后 `/status` 返回上次线程 ID 与 `interrupted` | T3 状态仍为 `interrupted` |
| 第二 Provider 路由 | `/provider claude` 后 `/new` 返回新线程，并收到完成结果 | 线程 `mcp:launch:8a9787e902723f5ca44fcdeb654ed9834c3138a214ceb06229ac095d7ce93250` 使用 `claudeAgent / claude-haiku-5-5`，回复“# T3 联调测试项目” |

以上结果由手机端实际回执和 T3 `thread show --json` 交叉核对。续聊测试与停止测试使用独立线程。

离线回归：`node --test project3/direct/policy.test.mjs` 通过 2 项，覆盖未绑定身份拒绝和同一消息 ID 在重启后重放的拒绝。
