import { randomUUID } from "node:crypto";

const TOKEN_TTL_MS = 5 * 60_000;
const TOKEN_REFRESH_MARGIN_MS = 30_000;
const REQUEST_TIMEOUT_MS = 45_000;

export function createCredentials(issue) {
  let current = null;
  let issuing = null;

  function get() {
    if (current?.expiresAt > Date.now() + TOKEN_REFRESH_MARGIN_MS) {
      return Promise.resolve(current);
    }
    issuing ??= issue().then(result => {
      const token = typeof result === "string" ? result : result.token;
      const ttl = typeof result === "string"
        ? TOKEN_TTL_MS
        : (result.ttlMs ?? (result.expiresAt ? Math.max(0, result.expiresAt - Date.now()) : TOKEN_TTL_MS));
      current = {
        token,
        scope: randomUUID(),
        expiresAt: Date.now() + ttl,
      };
      return current;
    }).finally(() => { issuing = null; });
    return issuing;
  }

  function find(scope) {
    if (current?.scope !== scope) return null;
    return current.expiresAt > Date.now() ? current : null;
  }

  function invalidate(credential) {
    if (current === credential) current = null;
  }

  return { get, find, invalidate };
}

function parseEvent(line) {
  if (!line.startsWith("data: ")) return null;
  try {
    return JSON.parse(line.slice(6));
  } catch {
    return null;
  }
}

async function parseRpcResponse(response, rpcId) {
  if (!response.ok) {
    const error = new Error(`T3 MCP HTTP ${response.status}`);
    error.httpStatus = response.status;
    throw error;
  }
  const raw = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) return JSON.parse(raw);
  const messages = raw.split(/\r?\n/).map(parseEvent).filter(Boolean);
  return messages.find(message => message.id === rpcId) ?? {};
}

function extractToolResult(result, name) {
  const text = result.content?.find(item => item.type === "text")?.text;
  if (result.isError) {
    throw new Error((text ?? `T3 rejected ${name}`).slice(0, 500));
  }
  if (result.structuredContent !== undefined) return result.structuredContent;
  return JSON.parse(text ?? "{}");
}

function extractRpcResult(response) {
  if (response.error) {
    throw new Error(response.error.message ?? "T3 MCP request failed");
  }
  return response.result;
}

const initialize = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "weixin-t3", version: "0.2.0" },
};

export function createMcpTransport(url, fetchRequest) {
  let nextRpcId = 1;

  async function post(credential, method, params, session) {
    const id = nextRpcId++;
    const response = await fetchRequest(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credential.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return {
      result: extractRpcResult(await parseRpcResponse(response, id)),
      session: response.headers.get("mcp-session-id") ?? "",
    };
  }

  async function initializeSession(credential) {
    const result = await post(credential, "initialize", initialize);
    if (!result.result) throw new Error("T3 MCP initialization failed");
    return result.session;
  }

  async function call(credential, name, args) {
    credential.session ??= initializeSession(credential);
    try {
      const session = await credential.session;
      const { result } = await post(credential, "tools/call", {
        name, arguments: args,
      }, session);
      if (!result) throw new Error(`T3 returned no result for ${name}`);
      return extractToolResult(result, name);
    } catch (error) {
      credential.session = null;
      throw error;
    }
  }

  async function read(credentials, name, args) {
    const credential = await credentials.get();
    try {
      return await call(credential, name, args);
    } catch (error) {
      if (error.httpStatus === 401) credentials.invalidate(credential);
      return await call(await credentials.get(), name, args);
    }
  }

  return { call, read };
}
