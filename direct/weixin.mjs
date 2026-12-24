import { randomBytes } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { authorize } from "./authorize.mjs";
import { Bridge, normalizeState } from "./bridge.mjs";
import { saveFile } from "./state-store.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { createT3 } from "./t3.mjs";
import { createWorkspace } from "./workspace.mjs";

const require = createRequire(import.meta.url);
const qrcode = require("qrcode");
const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "../data");
const accountPath = join(dataDir, "account.json");
const statePath = join(dataDir, "direct-state.json");
const grantPath = join(dataDir, "t3-grant.json");
const apiRoot = "https://ilinkai.weixin.qq.com";
const clientVersion = "132106";
const channelVersion = "2.4.10";
const baseInfo = { channel_version: channelVersion, bot_agent: "T3Bridge/0.2.0" };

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
  const integrationId = config.t3McpIntegrationId;
  if (integrationId !== undefined && !isIntegrationId(integrationId)) {
    throw new Error("t3McpIntegrationId 需为非空且首尾无空白的集成标识");
  }
  return { ...config, integrationId };
}

function isIntegrationId(id) {
  return typeof id === "string" && id.length > 0 && id === id.trim();
}

// 通过 OAuth 授权的令牌优先用于 MCP 调用；未授权时回退到 T3 CLI 签发的短期会话令牌。
function readGrant(config) {
  return async () => {
    const ownerId = (await load(accountPath, null))?.ownerId;
    const grant = await load(grantPath, null);
    if (!ownerId || grant?.ownerId !== ownerId || grant.mcpUrl !== config.t3McpUrl) return "";
    if (grant.expiresAt && grant.expiresAt <= Date.now()) return "";
    return grant.token;
  };
}

async function bridgeClient(config) {
  return createT3({
    executable: config.t3Executable, mcpUrl: config.t3McpUrl,
    integrationId: config.integrationId, readGrant: readGrant(config),
  });
}

async function authorizeBridge() {
  const config = await loadConfig();
  const ownerId = (await load(accountPath, null))?.ownerId;
  if (!ownerId) throw new Error("请先绑定微信");
  const link = await authorize(config.t3McpUrl, async (token, ttl) => {
    const client = createT3({
      executable: config.t3Executable, mcpUrl: config.t3McpUrl,
      integrationId: config.integrationId, readGrant: async () => token,
    });
    const { runtimeMode } = await client.capabilities();
    if (!runtimeMode) throw new Error("未取得 T3 运行权限");
    await saveFile(grantPath, { ownerId, mcpUrl: config.t3McpUrl, token, expiresAt: ttl ? Date.now() + ttl * 1000 : null });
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

async function sendText(account, contextToken, text, deliveryId) {
  if (!contextToken) throw new Error("WeChat context token is unavailable");
  const result = await post(account.baseUrl, "/ilink/bot/sendmessage", {
    msg: {
      from_user_id: "", to_user_id: account.ownerId, client_id: deliveryId,
      message_type: 2, message_state: 2, context_token: contextToken,
      item_list: [{ type: 1, text_item: { text } }],
    },
    base_info: baseInfo,
  }, account.botToken);
  if (!result.message_id) throw new Error("WeChat delivery was unconfirmed");
}

async function pollWeixin(account, bridge) {
  const batch = await post(account.baseUrl, "/ilink/bot/getupdates", {
    get_updates_buf: bridge.state.cursor, base_info: baseInfo,
  }, account.botToken, 50_000);
  for (const message of batch.msgs ?? []) {
    await bridge.handleMessage(message);
  }
  await bridge.advanceCursor(batch.get_updates_buf);
}

async function runLoop(operation, successDelay) {
  while (true) {
    const delay = await runIteration(operation, successDelay);
    await sleep(delay);
  }
}

async function runIteration(operation, successDelay) {
  try {
    await operation();
    return successDelay;
  } catch (error) {
    return await loopFailure(error, successDelay);
  }
}

function loopFailure(error, successDelay) {
  if (!successDelay && error.name === "TimeoutError") return 0;
  console.error(error.message);
  return 3_000;
}

async function serve() {
  const config = await loadConfig();
  const account = await load(accountPath, null);
  if (!account) throw new Error("请先执行 login 绑定微信");
  const t3 = await bridgeClient(config);
  const state = normalizeState(await load(statePath, null));
  const bridge = new Bridge({
    t3, workspace: createWorkspace(), state, ownerId: account.ownerId,
    independentDelivery: true,
    save: snapshot => saveFile(statePath, snapshot),
    send: (text, id) => sendText(account, state.contextToken, text, id),
  });
  await post(account.baseUrl, "/ilink/bot/msg/notifystart", {
    base_info: baseInfo,
  }, account.botToken);
  console.log("WeChat gateway listening");
  await bridge.recoverPending();
  await Promise.all([
    runLoop(() => pollWeixin(account, bridge), 0),
    runLoop(() => bridge.pollThreads(), 1_500),
    runLoop(() => bridge.recoverPending(), 1_500),
    runLoop(() => bridge.flushNotifications(), 1_500),
  ]);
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
