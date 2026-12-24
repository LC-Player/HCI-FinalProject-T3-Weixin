import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createMutationClient } from "./t3-mutations.mjs";

const TOKEN_TTL_MS = 5 * 60_000;
const TOKEN_REFRESH_MARGIN_MS = 30_000;
const WS_TIMEOUT_MS = 10_000;

function cleanErrorText(text, fallback) {
  const value = String(text ?? "").trim();
  return (value || fallback).slice(0, 500);
}

export function createT3({ executable, mcpUrl, integrationId, readGrant }) {
  const baseUrl = new URL(mcpUrl).origin;
  let apiToken = "";
  let apiTokenExpiresAt = 0;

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

  async function getApiToken() {
    if (!apiToken || Date.now() > apiTokenExpiresAt - TOKEN_REFRESH_MARGIN_MS) {
      // 审批请求读取与 WebSocket RPC 使用非 mcp-client 主体的会话令牌。
      apiToken = (await run(["auth", "session", "issue", "--subject", "weixin-bridge", "--scope", "orchestration:read", "--scope", "orchestration:operate", "--ttl", "5m", "--token-only"])).trim();
      apiTokenExpiresAt = Date.now() + TOKEN_TTL_MS;
    }
    return apiToken;
  }

  const {
    callTool, callControl, callMutation, prepareMutation,
    canReplayMutation, lookupMutation,
  } = createMutationClient({ run, mcpUrl, integrationId, readGrant });

  async function dispatchCommand(command) {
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
  }

  return {
    callTool, prepareMutation, canReplayMutation, lookupMutation,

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

    launchThread(args, identity) {
      return callMutation("launch", args, identity);
    },

    sendThread(args, identity) {
      return callMutation("send", { mode: "auto", ...args }, identity);
    },

    readThread({ threadId, view = "activity", limit = 100, ...query }) {
      return callTool("t3_thread_read", { threadId, view, limit, ...query });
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
      return callControl("t3_pending_request", { action: "respond", threadId, requestId, answers });
    },

    interruptThread({ threadId, stop = true, reason, clientRequestId }) {
      return callControl("t3_thread_interrupt", { threadId, stop, ...(reason ? { reason } : {}), ...(clientRequestId ? { clientRequestId } : {}) });
    },

    configureThread(threadId, modelSelection) {
      return callTool("t3_thread_configure", { threadId, ...(modelSelection ? { modelSelection } : {}) });
    },

    setRuntimeMode(threadId, runtimeMode) {
      return dispatchCommand({ type: "thread.runtime-mode.set", threadId, runtimeMode });
    },

    respondApproval({ threadId, requestId, decision, feedback }) {
      return dispatchCommand({
        type: "runtime-request.respond", threadId, requestId, decision,
        ...(feedback ? { feedback } : {}),
      });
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
  };
}
