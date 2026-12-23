import assert from "node:assert/strict";
import test from "node:test";

import { normalizeState } from "./bridge.mjs";
import { createBridge, setThreadActive, wechat } from "./bridge-fixture.mjs";

const ACCEPTED = "会话 000001 已受理";
const QUEUED = "会话 000001 排队中";

async function launch({ bridge, state }) {
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new Test"));
  return Object.keys(state.threads)[0];
}

test("a send receipt includes explicit queue delivery", async () => {
  const fixture = createBridge();
  const { bridge, t3, sent, setNow } = fixture;
  const threadId = await launch(fixture);
  const send = t3.sendThread.bind(t3);
  t3.sendThread = async args => {
    const result = await send(args);
    setThreadActive(t3, threadId, { status: "queued" });
    return { ...result, delivery: "queued", runId: undefined };
  };

  const before = sent.length;
  await bridge.handleMessage(wechat("Queued task"));
  await bridge.pollThreads();
  setNow(40_000);
  await bridge.pollThreads();
  assert.deepEqual(sent.slice(before), [ACCEPTED + " · 排队中"]);
});

test("a later exact queue status is sent once across restart", async () => {
  const first = createBridge();
  const { bridge, t3, state, sent, setNow } = first;
  const threadId = await launch(first);
  const before = sent.length;

  setNow(40_000);
  await bridge.pollThreads();
  setThreadActive(t3, threadId, { status: "starting" });
  await bridge.pollThreads();
  assert.deepEqual(sent.slice(before), []);

  setThreadActive(t3, threadId, { status: "queued" });
  await bridge.pollThreads();
  await bridge.pollThreads();
  assert.deepEqual(sent.slice(before), [QUEUED]);

  const second = createBridge({ t3, state: normalizeState(state) });
  second.setNow(80_000);
  await second.bridge.pollThreads();
  assert.deepEqual(second.sent, []);

  await second.bridge.handleMessage(wechat("New turn"));
  setThreadActive(t3, threadId, { status: "queued" });
  await second.bridge.pollThreads();
  assert.deepEqual(second.sent, [ACCEPTED, QUEUED]);
});

async function verifyFastCompletion(status, acceptance) {
  const fixture = createBridge({ independentDelivery: true });
  const { bridge, state, t3, sent } = fixture;
  const start = t3.launchThread.bind(t3);
  t3.launchThread = async args => {
    const result = await start(args);
    const thread = t3.threads.get(result.threadId);
    thread.items.push({
      position: 1, type: "assistant_message", status: "completed",
      text: "Fast result", runId: result.runId,
    });
    setThreadActive(t3, result.threadId, { status: "completed" });
    return { ...result, status };
  };

  await launch(fixture);
  await bridge.pollThreads();
  assert.deepEqual(sent, []);
  assert.deepEqual(
    state.outbox.slice(-2).map(item => item.text),
    [acceptance, "Fast result"],
  );
  await bridge.flushNotifications();
  assert.deepEqual(sent.slice(-2), [acceptance, "Fast result"]);
}

test("running acceptance precedes a fast terminal reply", async () => {
  await verifyFastCompletion("running", ACCEPTED + " · 执行中");
});

test("a terminal receipt still gets one activity read", async () => {
  await verifyFastCompletion("completed", ACCEPTED);
});

for (const status of ["idle", "unknown", undefined]) {
  test(`task status polling stops at ${status}`, async () => {
    const fixture = createBridge();
    const { bridge, t3, sent } = fixture;
    const threadId = await launch(fixture);
    setThreadActive(t3, threadId, { status });
    const pollThread = bridge.pollThread.bind(bridge);
    let statusPolls = 0;
    bridge.pollThread = async record => {
      statusPolls++;
      await pollThread(record);
    };

    await bridge.pollThreads();
    await bridge.pollThreads();
    assert.equal(statusPolls, 1);
    assert.equal(sent.at(-1), ACCEPTED);
  });
}

test("activity waits for a lost send response to recover", async () => {
  const first = createBridge();
  const { bridge, t3, state, sent } = first;
  const threadId = await launch(first);
  const previous = structuredClone(t3.threads.get(threadId));
  previous.status = "running";
  previous.activeRunId = previous.latestRunId;
  const before = sent.length;
  const send = t3.sendThread.bind(t3);
  t3.prepareMutation = async () => ({ mode: "extended", scope: "test" });
  t3.canReplayMutation = () => true;
  t3.sendThread = async args => {
    const { threadId, runId } = await send(args);
    t3.lookupMutation = async () => ({ status: "accepted", threadId, runId });
    setThreadActive(t3, threadId, { status: "queued" });
    throw new Error("T3 response lost");
  };

  const message = wechat("Recover this send");
  await bridge.handleMessage(message);
  await bridge.pollThreads();
  assert.equal(sent.length, before);

  const second = createBridge({ t3, state: normalizeState(state) });
  second.setNow(45_000);
  await second.bridge.recoverPending();
  await second.bridge.recoverPending();
  assert.equal(await second.bridge.handleMessage(message), false);
  assert.deepEqual(second.sent, [ACCEPTED]);

  const current = t3.threads.get(threadId);
  const [queuedRun] = current.recentRuns;
  queuedRun.status = "queued";
  const read = t3.readThread.bind(t3);
  t3.readThread = async args => {
    const result = await read(args);
    return {
      ...result,
      thread: { ...previous, latestRunId: queuedRun.runId },
    };
  };
  await second.bridge.pollThreads();
  assert.deepEqual(second.sent, [ACCEPTED, QUEUED]);
  assert.equal(t3.calls.filter(([kind]) => kind === "send").length, 1);
});

test("acceptance survives a failed final checkpoint", async () => {
  let persisted;
  let blockAcceptance = true;
  const save = async state => {
    const hasAcceptance = state.outbox.some(item => item.text === ACCEPTED);
    if (blockAcceptance && hasAcceptance) throw new Error("write failed");
    persisted = structuredClone(state);
  };
  const first = createBridge({ save });
  await assert.rejects(launch(first), /write failed/);
  assert.equal(first.sent.includes(ACCEPTED), false);
  assert.equal(first.t3.threads.size, 1);

  blockAcceptance = false;
  const second = createBridge({
    t3: first.t3, state: normalizeState(persisted), save,
  });
  await second.bridge.recoverPending();
  await second.bridge.recoverPending();
  assert.equal(first.t3.threads.size, 1);
  assert.deepEqual(second.sent, [ACCEPTED]);
});

test("a rejected lookup emits no acceptance", async () => {
  const { bridge, t3, sent, setNow } = createBridge();
  t3.prepareMutation = async () => ({ mode: "extended", scope: "test" });
  t3.canReplayMutation = () => true;
  t3.launchThread = async () => { throw new Error("T3 response lost"); };
  t3.lookupMutation = async () => ({ status: "rejected" });
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new Rejected"));
  const before = sent.length;

  setNow(8_000);
  await bridge.recoverPending();
  await bridge.recoverPending();
  assert.equal(t3.threads.size, 0);
  assert.equal(sent.length, before + 1);
  assert.equal(sent.at(-1), "T3 已拒绝此操作。");
});
