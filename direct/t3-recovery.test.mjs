import assert from "node:assert/strict";
import test from "node:test";

import { createMutationClient } from "./t3-mutations.mjs";

function mockMcp(toolResponse, options = {}) {
  const requests = [];
  const issued = [];
  const config = {
    mcpUrl: "http://localhost:3773/mcp",
    integrationId: options.integrationId,
    async run(args) {
      const extended = args.includes("--mcp-integration");
      const prefix = extended ? "integration" : "stock";
      const token = `${prefix}-${issued.length}`;
      issued.push({ token, args });
      return token;
    },
    async fetchRequest(_url, http) {
      const rpc = JSON.parse(http.body);
      const request = {
        rpc, token: http.headers.authorization,
        sid: http.headers["mcp-session-id"],
      };
      requests.push(request);
      const session = `session-${requests.length}`;
      if (rpc.method === "initialize") {
        return response(rpc.id, {}, { headers: { "mcp-session-id": session } });
      }
      return await toolResponse(request);
    },
  };
  return { client: createMutationClient(config), issued, requests };
}

function response(id, result, options) {
  return Response.json({ jsonrpc: "2.0", id, result }, options);
}

function toolSuccess(request, structuredContent) {
  return response(request.rpc.id, { structuredContent });
}

const launch = { projectId: "project", clientRequestId: "wx-launch" };

test("stock mutation reconnect reuses bearer and rejects stale scope after 401",
  async () => {
    let attempts = 0;
    const { client, requests, issued } = mockMcp(request => {
      attempts++;
      if (attempts === 1) throw new Error("MCP disconnected");
      if (attempts === 3) return new Response("", { status: 401 });
      return toolSuccess(request, { threadId: "thread" });
    });
    const identity = await client.prepareMutation();
    await assert.rejects(client.callMutation("launch", launch, identity));
    assert.deepEqual(await client.callMutation("launch", launch, identity), {
      threadId: "thread",
    });

    const calls = requests.filter(({ rpc }) => rpc.method === "tools/call");
    const [first, second] = calls;
    assert.equal(first.token, second.token);
    assert.notEqual(first.sid, second.sid);
    assert.deepEqual(first.rpc.params, second.rpc.params);
    await assert.rejects(
      client.callMutation("launch", launch, identity), /401/,
    );
    assert.equal(client.canReplayMutation(identity), false);
    const fresh = await client.prepareMutation();
    assert.notEqual(identity.scope, fresh.scope);
    await assert.rejects(
      client.callMutation("launch", launch, identity), /bearer is unavailable/,
    );
    assert.equal(issued.length, 2);
    assert.equal(attempts, 3);
  });

test("extended auth probes capability and resolves requests across renewal",
  async () => {
    const { client, issued, requests } = mockMcp(request => {
      const { name, arguments: args } = request.rpc.params;
      if (name === "t3_thread_launch") return new Response("", { status: 401 });
      if (name === "t3_project_list") {
        return toolSuccess(request, { projects: [] });
      }
      if (args.clientRequestId === launch.clientRequestId) {
        return toolSuccess(request, { status: "accepted", threadId: "thread" });
      }
      return toolSuccess(request, { status: "not_found" });
    }, { integrationId: "gateway" });
    const identity = await client.prepareMutation();
    await assert.rejects(
      client.callMutation("launch", launch, identity), /401/,
    );
    assert.equal(client.canReplayMutation(identity), true);
    const output = await client.lookupMutation("launch", launch.clientRequestId,
      identity);
    assert.deepEqual(output, { status: "accepted", threadId: "thread" });
    await client.callTool("t3_project_list");

    const tools = requests.filter(({ rpc }) => rpc.method === "tools/call");
    assert.deepEqual(tools.map(({ token }) => token), [
      "Bearer integration-0", "Bearer integration-0",
      "Bearer integration-1", "Bearer stock-2",
    ]);
    assert.deepEqual(issued[0].args, [
      "auth", "session", "issue",
      "--mcp-integration", "gateway", "--token-only",
    ]);
    assert.deepEqual(tools[2].rpc.params, {
      name: "t3_request_lookup",
      arguments: { operation: "launch", clientRequestId: "wx-launch" },
    });
    assert.equal(JSON.stringify(identity).includes("integration-0"), false);
  });

test("missing extended request lookup blocks submission",
  async () => {
    const { client, requests } = mockMcp(
      request => response(request.rpc.id, { isError: true }),
      { integrationId: "gateway" },
    );
    await assert.rejects(client.prepareMutation(), /t3_request_lookup/);
    assert.deepEqual(
      requests.map(({ rpc }) => rpc.method),
      ["initialize", "tools/call"],
    );
    assert.equal(requests[1].rpc.params.name, "t3_request_lookup");
  });

test("controls are never automatically retried on a dropped response",
  async () => {
    const { client, requests } = mockMcp(() => { throw new Error("lost"); });
    await assert.rejects(client.callControl("t3_pending_request", {
      action: "respond", threadId: "thread", requestId: "request", answers: {},
    }), /lost/);
    const tools = requests.filter(({ rpc }) => rpc.method === "tools/call");
    assert.equal(tools.length, 1);
  });
