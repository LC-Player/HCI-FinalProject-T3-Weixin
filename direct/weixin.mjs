import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { inboundMessageId } from "./policy.mjs";

const require = createRequire(import.meta.url);
const qrcode = require("../weixin-runtime/node_modules/qrcode");
const here = dirname(new URL(import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, ""));
const config = JSON.parse(await readFile(join(here, "config.json"), "utf8"));
const dataDir = join(here, "../data");
const accountPath = join(dataDir, "account.json");
const statePath = join(dataDir, "direct-state.json");
const apiRoot = "https://ilinkai.weixin.qq.com";
const clientVersion = "132106";
const channelVersion = "2.4.10";
const baseInfo = { channel_version: channelVersion, bot_agent: "T3Bridge/0.1.0" };

async function save(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(temporary, path);
}

async function load(path, fallback) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return fallback; throw error; }
}

function headers(authToken) {
  return {
    "content-type": "application/json",
    "AuthorizationType": "ilink_bot_token",
    "X-WECHAT-UIN": Buffer.from(String(randomBytes(4).readUInt32BE())).toString("base64"),
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": clientVersion,
    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
  };
}

async function post(baseUrl, path, payload, token, timeoutMs = 15_000) {
  const response = await fetch(new URL(path, baseUrl), {
    method: "POST", headers: headers(token), body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`微信接口 HTTP ${response.status}`);
  const result = await response.json();
  if (result.ret !== undefined && result.ret !== 0) throw new Error(`微信接口错误 ${result.errcode ?? result.ret}`);
  return result;
}

async function t3(args) {
  return await new Promise((resolveRun, reject) => {
    const child = spawn(config.t3Executable, args, { shell: false, windowsHide: true });
    let output = "", errorOutput = "";
    const timer = setTimeout(() => child.kill(), 30_000);
    child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { errorOutput += chunk; });
    child.on("error", reject);
    child.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error((errorOutput || output).trim().slice(0, 300)));
      else resolveRun(output.trim());
    });
  });
}

async function t3Json(args) { return JSON.parse(await t3([...args, "--json"])); }

async function mcpCall(name, args) {
  const token = await t3(["auth", "session", "issue", "--subject", "mcp-client", "--scope", "orchestration:read", "--scope", "orchestration:operate", "--ttl", "5m", "--token-only"]);
  let sessionId;
  async function request(id, method, params) {
    const response = await fetch(config.t3McpUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`T3 MCP HTTP ${response.status}`);
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    const raw = await response.text();
    const body = response.headers.get("content-type")?.includes("text/event-stream")
      ? raw.split("\n").find(line => line.startsWith("data: "))?.slice(6) : raw;
    const result = JSON.parse(body);
    if (result.error || result.result?.isError) {
      const detail = result.result?.content?.find(item => item.type === "text")?.text;
      throw new Error(result.error?.message ?? detail ?? `T3 拒绝 ${name}`);
    }
    return result.result?.structuredContent ?? JSON.parse(result.result?.content?.find(item => item.type === "text")?.text ?? "{}");
  }
  await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "weixin-t3", version: "0.1.0" } });
  return await request(2, "tools/call", { name, arguments: args });
}

async function login() {
  const qr = await post(apiRoot, "/ilink/bot/get_bot_qrcode?bot_type=3", { local_token_list: [] });
  if (!qr.qrcode || !qr.qrcode_img_content) throw new Error("微信未返回绑定二维码");
  await mkdir(dataDir, { recursive: true });
  const imagePath = join(dataDir, "bind-qr.svg");
  await qrcode.toFile(imagePath, qr.qrcode_img_content, { type: "svg", width: 360 });
  console.log(`请用微信 ClawBot 扫描 ${imagePath} 中的二维码`);
  const deadline = Date.now() + 480_000;
  let host = apiRoot;
  while (Date.now() < deadline) {
    const url = new URL("/ilink/bot/get_qrcode_status", host);
    url.searchParams.set("qrcode", qr.qrcode);
    let response;
    try {
      response = await fetch(url, { headers: { "iLink-App-Id": "bot", "iLink-App-ClientVersion": clientVersion }, signal: AbortSignal.timeout(45_000) });
    } catch (error) {
      if (error.name === "TimeoutError") continue;
      throw error;
    }
    if (!response.ok) throw new Error(`微信绑定 HTTP ${response.status}`);
    const result = await response.json();
    if (result.status === "confirmed") {
      if (!result.bot_token || !result.ilink_user_id) throw new Error("微信绑定响应缺少身份或令牌");
      await save(accountPath, { botToken: result.bot_token, ownerId: result.ilink_user_id, botId: result.ilink_bot_id, baseUrl: result.baseurl ?? apiRoot });
      console.log("微信已绑定。可运行 node weixin.mjs serve。生成的二维码文件请在使用后删除。");
      return;
    }
    if (result.status === "scaned_but_redirect" && result.redirect_host) host = `https://${result.redirect_host}`;
    if (result.status?.includes("need_verifycode")) throw new Error("手机要求 PIN 校验；此版本绑定流程尚未支持，请使用官方插件绑定");
    if (result.status === "expired") throw new Error("二维码过期，请重新运行 login");
    await new Promise(resolveSleep => setTimeout(resolveSleep, 1000));
  }
  throw new Error("微信绑定超时");
}

function textOf(message) {
  return (message.item_list ?? []).filter(item => item.type === 1).map(item => item.text_item?.text ?? "").join("\n").trim();
}

async function serve() {
  const account = await load(accountPath, null);
  if (!account) throw new Error("请先执行 login 绑定微信");
  const state = await load(statePath, { cursor: "", seen: [], selections: {}, threads: {} });
  const seen = new Set(state.seen);
  const send = async (recipient, contextToken, message) => {
    const result = await post(account.baseUrl, "/ilink/bot/sendmessage", {
      msg: { from_user_id: "", to_user_id: recipient, client_id: randomUUID(), message_type: 2, message_state: 2,
        context_token: contextToken, item_list: [{ type: 1, text_item: { text: message.slice(0, 1500) } }] },
      base_info: baseInfo,
    }, account.botToken);
    if (!result.message_id) throw new Error("微信未确认消息送达");
  };
  const handle = async (message) => {
    const sender = message.from_user_id;
    const id = inboundMessageId(message, account.ownerId, seen);
    if (!id) return;
    seen.add(id);
    state.seen = [...seen].slice(-10_000);
    await save(statePath, state);
    const text = textOf(message);
    const [command, ...rest] = text.split(/\s+/);
    const selection = state.selections[sender] ?? {};
    const threadKey = `${sender}:${selection.project ?? ""}`;
    const current = state.threads[threadKey];
    let reply;
    try {
      if (command === "/project") {
        if (!Object.hasOwn(config.projects, rest[0])) throw new Error(`可选项目：${Object.keys(config.projects).join("、")}`);
        selection.project = rest[0]; state.selections[sender] = selection;
        reply = `当前项目：${selection.project}`;
      } else if (command === "/provider") {
        if (!Object.hasOwn(config.providers, rest[0])) throw new Error(`可选 Provider：${Object.keys(config.providers).join("、")}`);
        selection.provider = rest[0]; state.selections[sender] = selection;
        reply = `当前 Provider：${selection.provider}`;
      } else if (command === "/new") {
        if (!selection.project) throw new Error("请先用 /project 选择项目");
        const task = rest.join(" ");
        if (!task || task.length > 4000) throw new Error("任务内容须为 1 至 4000 字");
        const projectId = config.projects[selection.project].id;
        if (!projectId) throw new Error("项目配置缺少 T3 projectId");
        const provider = config.providers[selection.provider];
        if (!provider) throw new Error("请先用 /provider 选择 Provider");
        const result = await mcpCall("t3_thread_launch", {
          projectId, title: task.slice(0, 80), message: task,
          modelSelection: { instanceId: provider.id, model: provider.model },
          runtimeMode: "approval-required", clientRequestId: id,
        });
        const threadId = result.threadId;
        if (!threadId) throw new Error("T3 未返回线程 ID");
        state.threads[threadKey] = { threadId, status: "pending", recipient: sender, contextToken: message.context_token };
        reply = `已创建 T3 线程 ${threadId}${result.link ?? result.thread?.link ? `\n${result.link ?? result.thread?.link}` : ""}`;
      } else if (command === "/send") {
        if (!current) throw new Error("当前项目没有线程");
        await t3Json(["thread", "send", current.threadId, rest.join(" ")]);
        current.status = "pending";
        current.contextToken = message.context_token;
        reply = `已发送到线程 ${current.threadId}`;
      } else if (command === "/status") {
        if (!current) throw new Error("当前项目没有线程");
        const result = await t3Json(["thread", "show", current.threadId]);
        reply = `线程 ${current.threadId}：${result.status ?? result.thread?.status ?? "状态未知"}${result.link ? `\n${result.link}` : ""}`;
      } else if (command === "/stop") {
        if (!current) throw new Error("当前项目没有线程");
        await mcpCall("t3_thread_interrupt", { threadId: current.threadId, stop: true, clientRequestId: id });
        const result = await t3Json(["thread", "show", current.threadId]);
        current.status = result.thread?.status ?? "stopping";
        reply = `线程 ${current.threadId}：${result.status ?? result.thread?.status ?? "已请求停止"}`;
      } else {
        reply = "命令：/project <别名>、/provider <别名>、/new <任务>、/send <消息>、/status、/stop";
      }
    } catch (error) { reply = `操作失败：${error.message}`; }
    await save(statePath, state);
    await send(sender, message.context_token, reply);
  };

  await post(account.baseUrl, "/ilink/bot/msg/notifystart", { base_info: baseInfo }, account.botToken);
  console.log("微信桥接已启动");
  const notifyChanges = async () => {
    for (const current of Object.values(state.threads)) {
      if (!current.recipient || !current.contextToken) continue;
      const result = await t3Json(["thread", "show", current.threadId]);
      const nextStatus = result.thread?.status;
      if (!nextStatus || nextStatus === current.status) continue;
      const answer = (result.messages ?? []).filter(item => item.role === "assistant").at(-1)?.text;
      const summary = ["completed", "failed", "interrupted", "cancelled"].includes(nextStatus) && answer
        ? `\n${String(answer).slice(0, 1000)}` : "";
      await send(current.recipient, current.contextToken, `线程 ${current.threadId}：${nextStatus}${summary}`);
      current.status = nextStatus;
      await save(statePath, state);
    }
  };
  while (true) {
    try {
      const batch = await post(account.baseUrl, "/ilink/bot/getupdates", { get_updates_buf: state.cursor, base_info: baseInfo }, account.botToken, 50_000);
      for (const message of batch.msgs ?? []) await handle(message);
      if (batch.get_updates_buf) { state.cursor = batch.get_updates_buf; await save(statePath, state); }
      await notifyChanges();
    } catch (error) {
      console.error(`微信长轮询失败：${error.message}`);
      await new Promise(resolveSleep => setTimeout(resolveSleep, 3000));
    }
  }
}

if (process.argv[2] === "login") await login();
else if (process.argv[2] === "serve") await serve();
else console.log("用法：node weixin.mjs login|serve");
