import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalRequest, createBridge, FakeWorkspace, setThreadActive, wechat,
} from "./bridge-fixture.mjs";

test("轮询推送执行、审批等待、继续执行和完成结果", async () => {
  const workspace = new FakeWorkspace();
  workspace.changesResult = {
    files: [
      { code: "M", path: "other.ts",
        untracked: false, hash: "same" },
    ],
    stats: {},
  };
  const { bridge, t3, state, sent, setNow } = createBridge({ workspace });
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 修改 README"));
  const threadId = Object.keys(state.threads)[0];
  const thread = t3.threads.get(threadId);
  setThreadActive(t3, threadId, { status: "running" });
  const baselineCount = sent.length;
  await bridge.pollThreads();
  assert.equal(sent.length, baselineCount);
  setNow(32_000);
  await bridge.pollThreads();
  assert.match(sent.at(-1), /执行中（项目 Reya）/);
  thread.pendingRequestCount = 1;
  t3.runtimeRequests.set(threadId, [
    approvalRequest("approval-1", "README.md", "edit"),
  ]);
  thread.items.push({
    position: t3.nextPosition(thread), type: "approval_request",
    status: "waiting", title: "edit", text: "README.md", itemId: "approval-1",
    runId: thread.latestRunId,
  });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /等待审批/);
  assert.match(sent.at(-1), /编辑文件：README\.md/);
  assert.match(sent.at(-1), /\/approve/);
  await bridge.pollThreads();
  assert.match(sent.at(-1), /等待审批/);
  thread.pendingRequestCount = 0;
  t3.runtimeRequests.delete(threadId);
  thread.items.at(-1).status = "completed";
  const beforeResume = sent.length;
  await bridge.pollThreads();
  assert.equal(sent.length, beforeResume);
  workspace.changesResult = {
    files: [
      { code: "M", path: "other.ts", untracked: false, hash: "same" },
      { code: "M", path: "README.md", untracked: false, hash: "changed" },
    ],
    stats: { "README.md": { added: 1, deleted: 1 } },
  };
  thread.items.push({
    position: t3.nextPosition(thread), type: "command_execution",
    status: "completed", title: "npm test", text: "$ npm test\nok",
    runId: thread.latestRunId,
  });
  thread.items.push({
    position: t3.nextPosition(thread), type: "assistant_message",
    status: "completed", text: "已更新 README。",
    runId: thread.latestRunId,
  });
  setThreadActive(t3, threadId, { status: "completed" });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /已更新 README。/);
  const done = sent.at(-1);
  assert.match(done, /本次改动：1 个文件/);
  assert.match(done, /M README\.md（\+1 -1）/);
  assert.doesNotMatch(done, /other\.ts/);
  assert.match(done, /命令执行：1 条（全部成功：npm test）/);
  assert.equal(state.threads[threadId].notifiedTerminal,
    `${thread.latestRunId}:completed`);
});

test("等待提问时微信回复直接回答问题", async () => {
  const { bridge, t3, state, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 请问我"));
  const threadId = Object.keys(state.threads)[0];
  const thread = t3.threads.get(threadId);
  const requestId = "req-1";
  t3.pending.set(threadId, new Map([[requestId, [{
    id: "question-0", header: "颜色", question: "喜欢红色还是蓝色？",
    options: [{ label: "红色" }, { label: "蓝色" }],
  }]]]));
  thread.items.push({
    position: t3.nextPosition(thread), type: "user_input_request",
    status: "waiting", title: "User input", text: "[]",
    runId: thread.latestRunId,
  });
  setThreadActive(t3, threadId, { status: "running" });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /等待你的回答/);
  assert.match(sent.at(-1), /喜欢红色还是蓝色/);
  const countBeforeAnswer = sent.length;
  await bridge.handleMessage(wechat("蓝色"));
  const respond = t3.calls.find(call => call[0] === "respond")[1];
  assert.deepEqual(respond.answers, { "question-0": "蓝色" });
  assert.equal(t3.calls.filter(call => call[0] === "send").length, 0);
  assert.equal(sent.length, countBeforeAnswer);
  await bridge.pollThreads();
  assert.equal(sent.length, countBeforeAnswer);
  thread.items.push({
    position: t3.nextPosition(thread), type: "assistant_message",
    status: "completed", text: "你选择了蓝色。",
    runId: thread.latestRunId,
  });
  setThreadActive(t3, threadId, { status: "completed" });
  await bridge.pollThreads();
  assert.equal(sent.at(-1), "你选择了蓝色。");
});

test("简短续聊发出受理回执和最终回复", async () => {
  const { bridge, t3, state, sent, setNow } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 先完成一轮"));
  const threadId = Object.keys(state.threads)[0];
  const thread = t3.threads.get(threadId);
  setThreadActive(t3, threadId, { status: "completed" });
  await bridge.pollThreads();
  const before = sent.length;
  await bridge.handleMessage(wechat("你好"));
  assert.equal(sent.length, before + 1);
  assert.match(sent.at(-1), /会话 000001 已受理$/);
  setThreadActive(t3, threadId, { status: "running" });
  setNow(10_000);
  await bridge.pollThreads();
  assert.equal(sent.length, before + 1);
  thread.items.push({
    position: t3.nextPosition(thread), type: "assistant_message",
    status: "completed", text: "你好，需要我做什么？",
    runId: thread.latestRunId,
  });
  setThreadActive(t3, threadId, { status: "completed" });
  await bridge.pollThreads();
  assert.equal(sent.length, before + 2);
  assert.equal(sent.at(-1), "你好，需要我做什么？");
});

test("耗时超过 30 秒仍未完成的线程只推送一次进度", async () => {
  const { bridge, t3, state, sent, setNow } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 长任务"));
  const threadId = Object.keys(state.threads)[0];
  setThreadActive(t3, threadId, { status: "running" });
  const before = sent.length;
  setNow(31_000);
  await bridge.pollThreads();
  assert.equal(sent.length, before + 1);
  assert.match(sent.at(-1), /会话 000001 执行中（项目 Reya）/);
  setNow(62_000);
  await bridge.pollThreads();
  assert.equal(sent.length, before + 1);
});
