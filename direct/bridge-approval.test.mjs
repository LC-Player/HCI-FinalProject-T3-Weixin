import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalRequest, createBridge, setThreadActive, wechat,
} from "./bridge-fixture.mjs";

test("等待审批时普通消息提示先到 T3 处理且不发送", async () => {
  const { bridge, t3, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 修改文件"));
  const threadId = Object.keys(bridge.state.threads)[0];
  const thread = t3.threads.get(threadId);
  thread.status = "running";
  thread.pendingRequestCount = 1;
  thread.items.push({
    position: t3.nextPosition(thread), type: "approval_request",
    status: "waiting", title: "edit", text: "README.md", itemId: "a1",
    runId: thread.latestRunId,
  });
  await bridge.handleMessage(wechat("继续"));
  assert.match(sent.at(-1), /操作失败：会话 000001 正在等待审批/);
  assert.match(sent.at(-1), /\/approve 或 \/reject/);
  assert.equal(t3.calls.filter(call => call[0] === "send").length, 0);
});

test("微信中批准与拒绝审批并推动线程继续", async () => {
  const { bridge, t3, state, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 执行任务"));
  const threadId = Object.keys(state.threads)[0];
  const thread = t3.threads.get(threadId);
  setThreadActive(t3, threadId, { status: "running", pendingRequestCount: 1 });
  t3.runtimeRequests.set(threadId, [
    approvalRequest("req-command", "node --version"),
  ]);
  thread.items.push({
    position: t3.nextPosition(thread), type: "approval_request",
    status: "waiting", title: "command",
    text: "node --version", itemId: "approval-cmd",
    runId: thread.latestRunId,
  });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /1\. 执行命令：node --version/);
  assert.match(sent.at(-1), /回复 \/approve 批准/);
  await bridge.handleMessage(wechat("/approve"));
  const approved = t3.calls.find(call => call[0] === "approval")[1];
  assert.deepEqual(approved, {
    threadId, requestId: "req-command", decision: "accept",
  });
  assert.match(sent.at(-1), /已批准会话 000001 的审批：执行命令：node --version/);
  const countAfterApprove = sent.length;
  await bridge.pollThreads();
  assert.equal(sent.length, countAfterApprove);

  setThreadActive(t3, threadId, { status: "running", pendingRequestCount: 1 });
  t3.runtimeRequests.set(threadId, [
    approvalRequest("req-edit", "README.md", "edit"),
  ]);
  thread.items.push({
    position: t3.nextPosition(thread), type: "approval_request",
    status: "waiting", title: "edit",
    text: "README.md", itemId: "approval-edit",
    runId: thread.latestRunId,
  });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /1\. 编辑文件：README\.md/);
  await bridge.handleMessage(wechat("/reject 不需要改这个文件"));
  const rejected = t3.calls.filter(call => call[0] === "approval").at(-1)[1];
  assert.deepEqual(rejected, {
    threadId, requestId: "req-edit", decision: "decline", feedback: "不需要改这个文件",
  });
  assert.match(sent.at(-1), /已拒绝会话 000001 的审批：编辑文件：README\.md（原因：不需要改这个文件）/);
});

test("/approve all 按顺序批准多项审批", async () => {
  const { bridge, t3, state, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 执行两个操作"));
  const threadId = Object.keys(state.threads)[0];
  const thread = t3.threads.get(threadId);
  setThreadActive(t3, threadId, { status: "running", pendingRequestCount: 2 });
  t3.runtimeRequests.set(threadId, [
    approvalRequest("req-edit", "README.md", "edit"),
    approvalRequest("req-cmd", "node --version"),
  ]);
  thread.items.push({
    position: t3.nextPosition(thread), type: "approval_request",
    status: "waiting", title: "edit", text: "README.md", itemId: "a1",
    runId: thread.latestRunId,
  });
  thread.items.push({
    position: t3.nextPosition(thread), type: "approval_request",
    status: "waiting", title: "command", text: "node --version", itemId: "a2",
    runId: thread.latestRunId,
  });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /1\. 编辑文件：README\.md/);
  assert.match(sent.at(-1), /2\. 执行命令：node --version/);
  assert.match(sent.at(-1), /\/approve all/);
  await bridge.handleMessage(wechat("/approve all"));
  const approvals = t3.calls
    .filter(call => call[0] === "approval")
    .map(call => call[1]);
  assert.deepEqual(approvals.map(item => [item.requestId, item.decision]),
    [["req-edit", "accept"], ["req-cmd", "accept"]]);
  assert.match(sent.at(-1), /已批准会话 000001 的 2 项审批/);
});

test("/stop 返回 T3 实际终态且不重复通知", async () => {
  const { bridge, t3, state, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 长任务"));
  const threadId = Object.keys(state.threads)[0];
  const thread = t3.threads.get(threadId);
  setThreadActive(t3, threadId, { status: "running" });
  const originalInterrupt = t3.interruptThread.bind(t3);
  t3.interruptThread = async (args) => {
    const result = await originalInterrupt(args);
    setThreadActive(t3, args.threadId, { status: "interrupted" });
    return result;
  };
  await bridge.handleMessage(wechat("/stop"));
  assert.match(sent.at(-1), /会话 000001 已停止（状态：已停止，T3: interrupted）/);
  const count = sent.length;
  await bridge.pollThreads();
  assert.equal(sent.length, count);
  assert.equal(thread.status, "interrupted");
});

test("完成结果包含失败说明与重试途径", async () => {
  const { bridge, t3, state, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 会失败的任务"));
  const threadId = Object.keys(state.threads)[0];
  const thread = t3.threads.get(threadId);
  thread.items.push({
    position: t3.nextPosition(thread), type: "command_execution",
    status: "failed", title: "npm test",
    text: "$ npm test\nError: test failed",
    runId: thread.latestRunId,
  });
  setThreadActive(t3, threadId, {
    status: "failed", error: { message: "Provider process exited" },
  });
  await bridge.pollThreads();
  const notice = sent.at(-1);
  assert.match(notice, /会话 000001 失败/);
  assert.match(notice, /原因：Provider process exited/);
  assert.match(notice, /1 条失败：npm test/);
  assert.match(notice, /可直接发送新消息重试/);
});
