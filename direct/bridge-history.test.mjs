import assert from "node:assert/strict";
import test from "node:test";
import { normalizeState } from "./bridge.mjs";
import {
  createBridge, FakeWorkspace, setThreadActive, wechat,
} from "./bridge-fixture.mjs";

test("/changes 与 /diff 返回工作区真实信息", async () => {
  const workspace = new FakeWorkspace();
  const { bridge, t3, state, sent } = createBridge({ workspace });
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 修改代码"));
  workspace.changesResult = {
    files: [
      { code: "M", path: "src/app.js",
        untracked: false, hash: "h1" },
      { code: "??", path: "notes.txt", untracked: true, hash: "h2" },
    ],
    stats: { "src/app.js": { added: 3, deleted: 1 } },
  };
  workspace.diffs["src/app.js"] =
    "--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-old\n+new\n";
  const threadId = Object.keys(state.threads)[0];
  const thread = t3.threads.get(threadId);
  await bridge.handleMessage(wechat("/changes"));
  assert.match(sent.at(-1), /本次任务改动（2 个文件）/);
  assert.match(sent.at(-1), /1\. M src\/app\.js（\+3 -1）/);
  assert.match(sent.at(-1), /2\. \?\? notes\.txt（未跟踪）/);
  await bridge.handleMessage(wechat("/changes all"));
  assert.match(sent.at(-1), /工作区改动（2 个文件）/);
  await bridge.handleMessage(wechat("/diff 1"));
  assert.match(sent.at(-1), /差异 src\/app\.js（第 1\/1 页）/);
  assert.match(sent.at(-1), /\+new/);
  await bridge.handleMessage(wechat("/diff notes.txt"));
  assert.match(sent.at(-1), /文件没有差异：notes\.txt/);
});

test("任务未改动文件时完成回执不列出任务前已有改动", async () => {
  const workspace = new FakeWorkspace();
  workspace.changesResult = {
    files: [
      { code: "M", path: "preexisting.ts",
        untracked: false, hash: "same" },
    ],
    stats: { "preexisting.ts": { added: 2, deleted: 0 } },
  };
  const { bridge, t3, state, sent } = createBridge({ workspace });
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 只读取文件"));
  const threadId = Object.keys(state.threads)[0];
  const thread = t3.threads.get(threadId);
  setThreadActive(t3, threadId, { status: "running" });
  await bridge.pollThreads();
  thread.items.push({
    position: t3.nextPosition(thread), type: "assistant_message",
    status: "completed", text: "标题是 README",
    runId: thread.latestRunId,
  });
  setThreadActive(t3, threadId, { status: "completed" });
  await bridge.pollThreads();
  const notice = sent.at(-1);
  assert.equal(notice, "标题是 README");
  assert.doesNotMatch(notice, /preexisting\.ts|本次改动|命令执行/);
  await bridge.handleMessage(wechat("/changes"));
  assert.match(sent.at(-1), /本次任务改动：无/);
  assert.match(sent.at(-1), /工作区另有 1 个任务前已有改动/);
});

test("/new 不带任务时等待下一条消息创建新会话", async () => {
  const { bridge, t3, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new"));
  assert.match(sent.at(-1), /发送任务内容将开始新会话/);
  await bridge.handleMessage(wechat("新的任务内容"));
  assert.equal(t3.calls.filter(call => call[0] === "launch").length, 1);
  assert.equal(t3.calls.find(call => call[0] === "launch")[1].message,
    "新的任务内容");
});

test("重启后沿用已处理消息与当前会话", async () => {
  const first = createBridge();
  const message = wechat("/project Reya");
  await first.bridge.handleMessage(message);
  await first.bridge.handleMessage(wechat("/new 任务一"));
  const persisted = JSON.parse(JSON.stringify(first.state));
  const second = createBridge({
    t3: first.t3, state: normalizeState(persisted),
  });
  assert.equal(await second.bridge.handleMessage(message), false);
  await second.bridge.handleMessage(wechat("继续任务"));
  assert.equal(first.t3.calls.filter(call => call[0] === "send").length, 1);
});

test("新建会话后旧会话继续被跟踪并推送完成结果", async () => {
  const { bridge, t3, state, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 任务一"));
  await bridge.handleMessage(wechat("/new 任务二"));
  const ids = Object.keys(state.threads);
  assert.equal(ids.length, 2);
  for (const id of ids) setThreadActive(t3, id, { status: "running" });
  await bridge.pollThreads();
  const first = t3.threads.get(ids[0]);
  first.items.push({
    position: t3.nextPosition(first), type: "assistant_message",
    status: "completed", text: "旧会话完成",
    runId: first.latestRunId,
  });
  setThreadActive(t3, ids[0], { status: "completed" });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /旧会话完成/);
  assert.equal(state.threads[ids[1]].status, "running");
});

test("同一线程续聊完成后只汇报最新一轮", async () => {
  const { bridge, t3, state, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 第一轮"));
  const threadId = Object.keys(state.threads)[0];
  const thread = t3.threads.get(threadId);
  thread.items.push({
    position: t3.nextPosition(thread), type: "assistant_message",
    status: "completed", text: "第一轮回复",
    runId: thread.latestRunId,
  });
  setThreadActive(t3, threadId, { status: "completed" });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /第一轮回复/);
  await bridge.handleMessage(wechat("第二轮任务"));
  thread.items.push({
    position: t3.nextPosition(thread), type: "assistant_message",
    status: "completed", text: "第二轮回复",
    runId: thread.latestRunId,
  });
  setThreadActive(t3, threadId, { status: "completed" });
  await bridge.pollThreads();
  const notice = sent.at(-1);
  assert.match(notice, /第二轮回复/);
  assert.doesNotMatch(notice, /第一轮回复/);
});
