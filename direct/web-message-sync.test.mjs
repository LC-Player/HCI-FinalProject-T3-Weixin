import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizeState } from "./bridge.mjs";
import { createBridge, setThreadActive, wechat } from "./bridge-fixture.mjs";

const FIRST_TICK = 20_000;

async function openThread(bridge, t3, name) {
  await bridge.handleMessage(wechat(`/new ${name}`));
  return [...t3.threads.values()].at(-1);
}

async function setup(options) {
  const fixture = createBridge(options);
  const { bridge, t3 } = fixture;
  await bridge.handleMessage(wechat("/project Reya"));
  const thread = await openThread(bridge, t3, "First thread");
  await finishTurn(fixture, thread);
  return { ...fixture, thread };
}

async function finishTurn(fixture, thread) {
  setThreadActive(fixture.t3, thread.threadId, { status: "completed" });
  await fixture.bridge.pollThreads();
}

function addActivity(thread, fields) {
  const position = thread.items.at(-1).position + 1;
  const item = {
    position, itemId: `item-${position}`, status: "completed",
    visibility: "local", sourceThreadId: thread.threadId, ...fields,
  };
  thread.items.push(item);
  return item;
}

function addWebPrompt(thread, messageId, text, fields = {}) {
  return addActivity(thread, {
    type: "user_message", createdBy: "user", creationSource: "web",
    runId: thread.latestRunId, messageId, text, ...fields,
  });
}

function addRun(thread, runId, status) {
  thread.latestRunId = runId;
  thread.status = status;
  thread.recentRuns.unshift({ runId, status });
}

function webNotices(messages) {
  return messages.filter(text => text.startsWith("[T3 Web "));
}

test("relay verified local Web prompts even with equal text", async () => {
  const { bridge, sent, thread, setNow } = await setup();
  const text = "  repeat this text\nwith a line break  ";
  addRun(thread, "current-run", "running");
  addWebPrompt(thread, "public-mcp", text, {
    createdBy: "agent", creationSource: "mcp",
  });
  addWebPrompt(thread, "ambiguous", text, { createdBy: null });
  addWebPrompt(thread, "forked", text, {
    sourceThreadId: "different-thread", visibility: "inherited",
  });
  addWebPrompt(thread, "web-positive", text);
  addWebPrompt(thread, "web-second", text);
  setNow(FIRST_TICK);
  await bridge.pollThreads();
  assert.deepEqual(webNotices(sent), [
    `[T3 Web 000001 #webpos]\n${text}`,
    `[T3 Web 000001 #websec]\n${text}`,
  ]);
});

test("failed checkpoint rolls back cursor and pending delivery", async () => {
  let snapshot;
  let failWrite = false;
  const first = await setup({
    save: async state => {
      if (failWrite) throw new Error("local write failed");
      snapshot = state;
    },
  });
  const { bridge, sent, state, thread, setNow, t3 } = first;
  const checkpoint = state.webSelection.position;
  addRun(thread, "pending-web", "running");
  const prompt = addWebPrompt(thread, "retry-prompt", "retain me");
  setNow(FIRST_TICK);
  failWrite = true;
  await assert.rejects(bridge.pollThreads(), /local write failed/);
  assert.equal(state.webSelection.position, checkpoint);
  assert.deepEqual(webNotices(sent), []);
  failWrite = false;
  await bridge.pollThreads();
  assert.equal(snapshot.webSelection.position, prompt.position);
  assert.equal(webNotices(sent).length, 1);

  const restarted = createBridge({ t3, state: normalizeState(snapshot) });
  addWebPrompt(thread, prompt.messageId, prompt.text);
  await restarted.bridge.pollThreads();
  assert.deepEqual(webNotices(restarted.sent), []);
});

test("Web delivery retries with the same ID after restart", async () => {
  let snapshot;
  const attempted = [];
  const first = await setup({
    independentDelivery: true,
    save: async value => { snapshot = value; },
    send: async (text, id) => {
      if (!text.startsWith("[T3 Web ")) return;
      attempted.push({ text, id });
      throw new Error("WeChat temporarily unavailable");
    },
  });
  const { bridge, thread, setNow, t3 } = first;
  addRun(thread, "pending-web", "running");
  addWebPrompt(thread, "delivery", "persist me");
  setNow(FIRST_TICK);
  await bridge.pollThreads();
  await bridge.flushNotifications();
  assert.equal(attempted.length, 1);
  assert.equal(snapshot.outbox.length, 1);

  const delivered = [];
  const restarted = createBridge({
    t3, independentDelivery: true, state: normalizeState(snapshot),
    send: async (text, id) => { delivered.push({ text, id }); },
  });
  await restarted.bridge.pollThreads();
  await restarted.bridge.flushNotifications();
  assert.deepEqual(delivered, attempted);
});

test("revisiting a thread checkpoints its existing Web history", async () => {
  const fixture = await setup();
  const { bridge, t3, sent, thread: first, setNow } = fixture;
  const second = await openThread(bridge, t3, "Second thread");
  await finishTurn(fixture, second);
  addWebPrompt(first, "unselected-prompt", "history");
  await bridge.handleMessage(wechat(`/use ${first.threadId}`));
  addRun(first, "new-web", "running");
  addWebPrompt(first, "selected-prompt", "new prompt");
  setNow(FIRST_TICK);
  await bridge.pollThreads();
  assert.deepEqual(webNotices(sent), [
    "[T3 Web 000001 #select]\nnew prompt",
  ]);
});

test("an older gateway checkpoint starts from current activity", async () => {
  const { t3, state, thread } = await setup();
  const prior = structuredClone(state);
  delete prior.webSelection;
  delete prior.threads[thread.threadId].webSeen;
  delete prior.threads[thread.threadId].webPending;
  delete prior.threads[thread.threadId].webCompletedRuns;
  addWebPrompt(thread, "historic", "old prompt");
  const { bridge, sent, setNow } = createBridge({
    t3, state: normalizeState(prior),
  });
  await bridge.pollThreads();
  addRun(thread, "post-upgrade", "running");
  addWebPrompt(thread, "after-upgrade", "new prompt");
  setNow(FIRST_TICK);
  await bridge.pollThreads();
  assert.deepEqual(webNotices(sent), [
    "[T3 Web 000001 #afteru]\nnew prompt",
  ]);
});

test("terminal thread relays a Web prompt and its exact run", async () => {
  const fixture = await setup();
  const { bridge, sent, thread, setNow, t3 } = fixture;
  addRun(thread, "web-run", "queued");
  const prompt = addWebPrompt(thread, "web-turn", "queued prompt", {
    runId: null,
  });
  await bridge.pollThreads();
  assert.deepEqual(webNotices(sent), []);
  setNow(FIRST_TICK);
  await bridge.pollThreads();
  assert.equal(webNotices(sent).length, 1);
  prompt.runId = "web-run";
  thread.recentRuns[0].status = "completed";
  const answer = "same turn reply ".repeat(200);
  addActivity(thread, {
    type: "assistant_message", runId: "web-run", text: answer,
  });
  addRun(thread, "unrelated", "completed");
  addUnrelatedActivity(thread);
  setThreadActive(t3, thread.threadId, { status: "completed" });
  await bridge.pollThreads();
  await bridge.pollThreads();
  const messages = webNotices(sent);
  assert.equal(messages.length, 2);
  assert.equal(messages[1].split("\n")[1], answer);
  assert.match(messages[1], /^\[T3 Web 000001 #webtur\]/);
});

function addUnrelatedActivity(thread) {
  for (let index = 0; index < 105; index++) {
    addActivity(thread, {
      type: "assistant_message", runId: "unrelated", text: "unrelated result",
    });
  }
}

test("Web run result survives switching to another thread", async () => {
  const fixture = await setup();
  const { bridge, sent, thread, t3, setNow } = fixture;
  addRun(thread, "web-background", "running");
  addWebPrompt(thread, "background", "keep following");
  setNow(FIRST_TICK);
  await bridge.pollThreads();
  await openThread(bridge, t3, "Second thread");
  addActivity(thread, {
    type: "assistant_message", runId: "web-background", text: "finished",
  });
  addWebPrompt(thread, "unselected", "do not mirror this");
  await finishTurn(fixture, thread);
  assert.equal(webNotices(sent).length, 2);
  assert.match(webNotices(sent)[1], /#backgr\].*\nfinished$/);
  assert.equal(sent.filter(text => text.endsWith("finished")).length, 1);
});

test("activity pages preserve order and keep complete Web text", async () => {
  const { bridge, sent, state, thread, setNow } = await setup();
  addRun(thread, "long-turn", "running");
  const text = "one\n😀 two  ".repeat(2_000);
  const first = addWebPrompt(thread, "one-first", text);
  addUnrelatedActivity(thread);
  const second = addWebPrompt(thread, "two-second", "second prompt");
  setNow(FIRST_TICK);
  await bridge.pollThreads();
  assert.deepEqual(webNotices(sent), [
    `[T3 Web 000001 #onefir]\n${text}`,
    "[T3 Web 000001 #twosec]\nsecond prompt",
  ]);
  assert.ok(second.position - first.position > 100);
  assert.equal(state.webSelection.position, second.position);
});
