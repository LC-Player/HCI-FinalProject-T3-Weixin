import { randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { authorize } from "./authorize.mjs";
import { Bridge, normalizeState } from "./bridge.mjs";
import { splitMessage } from "./policy.mjs";
import { createT3 } from "./t3.mjs";
import { createWorkspace } from "./workspace.mjs";

const require = createRequire(import.meta.url);
const qrcode = require("../weixin-runtime/node_modules/qrcode");
const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "../data");
const accountPath = join(dataDir, "account.json");
const statePath = join(dataDir, "direct-state.json");
const apiRoot = "https://ilinkai.weixin.qq.com";
const clientVersion = "132106";
const channelVersion = "2.4.10";
const baseInfo = { channel_version: channelVersion, bot_agent: "T3Bridge/0.2.0" };

async function saveFile(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(temporary, path);
}

async function load(path, fallback) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return fallback; throw error; }
}

async function loadConfig() {
  let config;
  try {
    config = JSON.parse(await readFile(join(here, "config.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error("缺少 direct/config.json，请从 direct/config.macos.example.json（macOS）或 direct/config.example.json（Windows）复制后填写");
    }
    throw new Error(`direct/config.json 解析失败：${error.message}`);
  }
  if (!config.t3Executable || !config.t3McpUrl) throw new Error("direct/config.json 需要填写 t3Executable 和 t3McpUrl");
  return config;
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
      await saveFile(accountPath, { botToken: result.bot_token, ownerId: result.ilink_user_id, botId: result.ilink_bot_id, baseUrl: result.baseurl ?? apiRoot });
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

const grantPath = join(dataDir, "t3-grant.json");

async function bridgeClient(config) {
  const ownerId = (await load(accountPath, null))?.ownerId;
  return createT3({
    executable: config.t3Executable, mcpUrl: config.t3McpUrl,
    readGrant: async () => {
      const grant = await load(grantPath, null);
      if (!ownerId || grant?.ownerId !== ownerId || grant.mcpUrl !== config.t3McpUrl) return "";
      if (grant.expiresAt && grant.expiresAt <= Date.now()) return "";
      return grant.token;
    },
  });
}

async function authorizeBridge() {
  const { t3Executable: executable, t3McpUrl: mcpUrl } = await loadConfig();
  const ownerId = (await load(accountPath, null))?.ownerId;
  if (!ownerId) throw new Error("请先绑定微信");
  const link = await authorize(mcpUrl, async (token, ttl) => {
    const client = createT3({ executable, mcpUrl, readGrant: async () => token });
    const { runtimeMode } = await client.capabilities();
    if (!runtimeMode) throw new Error("未取得 T3 运行权限");
    await saveFile(grantPath, { ownerId, mcpUrl, token, expiresAt: ttl ? Date.now() + ttl * 1000 : null });
    return runtimeMode;
  });
  console.log(link);
}

async function check() {
  const config = await loadConfig();
  const t3 = await bridgeClient(config);
  const version = await t3.version();
  const capabilities = await t3.capabilities();
  const projects = await t3.projectList();
  const account = await load(accountPath, null);
  const providers = (capabilities.providers ?? [])
    .filter(provider => (provider.models?.length ?? 0) > 0 &&
      !(provider.constraints ?? []).some(constraint => /disabled/i.test(String(constraint))))
    .map(provider => `${provider.displayName ?? provider.providerInstanceId}(${provider.models.length})`);
  console.log(`MCP 权限上限：${capabilities.runtimeMode}`);
  console.log(`T3 版本：${version}`);
  console.log(`T3 MCP：${config.t3McpUrl} 连接成功`);
  console.log(`可用 Provider：${providers.join("、") || "无"}`);
  console.log(`T3 项目：${projects.length} 个`);
  console.log(account ? "微信：已绑定" : "微信：尚未绑定，请执行 node direct/weixin.mjs login");
}

async function serve() {
  const config = await loadConfig();
  const account = await load(accountPath, null);
  if (!account) throw new Error("请先执行 login 绑定微信");
  const t3 = await bridgeClient(config);
  const workspace = createWorkspace();
  let receiveContextToken = "";
  async function sendText(recipient, contextToken, text) {
    const result = await post(account.baseUrl, "/ilink/bot/sendmessage", {
      msg: {
        from_user_id: "", to_user_id: recipient, client_id: randomUUID(), message_type: 2, message_state: 2,
        context_token: contextToken, item_list: [{ type: 1, text_item: { text: text.slice(0, 1_500) } }],
      },
      base_info: baseInfo,
    }, account.botToken);
    if (!result.message_id) throw new Error("微信未确认消息送达");
  }
  const state = normalizeState(await load(statePath, null));
  let saveChain = Promise.resolve();
  let bridge;
  const save = () => {
    saveChain = saveChain.then(() => saveFile(statePath, bridge.state)).catch(error => {
      console.error(`保存状态失败：${error.message}`);
    });
    return saveChain;
  };
  bridge = new Bridge({
    t3, workspace, state, save, ownerId: account.ownerId, log: console,
    send: async (text) => {
      const contextToken = bridge.state.contextToken || receiveContextToken;
      if (!contextToken) throw new Error("缺少微信会话上下文");
      for (const chunk of splitMessage(text)) {
        if (!chunk.trim()) continue;
        await sendText(account.ownerId, contextToken, chunk);
      }
    },
  });

  const messageLoop = async () => {
    while (true) {
      try {
        const batch = await post(account.baseUrl, "/ilink/bot/getupdates", { get_updates_buf: bridge.state.cursor, base_info: baseInfo }, account.botToken, 50_000);
        for (const message of batch.msgs ?? []) {
          if (message.from_user_id === account.ownerId && message.context_token) receiveContextToken = message.context_token;
          await bridge.handleMessage(message);
        }
        if (batch.get_updates_buf) {
          bridge.state.cursor = batch.get_updates_buf;
          await bridge.save();
        }
      } catch (error) {
        if (error.name === "TimeoutError") continue;
        console.error(`微信长轮询失败：${error.message}`);
        await new Promise(resolveSleep => setTimeout(resolveSleep, 3_000));
      }
    }
  };

  const threadLoop = async () => {
    while (true) {
      try {
        await bridge.pollThreads();
      } catch (error) {
        console.error(`线程轮询失败：${error.message}`);
      }
      await new Promise(resolveSleep => setTimeout(resolveSleep, 1_500));
    }
  };

  await post(account.baseUrl, "/ilink/bot/msg/notifystart", { base_info: baseInfo }, account.botToken);
  console.log("微信桥接已启动");
  await Promise.all([messageLoop(), threadLoop()]);
}

const command = process.argv[2];
if (command === "authorize") await authorizeBridge();
else if (command === "login") await login();
else if (command === "serve") await serve();
else if (command === "check") {
  try {
    await check();
  } catch (error) {
    console.error(`检查失败：${error.message}`);
    process.exitCode = 1;
  }
} else console.log("用法：node weixin.mjs login|authorize|check|serve");
