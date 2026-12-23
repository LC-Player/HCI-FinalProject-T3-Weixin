import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

const TOKEN_TTL_MS = 5 * 60_000;
const TOKEN_REFRESH_MARGIN_MS = 30_000;
const REQUEST_TIMEOUT_MS = 45_000;
const WS_TIMEOUT_MS = 10_000;

function cleanErrorText(text, fallback) {
  const value = String(text ?? "").trim();
  return (value || fallback).slice(0, 500);
}

function parseToolError(detail, fallback) {
  if (!detail) return fallback;
  try {
    const parsed = JSON.parse(detail);
    if (parsed?.message) return parsed.message;
    if (parsed?.error?.message) return parsed.error.message;
  } catch { /* 非 JSON 错误文本直接返回 */ }
  return String(detail).slice(0, 500);
}

export function createT3({ executable, mcpUrl, readGrant }) {
  const baseUrl = new URL(mcpUrl).origin;
  let token = "";
  let tokenExpiresAt = 0;
  let apiToken = "";
  let apiTokenExpiresAt = 0;
  let sessionId = "";
  let grant = "";
  let sessionPromise = null;
  let nextRpcId = 1;

  function run(args, { input, timeoutMs = 30_000 } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, { shell: false, windowsHide: true });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error); else resolve(value);
      };
      const timer = setTimeout(() => { child.kill(); finish(new Error(`T3 命令超时：${args.slice(0, 2).join(" ")}`)); }, timeoutMs);
      child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
      child.on("error", error => finish(new Error(`无法启动 T3：${error.message}`)));
      child.on("close", code => {
        if (code === 0) finish(null, stdout.trim());
        else finish(new Error(cleanErrorText(stderr || stdout, `T3 命令失败（退出码 ${code}）`)));
      });
      child.stdin.end(input ?? "");
    });
  }

  async function getToken() {
    if (grant) return grant;
    if (!token || Date.now() > tokenExpiresAt - TOKEN_REFRESH_MARGIN_MS) {
      // T3 的 MCP 端点只接受 mcp-client 主体的会话令牌。
      token = (await run(["auth", "session", "issue", "--subject", "mcp-client", "--scope", "orchestration:read", "--scope", "orchestration:operate", "--ttl", "5m", "--token-only"])).trim();
      tokenExpiresAt = Date.now() + TOKEN_TTL_MS;
    }
    return token;
  }

  async function getApiToken() {
    if (!apiToken || Date.now() > apiTokenExpiresAt - TOKEN_REFRESH_MARGIN_MS) {
      // 审批请求读取与 WebSocket RPC 使用非 mcp-client 主体的会话令牌。
      apiToken = (await run(["auth", "session", "issue", "--subject", "weixin-bridge", "--scope", "orchestration:read", "--scope", "orchestration:operate", "--ttl", "5m", "--token-only"])).trim();
      apiTokenExpiresAt = Date.now() + TOKEN_TTL_MS;
    }
    return apiToken;
  }

  async function parseRpcResponse(response, rpcId) {
    const raw = await response.text();
    if (!response.ok) {
      const error = new Error(`T3 MCP HTTP ${response.status}`);
      error.httpStatus = response.status;
      throw error;
    }
    if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      const messages = raw.split(/\r?\n/).filter(line => line.startsWith("data: ")).map(line => {
        try { return JSON.parse(line.slice(6)); } catch { return null; }
      }).filter(Boolean);
      return messages.find(message => message.id === rpcId) ?? messages.at(-1) ?? {};
    }
    return JSON.parse(raw);
  }

  async function ensureSession() {
    if (readGrant) {
      const current = await readGrant();
      if (current !== grant) {
        grant = current;
        sessionId = "";
      }
    }
    if (sessionId) return sessionId;
    if (!sessionPromise) {
      sessionPromise = (async () => {
        const response = await fetch(mcpUrl, {
          method: "POST",
          headers: { authorization: `Bearer ${await getToken()}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: nextRpcId++, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "weixin-t3", version: "0.2.0" } } }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const parsed = await parseRpcResponse(response, undefined);
        if (parsed.error) throw new Error(parsed.error.message ?? "T3 MCP 初始化失败");
        sessionId = response.headers.get("mcp-session-id") ?? "";
        return sessionId;
      })().finally(() => { sessionPromise = null; });
    }
    return await sessionPromise;
  }

  async function rpc(method, params, retry = true) {
    const sid = await ensureSession();
    const rpcId = nextRpcId++;
    let response;
    try {
      response = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await getToken()}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(sid ? { "mcp-session-id": sid } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (retry) return await rpc(method, params, false);
      throw new Error(`无法连接 T3 MCP：${error.message}`);
    }
    try {
      return await parseRpcResponse(response, rpcId);
    } catch (error) {
      if (retry && (error.httpStatus === 401 || error.httpStatus === 404 || error.httpStatus === 400)) {
        if (error.httpStatus === 401) { token = ""; tokenExpiresAt = 0; }
        sessionId = "";
        return await rpc(method, params, false);
      }
      throw error;
    }
  }

  async function callTool(name, args = {}) {
    const response = await rpc("tools/call", { name, arguments: args });
    if (response.error) throw new Error(response.error.message ?? `T3 拒绝 ${name}`);
    if (response.result?.isError) {
      const detail = response.result.content?.find(item => item.type === "text")?.text;
      throw new Error(parseToolError(detail, `T3 拒绝 ${name}`));
    }
    if (response.result?.structuredContent !== undefined) return response.result.structuredContent;
    const text = response.result?.content?.find(item => item.type === "text")?.text ?? "{}";
    return JSON.parse(text);
  }

  return {
    callTool,

    async version() {
      return (await run(["--version"])).trim();
    },

    async projectList() {
      const projects = [];
      let cursor = 0;
      for (let page = 0; page < 20; page++) {
        const result = await callTool("t3_project_list", { limit: 100, ...(cursor ? { cursor } : {}) });
        projects.push(...(result.projects ?? []));
        if (result.nextCursor === null || result.nextCursor === undefined || result.nextCursor === cursor) break;
        cursor = result.nextCursor;
      }
      return projects;
    },

    projectRead(projectId) {
      return callTool("t3_project_read", { projectId });
    },

    async addProject(path, title) {
      const output = await run(["project", "add", path, "--title", title], { timeoutMs: 60_000 });
      const match = /Added project ([0-9a-f-]+)/i.exec(output);
      return { projectId: match?.[1] ?? null, output };
    },

    capabilities() {
      return callTool("orchestrator_capabilities", {});
    },

    launchThread({ projectId, title, message, modelSelection, runtimeMode, clientRequestId }) {
      return callTool("t3_thread_launch", { projectId, title, message, modelSelection, runtimeMode, clientRequestId });
    },

    sendThread({ threadId, message, mode = "auto", clientRequestId }) {
      return callTool("t3_thread_send", { threadId, message, mode, clientRequestId });
    },

    readThread({ threadId, view = "activity", afterPosition, beforePosition, limit = 100, maxCharsPerItem }) {
      return callTool("t3_thread_read", {
        threadId, view, limit,
        ...(afterPosition !== undefined ? { afterPosition } : {}),
        ...(beforePosition !== undefined ? { beforePosition } : {}),
        ...(maxCharsPerItem !== undefined ? { maxCharsPerItem } : {}),
      });
    },

    listThreads(projectId, limit = 10) {
      return callTool("t3_thread_list", { projectId, limit });
    },

    pendingList(threadId) {
      return callTool("t3_pending_request", { action: "list", threadId });
    },

    pendingRead(threadId, requestId) {
      return callTool("t3_pending_request", { action: "read", threadId, requestId });
    },

    pendingRespond(threadId, requestId, answers) {
      return callTool("t3_pending_request", { action: "respond", threadId, requestId, answers });
    },

    interruptThread({ threadId, stop = true, reason, clientRequestId }) {
      return callTool("t3_thread_interrupt", { threadId, stop, ...(reason ? { reason } : {}), ...(clientRequestId ? { clientRequestId } : {}) });
    },

    async pendingRuntimeRequests(threadId) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await fetch(`${baseUrl}/api/orchestration/threads/${encodeURIComponent(threadId)}`, {
            headers: { authorization: `Bearer ${await getApiToken()}`, "x-t3-orchestration-protocol": "2" },
            signal: AbortSignal.timeout(15_000),
          });
          if (response.status === 401 && attempt === 0) {
            apiToken = "";
            apiTokenExpiresAt = 0;
            continue;
          }
          if (!response.ok) throw new Error(`T3 线程状态 HTTP ${response.status}`);
          const payload = await response.json();
          return (payload.projection?.runtimeRequests ?? []).filter(request => request.status === "pending");
        } catch (error) {
          if (attempt === 0 && /HTTP 401/.test(error.message)) {
            apiToken = "";
            apiTokenExpiresAt = 0;
            continue;
          }
          throw error;
        }
      }
      throw new Error("T3 审批状态读取失败");
    },

    configureThread(threadId, modelSelection) {
      return callTool("t3_thread_configure", { threadId, ...(modelSelection ? { modelSelection } : {}) });
    },

    setRuntimeMode(threadId, runtimeMode) {
      return this.dispatchCommand({ type: "thread.runtime-mode.set", threadId, runtimeMode });
    },

    respondApproval({ threadId, requestId, decision, feedback }) {
      return this.dispatchCommand({ type: "runtime-request.respond", threadId, requestId, decision, ...(feedback ? { feedback } : {}) });
    },

    async dispatchCommand(command) {
      if (typeof globalThis.WebSocket !== "function") throw new Error("发送 T3 指令需要 Node.js 22 及以上版本");
      let ticket;
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await fetch(`${baseUrl}/api/auth/websocket-ticket/rpc`, {
          method: "POST",
          headers: { authorization: `Bearer ${await getApiToken()}`, "content-type": "application/json" },
          body: "{}",
          signal: AbortSignal.timeout(15_000),
        });
        if (response.status === 401 && attempt === 0) {
          apiToken = "";
          apiTokenExpiresAt = 0;
          continue;
        }
        if (!response.ok) throw new Error(`T3 指令通道 HTTP ${response.status}`);
        ticket = (await response.json()).ticket;
        break;
      }
      if (!ticket) throw new Error("T3 未返回 WebSocket 票据");
      const originUrl = new URL(baseUrl);
      const query = new URLSearchParams({
        frameParts: "1",
        ackWindow: "4",
        orchestrationProtocol: "2",
        clientCapabilities: "settingsSecretReferences,httpUsageLimitSources",
        wsTicket: ticket,
      });
      const socketUrl = `${originUrl.protocol === "https:" ? "wss:" : "ws:"}//${originUrl.host}/ws?${query}`;
      return await new Promise((resolve, reject) => {
        const socket = new WebSocket(socketUrl);
        let settled = false;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { socket.close(); } catch { /* 连接已关闭 */ }
          if (error) reject(error); else resolve(value);
        };
        const timer = setTimeout(() => finish(new Error("T3 指令超时")), WS_TIMEOUT_MS);
        const rpcId = 1;
        socket.addEventListener("open", () => {
          const payload = { ...command, commandId: randomUUID() };
          socket.send(JSON.stringify({ _tag: "Request", id: rpcId, tag: "orchestration.dispatchCommand", payload, headers: [] }));
        });
        socket.addEventListener("message", event => {
          let message;
          try { message = JSON.parse(String(event.data)); } catch { return; }
          if (message._tag === "Ping") {
            socket.send(JSON.stringify({ _tag: "Pong" }));
            return;
          }
          if (message._tag !== "Exit" || message.requestId !== rpcId) return;
          if (message.exit?._tag === "Success") {
            finish(null, message.exit.value ?? {});
            return;
          }
          const cause = message.exit?.cause?.[0];
          const failure = cause?.error ?? cause?.defect ?? cause;
          const text = failure?.message ?? failure?.detail ?? (typeof failure === "string" ? failure : JSON.stringify(failure));
          finish(new Error(text || "T3 拒绝了指令"));
        });
        socket.addEventListener("error", () => finish(new Error("无法连接 T3 指令通道")));
        socket.addEventListener("close", event => { if (!settled) finish(new Error(`T3 指令通道已关闭（${event.code}）`)); });
      });
    },
  };
}
