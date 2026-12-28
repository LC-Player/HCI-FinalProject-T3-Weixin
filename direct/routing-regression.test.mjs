import assert from "node:assert/strict";
import test from "node:test";
import { approvalRequest, createBridge, wechat } from "./bridge-fixture.mjs";
import { normalizeState } from "./bridge.mjs";
import { pendingFromProjection } from "./pending-requests.mjs";

async function start(options) {
  const f = createBridge(options);
  const send = text => f.bridge.handleMessage(wechat(text));
  await send("/project Reya");
  await send("/new first");
  const id = f.bridge.currentRecord().threadId;
  const thread = f.t3.threads.get(id);
  thread.status = "running";
  const calls = name => f.t3.calls.filter(([kind]) => kind === name);
  return { ...f, id, thread, send, calls };
}

function request(f, id, title = "command") {
  f.thread.pendingRequestCount = 1;
  f.thread.items = f.thread.items.filter(i => i.type !== "approval_request");
  f.thread.items.push({
    position: f.t3.nextPosition(f.thread), itemId: "item-" + id,
    type: "approval_request", title, text: "detail " + id,
    status: "waiting", runId: f.thread.latestRunId,
  });
  f.t3.runtimeRequests.set(f.id, [{
    id, kind: "command", status: "pending",
    approval: {
      type: "approval_request", requestId: id, status: "waiting",
      requestKind: "command", title, prompt: "detail " + id,
    },
  }]);
}

test("failed status delivery cannot replace the delivered list", async () => {
  const f = await start();
  request(f, "A");
  await f.bridge.pollThreads();
  request(f, "B");
  f.bridge.outbox.send = async () => { throw Error("offline"); };
  await f.send("/status");
  await f.send("/approve 1");
  assert.deepEqual(f.calls("approval"), []);
  const state = normalizeState(structuredClone(f.state));
  const { bridge } = createBridge({ state, t3: f.t3 });
  await bridge.flushNotifications();
  await bridge.handleMessage(wechat("/approve 1"));
  assert.equal(f.calls("approval")[0][1].requestId, "B");
});

test("a queued automatic notice is not a delivery receipt", async () => {
  const f = await start({ independentDelivery: true });
  request(f, "A");
  await f.bridge.pollThreads();
  await f.send("/approve all");
  assert.deepEqual(f.calls("approval"), []);
  await f.bridge.flushNotifications();
  await f.send("/approve");
  assert.equal(f.calls("approval").length, 1);
});

test("only the final chunk acknowledges a review", async () => {
  const f = await start({ independentDelivery: true });
  await f.bridge.flushNotifications();
  const ids = ["A", "B", "C", "D", "E"];
  f.thread.pendingRequestCount = ids.length;
  f.t3.runtimeRequests.set(f.id, ids.map(id =>
    approvalRequest(id, id.repeat(350))));
  await f.bridge.pollThreads();
  const entries = f.state.outbox;
  assert.ok(entries.length > 1);
  const last = entries.at(-1).id;
  f.bridge.outbox.send = async (_, id) => {
    if (id === last) throw Error("offline");
  };
  await f.bridge.flushNotifications();
  assert.equal(entries.length, 1);
  await f.send("/approve all");
  assert.deepEqual(f.calls("approval"), []);
  f.bridge.outbox.send = async () => {};
  await f.bridge.flushNotifications();
  await f.send("/approve all");
  assert.equal(f.calls("approval").length, ids.length);
});

test("same-kind approvals follow request IDs, not item order", async () => {
  const f = await start();
  const a = approvalRequest("A", "first command");
  const b = approvalRequest("B", "second command");
  const projection = {
    runtimeRequests: [a, b].map(({ id, kind, status }) => ({
      id, kind, status,
    })),
    turnItems: [b.approval, a.approval],
  };
  f.thread.pendingRequestCount = 2;
  f.t3.runtimeRequests.set(f.id, pendingFromProjection(projection));
  await f.bridge.pollThreads();
  assert.match(f.sent.at(-1), /1\..*first command/);
  await f.send("/approve 1");
  assert.equal(f.calls("approval")[0][1].requestId, "A");
  projection.turnItems.push(a.approval);
  assert.equal(pendingFromProjection(projection)[0].approval, null);
});

test("a file edit label cannot approve a command", async () => {
  const f = await start();
  request(f, "A", "edit");
  await f.bridge.pollThreads();
  await f.send("/approve");
  assert.deepEqual(f.calls("approval"), []);
  assert.match(f.sent.at(-1), /T3/);
});

test("missing approval details block both text and voice", async () => {
  const f = await start();
  request(f, "A");
  delete f.t3.runtimeRequests.get(f.id)[0].approval;
  await f.bridge.pollThreads();
  await f.send("/approve all");
  await f.send("批准第一项");
  await f.send("确认批准");
  assert.deepEqual(f.calls("approval"), []);
});

test("numeric thread codes take precedence over list indices", async () => {
  const f = await start();
  await f.send("/new second");
  const second = f.bridge.currentRecord().threadId;
  await f.send("/threads");
  await f.send("/use 000001");
  assert.equal(f.bridge.currentRecord().threadId, f.id);
  await f.send("/use 1");
  assert.equal(f.bridge.currentRecord().threadId, second);
});

test("ambiguous or missing numeric codes keep the selection", async () => {
  const f = await start();
  await f.send("/new second");
  const second = f.bridge.currentRecord().threadId;
  f.state.threadCodes["000001"] = "mcp:launch:0000019999";
  await f.send("/use 000001");
  assert.match(f.sent.at(-1), /匹配多个/);
  await f.send("/use 999999");
  assert.match(f.sent.at(-1), /未找到/);
  assert.equal(f.bridge.currentRecord().threadId, second);
});

test("numeric code works before listing threads", async () => {
  const f = await start();
  await f.send("/new second");
  await f.send("/use #000001");
  assert.equal(f.bridge.currentRecord().threadId, f.id);
});

function questions(f, ids) {
  const requests = ids.map((list, i) => [
    "req-" + i, list.map(id => ({ id, question: "Question " + i })),
  ]);
  f.t3.pending.set(f.id, new Map(requests));
}

test("question IDs are local to each request", async () => {
  const f = await start();
  questions(f, [["q0", "q1"], ["q0"]]);
  await f.bridge.pollThreads();
  await f.send("red\nlarge\nblue");
  const replies = f.calls("respond").map(([, args]) => args);
  assert.deepEqual(replies, [
    {
      threadId: f.id, requestId: "req-0", answers: { q0: "red", q1: "large" },
    },
    { threadId: f.id, requestId: "req-1", answers: { q0: "blue" } },
  ]);
});

test("a duplicate inside one request aborts the entire batch", async () => {
  const f = await start();
  questions(f, [["q0"], ["q1", "q1"]]);
  await f.send("red\nlarge\nblue");
  assert.deepEqual(f.calls("respond"), []);
  assert.match(f.sent.at(-1), /重复.*T3/);
});
