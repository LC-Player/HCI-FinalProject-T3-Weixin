import { randomUUID } from "node:crypto";
import { createCredentials, createMcpTransport } from "./t3-mcp.mjs";

const toolByOperation = {
  launch: "t3_thread_launch",
  send: "t3_thread_send",
};

export function createMutationClient({
  run, mcpUrl, integrationId, fetchRequest = fetch,
}) {
  const transport = createMcpTransport(mcpUrl, fetchRequest);
  const stock = createCredentials(() => run([
    "auth", "session", "issue", "--subject", "mcp-client",
    "--scope", "orchestration:read", "--scope", "orchestration:operate",
    "--ttl", "5m", "--token-only",
  ]));
  const integration = createCredentials(() => run([
    "auth", "session", "issue", "--mcp-integration", integrationId,
    "--token-only",
  ]));
  const integrationScope = integrationId
    ? JSON.stringify([new URL(mcpUrl).href, integrationId])
    : null;

  function canReplayMutation(identity) {
    if (identity.mode === "stock") return Boolean(stock.find(identity.scope));
    return identity.mode === "extended" && identity.scope === integrationScope;
  }

  async function callIntegration(name, args) {
    const credential = await integration.get();
    try {
      return await transport.call(credential, name, args);
    } catch (error) {
      if (error.httpStatus === 401) integration.invalidate(credential);
      throw error;
    }
  }

  async function lookupMutation(operation, clientRequestId, identity) {
    if (identity.mode !== "extended" || !canReplayMutation(identity)) {
      throw new Error("Original T3 integration is unavailable");
    }
    const result = await callIntegration("t3_request_lookup", {
      operation, clientRequestId,
    });
    if (!["not_found", "pending", "accepted", "rejected"].includes(result.status)) {
      throw new Error("T3 request lookup returned an invalid status");
    }
    return result;
  }

  async function prepareMutation() {
    if (!integrationScope) {
      return { mode: "stock", scope: (await stock.get()).scope };
    }
    const identity = { mode: "extended", scope: integrationScope };
    const credential = await integration.get();
    if (!credential.lookupVerified) {
      await lookupMutation("launch", `wx-probe-${randomUUID()}`, identity);
      credential.lookupVerified = true;
    }
    return identity;
  }

  async function callMutation(kind, args, identity) {
    if (identity.mode === "extended" && canReplayMutation(identity)) {
      return await callIntegration(toolByOperation[kind], args);
    }
    if (identity.mode !== "stock") {
      throw new Error("Original T3 request identity is unavailable");
    }
    return await callStockOnce(toolByOperation[kind], args, identity.scope);
  }

  async function callStockOnce(name, args, scope) {
    const credential = stock.find(scope);
    if (!credential) throw new Error("Original T3 bearer is unavailable");
    try {
      return await transport.call(credential, name, args);
    } catch (error) {
      if (error.httpStatus === 401) stock.invalidate(credential);
      throw error;
    }
  }

  return {
    callTool: (name, args = {}) => transport.read(stock, name, args),
    callControl: async (name, args) =>
      callStockOnce(name, args, (await stock.get()).scope),
    callMutation, prepareMutation, canReplayMutation, lookupMutation,
  };
}
