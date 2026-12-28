import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createT3 } from "./t3.mjs";

function mockCli(t) {
  const calls = [];
  t.mock.method(childProcess, "spawn", (_, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    queueMicrotask(() => {
      child.stdout.end("token-" + calls.length + "\n");
      child.emit("close", 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return calls;
}

function client() {
  return createT3({
    executable: "mock-t3", mcpUrl: "http://localhost:3773/mcp",
  });
}

test("thread snapshot retries 401 and joins by request ID", async t => {
  const tokens = mockCli(t);
  const headers = [];
  const approval = {
    type: "approval_request", status: "waiting", requestId: "B",
    title: "command", prompt: "node --version", requestKind: "command",
  };
  const projection = {
    runtimeRequests: [
      { id: "A", status: "resolved", kind: "command" },
      { id: "B", status: "pending", kind: "command" },
    ],
    turnItems: [{ ...approval, requestId: "A" }, approval],
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.match(url, /threads\/mcp%3A1$/);
    headers.push(options.headers.authorization);
    if (headers.length === 1) return new Response(null, { status: 401 });
    return Response.json({ projection });
  });
  const requests = await client().pendingRuntimeRequests("mcp:1");
  assert.deepEqual(headers, ["Bearer token-1", "Bearer token-2"]);
  assert.equal(tokens.length, 2);
  assert.deepEqual(requests, [{ id: "B", kind: "command", approval }]);
});

function mockSocket(t, exit) {
  const frames = [];
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class extends EventTarget {
    constructor(url) {
      super();
      assert.match(url, /wsTicket=token/);
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(data) {
      frames.push(JSON.parse(data));
      const message = { _tag: "Exit", requestId: 1, exit };
      this.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify(message),
      }));
    }
    close() { this.dispatchEvent(new Event("close")); }
  };
  return frames;
}

for (const success of [true, false]) {
  test("approval RPC sends once, success=" + success, async t => {
    mockCli(t);
    t.mock.method(globalThis, "fetch", async () =>
      Response.json({ ticket: "token" }));
    const exit = success
      ? { _tag: "Success", value: { sequence: 1 } }
      : { _tag: "Failure", cause: [{ error: { message: "expired" } }] };
    const frames = mockSocket(t, exit);
    const result = client().respondApproval({
      threadId: "T", requestId: "B", decision: "accept",
    });
    if (success) assert.deepEqual(await result, { sequence: 1 });
    else await assert.rejects(result, /expired/);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].payload.requestId, "B");
    assert.equal(frames[0].payload.type, "runtime-request.respond");
  });
}
