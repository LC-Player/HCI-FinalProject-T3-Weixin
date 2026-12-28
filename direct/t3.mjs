import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createMutationClient } from "./t3-mutations.mjs";
import { pendingFromProjection } from "./pending-requests.mjs";

const TOKEN_TTL_MS = 5 * 60_000;
const TOKEN_REFRESH_MARGIN_MS = 30_000;
const WS_TIMEOUT_MS = 10_000;

function cleanErrorText(text, fallback) {
  const value = String(text ?? "").trim();
  return (value || fallback).slice(0, 500);
}

function runCli(executable, args, { input, timeoutMs = 30_000 } = {}) {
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
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`T3 命令超时：${args.slice(0, 2).join(" ")}`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", error => finish(new Error(`无法启动 T3：${error.message}`)));
    child.on("close", code => {
      if (code === 0) finish(null, stdout.trim());
      else {
        const fallback = `T3 命令失败（退出码 ${code}）`;
        finish(new Error(cleanErrorText(stderr || stdout, fallback)));
      }
    });
    child.stdin.end(input ?? "");
  });
}

function apiClient(baseUrl, run) {
  let apiToken = "";
  let apiTokenExpiresAt = 0;

  async function getApiToken() {
    const refreshAt = apiTokenExpiresAt - TOKEN_REFRESH_MARGIN_MS;
    if (!apiToken || Date.now() > refreshAt) {
      apiToken = await run([
        "auth", "session", "issue", "--subject", "weixin-bridge",
        "--scope", "orchestration:read", "--scope", "orchestration:operate",
        "--ttl", "5m", "--token-only",
      ]);
      apiTokenExpiresAt = Date.now() + TOKEN_TTL_MS;
    }
    return apiToken;
  }

  async function request(path, options, label) {
    const send = async () => fetch(baseUrl + path, {
      ...options,
      headers: {
        ...options.headers, authorization: `Bearer ${await getApiToken()}`,
      },
      signal: AbortSignal.timeout(15_000),
    });
    let response = await send();
    if (response.status === 401) {
      apiToken = "";
      response = await send();
    }
    if (!response.ok) throw new Error(`T3 ${label} HTTP ${response.status}`);
    return response.json();
  }

  async function pendingRuntimeRequests(threadId) {
    const path = "/api/orchestration/threads/" + encodeURIComponent(threadId);
    const payload = await request(path, {
      headers: { "x-t3-orchestration-protocol": "2" },
    }, "线程状态");
    return pendingFromProjection(payload.projection);
  }

  async function dispatchCommand(command) {
    if (typeof globalThis.WebSocket !== "function") {
      throw new Error("发送 T3 指令需要 Node.js 22 及以上版本");
    }
    const { ticket } = await request("/api/auth/websocket-ticket/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }, "指令通道");
    if (!ticket) throw new Error("T3 未返回 WebSocket 票据");
    return dispatchSocket(socketAddress(baseUrl, ticket), command);
  }

  return { dispatchCommand, pendingRuntimeRequests };
}

function socketAddress(baseUrl, ticket) {
  const originUrl = new URL(baseUrl);
  const query = new URLSearchParams({
    frameParts: "1",
    ackWindow: "4",
    orchestrationProtocol: "2",
    clientCapabilities: "settingsSecretReferences,httpUsageLimitSources",
    wsTicket: ticket,
  });
  const scheme = originUrl.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${originUrl.host}/ws?${query}`;
}

function failureText(cause) {
  const failure = cause?.error ?? cause?.defect ?? cause;
  return describeFailure(failure);
}

function describeFailure(failure) {
  const text = failure?.message ?? failure?.detail;
  if (text != null) return text || "T3 拒绝了指令";
  return stringifyFailure(failure);
}

function stringifyFailure(failure) {
  const text = typeof failure === "string" ? failure : JSON.stringify(failure);
  return text || "T3 拒绝了指令";
}

function receive(socket, event, rpcId, finish) {
  let message;
  try { message = JSON.parse(String(event.data)); } catch { return; }
  if (message._tag === "Ping") {
    socket.send(JSON.stringify({ _tag: "Pong" }));
    return;
  }
  handleExit(message, rpcId, finish);
}

function handleExit(message, rpcId, finish) {
  if (message._tag !== "Exit" || message.requestId !== rpcId) return;
  resolveExit(message.exit, finish);
}

function resolveExit(exit, finish) {
  if (exit?._tag === "Success") return finish(null, exit.value ?? {});
  finish(socketError(exit));
}

function socketError(exit) {
  const cause = exit?.cause?.[0];
  const text = failureText(cause);
  return new Error(text);
}

function dispatchSocket(socketUrl, command) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(socketUrl);
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeSocket(socket);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => {
      finish(new Error("T3 指令超时"));
    }, WS_TIMEOUT_MS);
    const rpcId = 1;
    socket.addEventListener("open", () => {
      const payload = { ...command, commandId: randomUUID() };
      socket.send(JSON.stringify({
        _tag: "Request", id: rpcId, tag: "orchestration.dispatchCommand",
        payload, headers: [],
      }));
    });
    socket.addEventListener("message", event =>
      receive(socket, event, rpcId, finish));
    socket.addEventListener("error", () =>
      finish(new Error("无法连接 T3 指令通道")));
    socket.addEventListener("close", event =>
      finish(new Error(`T3 指令通道已关闭（${event.code}）`)));
  });
}

function closeSocket(socket) {
  try { socket.close(); } catch { /* 连接已关闭 */ }
}

function pageArgs(cursor) {
  return cursor ? { limit: 100, cursor } : { limit: 100 };
}

function lastPage(next, cursor) {
  return next == null || next === cursor;
}

async function projectList(callTool) {
  const projects = [];
  let cursor = 0;
  for (let page = 0; page < 20; page++) {
    const args = pageArgs(cursor);
    const result = await callTool("t3_project_list", args);
    projects.push(...(result.projects ?? []));
    if (lastPage(result.nextCursor, cursor)) break;
    cursor = result.nextCursor;
  }
  return projects;
}

export function createT3({ executable, mcpUrl, integrationId, readGrant }) {
  const run = (args, options) => runCli(executable, args, options);
  const { dispatchCommand, pendingRuntimeRequests } =
    apiClient(new URL(mcpUrl).origin, run);
  const {
    callTool, callControl, callMutation, prepareMutation,
    canReplayMutation, lookupMutation,
  } = createMutationClient({ run, mcpUrl, integrationId, readGrant });
  return {
    callTool, prepareMutation, canReplayMutation, lookupMutation,

    async version() {
      return (await run(["--version"])).trim();
    },

    projectList: () => projectList(callTool),
    pendingRuntimeRequests,
    projectRead(projectId) {
      return callTool("t3_project_read", { projectId });
    },

    async addProject(path, title) {
      const args = ["project", "add", path, "--title", title];
      const output = await run(args, { timeoutMs: 60_000 });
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
      return callTool("t3_pending_request", {
        action: "read", threadId, requestId,
      });
    },
    pendingRespond(threadId, requestId, answers) {
      return callControl("t3_pending_request", {
        action: "respond", threadId, requestId, answers,
      });
    },
    interruptThread({ threadId, stop = true, reason, clientRequestId }) {
      return callControl("t3_thread_interrupt", {
        threadId, stop, ...(reason ? { reason } : {}),
        ...(clientRequestId ? { clientRequestId } : {}),
      });
    },
    configureThread(threadId, modelSelection) {
      return callTool("t3_thread_configure", {
        threadId, ...(modelSelection ? { modelSelection } : {}),
      });
    },
    setRuntimeMode(threadId, runtimeMode) {
      return dispatchCommand({
        type: "thread.runtime-mode.set", threadId, runtimeMode,
      });
    },
    respondApproval({ threadId, requestId, decision, feedback }) {
      return dispatchCommand({
        type: "runtime-request.respond", threadId, requestId, decision,
        ...(feedback ? { feedback } : {}),
      });
    },
  };
}
