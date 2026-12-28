import assert from "node:assert/strict";
import test from "node:test";

import { createBridge, setThreadActive, wechat } from "./bridge-fixture.mjs";

async function running(options) {
  const fixture = createBridge(options);
  const { bridge, t3 } = fixture;
  const send = text => bridge.handleMessage(wechat(text));
  await send("/project Reya");
  await send("/new test");
  const { threadId } = bridge.currentRecord();
  setThreadActive(t3, threadId, { status: "running" });
  await bridge.pollThreads();
  const thread = t3.threads.get(threadId);
  const decisions = () => t3.calls.filter(([kind]) => kind === "approval");
  function pending(...ids) {
    thread.pendingRequestCount = ids.length;
    t3.runtimeRequests.set(threadId, ids.map(id => ({
      id, kind: "command", status: "pending",
    })));
  }
  return { ...fixture, send, threadId, thread, decisions, pending };
}

const commands = ["/approve", "/approve 1", "/reject 1", "/approve all"];
for (const command of commands) {
  test(command + " refuses a replaced request until /status", async () => {
    const f = await running();
    f.pending("A");
    await f.bridge.pollThreads();
    f.pending("B");
    await f.send(command);
    assert.deepEqual(f.decisions(), []);
    assert.match(f.sent.at(-1), /\/status/);
    await f.send("/status");
    await f.send(command);
    assert.equal(f.decisions().length, 1);
    assert.equal(f.decisions()[0][1].requestId, "B");
  });
}

test("polling cannot authorize a replacement before review", async () => {
  const f = await running();
  f.pending("A");
  await f.bridge.pollThreads();
  f.pending("B", "C");
  await f.bridge.pollThreads();
  assert.match(f.sent.at(-1), /\/status/);
  await f.send("/approve all");
  assert.deepEqual(f.decisions(), []);
  await f.send("/status");
  await f.send("/approve 2");
  assert.equal(f.decisions()[0][1].requestId, "C");
});

test("a restart retains the reviewed request identity", async () => {
  const f = await running();
  f.pending("A");
  await f.bridge.pollThreads();
  const { bridge } = createBridge({
    t3: f.t3, state: structuredClone(f.state),
  });
  f.pending("B");
  await bridge.handleMessage(wechat("/approve"));
  assert.deepEqual(f.decisions(), []);
  await bridge.handleMessage(wechat("/status"));
  await bridge.handleMessage(wechat("/reject 1 reason"));
  assert.equal(f.decisions()[0][1].feedback, "reason");
  assert.equal(f.decisions()[0][1].requestId, "B");
});

test("an approval must be shown before accepting it", async () => {
  const f = await running();
  f.pending("A");
  await f.send("/approve");
  assert.deepEqual(f.decisions(), []);
});

test("a reordered list cannot redirect an approval", async () => {
  const f = await running();
  f.pending("A", "B");
  await f.bridge.pollThreads();
  f.pending("B", "A");
  await f.send("/approve 1");
  assert.deepEqual(f.decisions(), []);
});

for (const arg of ["nonsense", "1 extra", "all extra", "-1", "0"]) {
  test("reject invalid /approve " + arg, async () => {
    const f = await running();
    f.pending("A");
    await f.bridge.pollThreads();
    await f.send("/approve " + arg);
    assert.deepEqual(f.decisions(), []);
  });
}

async function raceStop(status) {
  const f = await running();
  const { t3, thread, threadId, sent } = f;
  const interrupt = t3.interruptThread.bind(t3);
  t3.interruptThread = async args => {
    const result = await interrupt(args);
    thread.items.push({
      type: "assistant_message", position: t3.nextPosition(thread),
      runId: thread.latestRunId, text: "FINAL_RESULT", status: "completed",
    });
    setThreadActive(t3, threadId, {
      status, error: { message: "FAIL_REASON" },
    });
    return result;
  };
  sent.length = 0;
  await f.send("/stop");
  await f.bridge.pollThreads();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes("T3: " + status));
  assert.match(sent[0], /FINAL_RESULT/);
  return sent[0];
}

test("completion racing stop returns the final reply once", async () => {
  await raceStop("completed");
});

test("failure racing stop includes the cause and retry advice", async () => {
  const reply = await raceStop("failed");
  assert.match(reply, /FAIL_REASON/);
  assert.match(reply, /重试/);
});
