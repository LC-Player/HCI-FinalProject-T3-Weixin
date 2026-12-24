import { randomUUID } from "node:crypto";
import { createCredentials, createMcpTransport } from "./t3-mcp.mjs";

const toolByOperation = {
  launch: "t3_thread_launch",
  send: "t3_thread_send",
};

export function createMutationClient({
  run, mcpUrl, integrationId, readGrant, fetchRequest = fetch,
}) {
  const transport = createMcpTransport(mcpUrl, fetchRequest);
  const stock = createCredentials(async () => {
    const grant = readGrant ? await readGrant() : "";
    if (grant) return { token: grant };
    return await run([
      "auth", "session", "issue", "--subject", "mcp-client",
      "--scope", "orchestration:read", "--scope", "orchestration:operate",
      "--ttl", "5m", "--token-only",
    ]);
  });
  const integration = createCredentials(() => run([
    "auth", "session", "issue", "--mcp-integration", integrationId,
    "--token-only",
  ]));
  const integrationScope = integrationId
    ? JSON.stringify([new URL(mcpUrl).href, integrationId])
    : null;

  function canReplayMutation(identity) {
    if (identity.mode === "stock") return Boolean(stock.find(identity.scope));
    return matchesIntegration(identity);
  }

  function matchesIntegration(identity) {
    return identity.mode === "extended" && identity.scope === integrationScope;
  }

  async function callOnce(credentials, credential, name, args) {
    try {
      return await transport.call(credential, name, args);
    } catch (error) {
      if (error.httpStatus === 401) credentials.invalidate(credential);
      throw error;
    }
  }

  async function callIntegration(name, args) {
    return await callOnce(integration, await integration.get(), name, args);
  }

  async function lookupMutation(operation, clientRequestId, identity) {
    if (!matchesIntegration(identity)) {
      throw new Error("Original T3 integration is unavailable");
    }
    const result = await callIntegration("t3_request_lookup", {
      operation, clientRequestId,
    });
    const outcomes = ["not_found", "pending", "accepted", "rejected"];
    if (!outcomes.includes(result.status)) {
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
    if (matchesIntegration(identity)) {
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
    return await callOnce(stock, credential, name, args);
  }

  return {
    callTool: (name, args = {}) => transport.read(stock, name, args),
    callControl: async (name, args) =>
      callStockOnce(name, args, (await stock.get()).scope),
    callMutation, prepareMutation, canReplayMutation, lookupMutation,
  };
}
