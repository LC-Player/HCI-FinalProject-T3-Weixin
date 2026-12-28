import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalRequest, createBridge, wechat,
} from "./bridge-fixture.mjs";
import { normalizeState } from "./bridge.mjs";

async function start(count = 1) {
  const f = createBridge({ independentDelivery: true });
  const send = text => f.bridge.handleMessage(wechat(text));
  await send("/project Reya");
  const ids = [];
  for (let i = 0; i < count; i++) {
    await send("/new task " + i);
    const id = f.bridge.currentRecord().threadId;
    ids.push(id);
    f.t3.threads.get(id).status = "running";
  }
  const flush = () => f.bridge.flushNotifications();
  const poll = () => f.bridge.pollThreads();
  const calls = name => f.t3.calls.filter(([kind]) => kind === name);
  await poll();
  await flush();
  return { ...f, ids, send, flush, poll, calls };
}

function ask(f, ...names) {
  const [id] = f.ids;
  f.t3.pending.set(id, new Map(names.map(name =>
    [name, [{ id: "q0", question: name }]])));
  const t = f.t3.threads.get(id);
  t.items.push({
    type: "user_input_request", status: "waiting",
    position: f.t3.nextPosition(t), runId: t.latestRunId,
  });
}

function approval(f, id) {
  f.t3.threads.get(id).pendingRequestCount = 1;
  f.t3.runtimeRequests.set(id, [approvalRequest(id, "command " + id)]);
}

function restart(f) {
  const state = normalizeState(structuredClone(f.state));
  return createBridge({ t3: f.t3, state }).bridge;
}

test("review guards stay within the selected project", async () => {
  const f = await start(2);
  await f.send("/status");
  ask(f, "color");
  await f.poll();
  await f.flush();
  await f.send("/project Notes");
  await f.send("first task");
  assert.equal(f.calls("launch").at(-1)[1].projectId, "p-notes");
});

test("background approval cannot authorize the selected thread", async () => {
  const f = await start(2);
  const [a, b] = f.ids;
  approval(f, b);
  await f.poll();
  await f.flush();
  approval(f, a);
  await f.poll();
  await f.flush();
  const bridge = restart(f);
  await bridge.handleMessage(wechat("/approve"));
  await bridge.handleMessage(wechat("/reject"));
  assert.deepEqual(f.calls("approval"), []);
  assert.match(f.sent.at(-1), /\/use 000001/);
  await bridge.handleMessage(wechat("/use 000001"));
  await bridge.handleMessage(wechat("/approve"));
  assert.deepEqual(f.calls("approval"), []);
  await bridge.handleMessage(wechat("/status"));
  await bridge.handleMessage(wechat("/approve"));
  assert.equal(f.calls("approval")[0][1].threadId, a);
});

test("background answers cannot become tasks in another thread", async () => {
  const f = await start(2);
  ask(f, "color", "size");
  await f.poll();
  await f.flush();
  await f.send("red\nlarge");
  assert.deepEqual(f.calls("send"), []);
  assert.deepEqual(f.calls("respond"), []);
  assert.match(f.sent.at(-1), /\/use 000001/);
  await f.send("/status");
  await f.flush();
  await f.send("continue");
  assert.equal(f.calls("send")[0][1].threadId, f.ids[1]);
});

test("unseen questions cannot consume ordinary messages", async () => {
  const f = await start();
  ask(f, "color");
  await f.send("before poll");
  await f.poll();
  f.bridge.outbox.send = async () => { throw Error("offline"); };
  await f.flush();
  await f.send("during outage");
  assert.deepEqual(f.calls("respond"), []);
  const bridge = restart(f);
  await bridge.flushNotifications();
  await bridge.handleMessage(wechat("red"));
  assert.deepEqual(f.calls("respond")[0][1].answers, { q0: "red" });
});

test("a resolved question cannot turn an answer into a task", async () => {
  const f = await start();
  ask(f, "color");
  await f.poll();
  await f.flush();
  f.t3.pending.delete(f.ids[0]);
  await f.poll();
  await f.send("red");
  assert.deepEqual(f.calls("send"), []);
  await f.send("/status");
  await f.send("late");
  assert.deepEqual(f.calls("send"), []);
  await f.flush();
  await f.send("continue");
  assert.equal(f.calls("send").length, 1);
});

test("replacement before polling requires fresh review", async () => {
  const f = await start();
  ask(f, "color");
  await f.poll();
  await f.flush();
  ask(f, "size");
  await f.send("red");
  assert.deepEqual(f.calls("respond"), []);
  await f.send("/status");
  await f.send("too early");
  assert.deepEqual(f.calls("respond"), []);
  await f.flush();
  await f.send("large");
  assert.equal(f.calls("respond")[0][1].requestId, "size");
});

test("the final question chunk must arrive before answering", async () => {
  const f = await start();
  ask(f, "color");
  const [q] = f.t3.pending.get(f.ids[0]).get("color");
  q.question = "color ".repeat(600);
  await f.poll();
  assert.ok(f.state.outbox.length > 1);
  const last = f.state.outbox.at(-1).id;
  f.bridge.outbox.send = async (_, id) => {
    if (id === last) throw Error("offline");
  };
  await f.flush();
  assert.equal(f.state.outbox.length, 1);
  await f.send("red");
  assert.deepEqual(f.calls("respond"), []);
  f.bridge.outbox.send = async () => {};
  await f.flush();
  await f.send("red");
  assert.equal(f.calls("respond").length, 1);
});

test("same IDs with different question text require review", async () => {
  const f = await start();
  ask(f, "color");
  await f.poll();
  await f.flush();
  const [q] = f.t3.pending.get(f.ids[0]).get("color");
  q.question = "size";
  await f.send("red");
  assert.deepEqual(f.calls("respond"), []);
});

test("automatic updates cannot retarget a multiline answer", async () => {
  const f = await start();
  ask(f, "color", "size");
  await f.poll();
  await f.flush();
  ask(f, "size", "color");
  await f.poll();
  await f.flush();
  await f.send("red\nlarge");
  assert.deepEqual(f.calls("respond"), []);
  await f.send("/status");
  await f.flush();
  await f.send("large\nred");
  const answers = f.calls("respond").map(([, a]) => a.answers.q0);
  assert.deepEqual(answers, ["large", "red"]);
});
