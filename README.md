# 微信控制 T3 Code

本项目通过微信 ClawBot 操作本机 T3 Code 线程。运行入口为[微信直连程序](direct/README.md)。

## 结构

```mermaid
flowchart LR
    W[微信 ClawBot] --> B[微信直连网关]
    B --> T[T3 Code 0.1.15]
    T --> P[已登记 Provider]
    T --> D[T3 桌面与 Web]
```

网关使用[腾讯公开的微信后端协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)收发消息，通过 T3 MCP 创建和停止线程，通过 T3 CLI 续聊和读取状态。T3 保留工作区、Provider 和审批控制。

## 启动

1. 阅读[运行说明](direct/README.md)，在 `direct/config.json` 登记项目和 Provider。
2. 执行 `node project3/direct/weixin.mjs login`，用微信 ClawBot 扫码绑定。
3. 执行 `& .\project3\direct\start.ps1`，在 ClawBot 私聊发送 `/project demo` 和 `/new <任务>`。

## 课程材料

- [产品与机制设计](docs/design.md)
- [实施任务](docs/tasks.md)
