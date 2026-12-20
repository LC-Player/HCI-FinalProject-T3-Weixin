# 微信直连 T3

本程序按[腾讯公布的微信后端协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)连接 ClawBot，再调用 T3。

## 本机运行

先复制 `config.example.json` 为 `config.json`，在其中登记项目别名及 T3 `projectId`，并登记已配置的 T3 Provider。`providers` 项的格式为 `{ "别名": { "id": "T3 Provider ID", "model": "模型 ID" } }`。创建线程前需用 `/provider` 选择一个别名。

```powershell
npm install --prefix project3\weixin-runtime --no-save --no-package-lock qrcode@1.5.4
if (!(Test-Path project3\direct\config.json)) { Copy-Item project3\direct\config.example.json project3\direct\config.json }
node project3\direct\weixin.mjs login
& .\project3\direct\start.ps1
```

绑定二维码保存在 `project3/data/bind-qr.svg`，用微信 ClawBot 扫码。登录凭证保存在被 Git 忽略的 `project3/data/account.json`。完成绑定后删除二维码图片。服务启动后在 ClawBot 私聊发送：

```text
/project demo
/provider opencode
/new 检查 README 中的拼写错误
/status
/send 请说明修改了哪些行
/stop
```

绑定时返回的 `ilink_user_id` 用于限制 T3 操作。来自其他微信身份的消息不会创建任务。`message_id` 在本地持久化并参与去重，重启后沿用保存的长轮询游标。网关按 T3 状态变化回传进度和最终回复。

执行 `& .\project3\direct\stop.ps1` 可停止后台网关。运行日志写在 `project3/data`，不会提交。

身份与消息去重的离线回归检查：

```powershell
node --test project3\direct\policy.test.mjs
```

