import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Bridge, normalizeState } from "./bridge.mjs";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

class FakeT3 {
  constructor() {
    this.projects = [
      { id: "p-reya", title: "Reya", workspaceRoot: "C:\\projects\\Reya", defaultModelSelection: null },
      { id: "p-notes", title: "Notes", workspaceRoot: "D:\\work\\Notes", defaultModelSelection: null },
    ];
    this.threads = new Map();
    this.calls = [];
    this.pending = new Map();
    this.runtimeRequests = new Map();
    this.sequence = 0;
    this.launchSequence = 0;
  }

  async projectList() { return clone(this.projects); }
  async projectRead(projectId) { return clone(this.projects.find(project => project.id === projectId)); }
  async addProject(path, title) {
    const project = { id: `p-${++this.sequence}`, title, workspaceRoot: path, defaultModelSelection: null };
    this.projects.push(project);
    return { projectId: project.id, output: `Added project ${project.id}` };
  }

  async capabilities() {
    return {
      runtimeMode: "full-access",
      providers: [
        { providerInstanceId: "codex", displayName: "Codex", models: [], constraints: ["Provider instance is disabled."] },
        { providerInstanceId: "claudeAgent", displayName: "Claude", models: [{ id: "claude-opus-5-5" }, { id: "claude-haiku-5-5" }], constraints: [] },
        { providerInstanceId: "opencode", displayName: "OpenCode", models: [{ id: "opencode/big-pickle" }, { id: "opencode/deepseek-v4.1-flash-free" }], constraints: [] },
      ],
    };
  }

  async configureThread(threadId, selection) {
    const thread = this.threads.get(threadId);
    if (selection) {
      thread.providerInstanceId = selection.instanceId;
      thread.model = selection.model;
      thread.options = selection.options;
    }
    return { threadId, runtimeMode: thread.runtimeMode,
      modelSelection: { instanceId: thread.providerInstanceId, model: thread.model, options: thread.options } };
  }

  async setRuntimeMode(threadId, mode) {
    this.threads.get(threadId).runtimeMode = mode;
  }

  async launchThread(args) {
    this.calls.push(["launch", args]);
    const threadId = `mcp:launch:${String(++this.launchSequence).padStart(6, "0")}0000`;
    const runId = `run:${threadId}:ordinal:1`;
    const thread = {
      threadId, projectId: args.projectId, title: args.title, link: `https://app.t3.codes/threads/env/${encodeURIComponent(threadId)}`,
      status: "preparing", providerInstanceId: args.modelSelection.instanceId, model: args.modelSelection.model,
      options: args.modelSelection.options, runtimeMode: args.runtimeMode, pendingRequestCount: 0, latestRunId: runId, activeRunId: runId, runCount: 1,
      itemCount: 1, recentRuns: [{ runId, ordinal: 1, status: "running", requestedAt: "2026-12-20T00:00:00.000Z", startedAt: "2026-12-20T00:00:00.000Z", completedAt: null }],
      items: [{ position: 0, type: "user_message", status: "completed", text: args.message, runId }],
    };
    this.threads.set(threadId, thread);
    return { threadId, link: thread.link, projectId: args.projectId, modelSelection: args.modelSelection, runId, status: "preparing" };
  }

  async sendThread(args) {
    this.calls.push(["send", args]);
    for (const thread of this.threads.values()) {
      if (thread.threadId !== args.threadId) continue;
      const nextOrdinal = thread.runCount + 1;
      const runId = `run:${thread.threadId}:ordinal:${nextOrdinal}`;
      thread.runCount = nextOrdinal;
      thread.latestRunId = runId;
      thread.activeRunId = runId;
      thread.status = "starting";
      thread.recentRuns.unshift({ runId, ordinal: nextOrdinal, status: "running", requestedAt: "2026-12-20T00:00:00.000Z", startedAt: "2026-12-20T00:00:00.000Z", completedAt: null });
      thread.items.push({ position: this.nextPosition(thread), type: "user_message", status: "completed", text: args.message, runId });
      return { threadId: thread.threadId, link: thread.link, messageId: `m-${nextOrdinal}`, runId, status: "starting", delivery: "started" };
    }
    throw new Error("thread not found");
  }

  nextPosition(thread) {
    return Math.max(-1, ...thread.items.map(item => item.position)) + 1;
  }

  async readThread({ threadId, view = "activity", afterPosition, beforePosition, limit = 100 }) {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error("thread not found");
    let items = clone(thread.items);
    if (view === "messages") items = items.filter(item => ["user_message", "assistant_message"].includes(item.type));
    if (afterPosition !== undefined) items = items.filter(item => item.position > afterPosition);
    if (beforePosition !== undefined) items = items.filter(item => item.position < beforePosition);
    const window = items.slice(-limit);
    return {
      thread: clone({ ...thread, pendingRequestCount: this.pending.get(threadId)?.size || thread.pendingRequestCount || 0 }),
      recentRuns: clone(thread.recentRuns), items: window,
      nextPosition: window.length ? window.at(-1).position + 1 : -1,
      earlierPosition: items.length > window.length ? window[0].position : null,
      hasMore: false,
    };
  }

  async listThreads(projectId, limit = 10) {
    const threads = [...this.threads.values()].filter(thread => thread.projectId === projectId).slice(-limit).reverse();
    return { projectId, threads: clone(threads), total: threads.length, nextCursor: null };
  }

  async pendingList(threadId) { return { requestIds: [...(this.pending.get(threadId)?.keys() ?? [])] }; }
  async pendingRead(threadId, requestId) { return { requestId, questions: clone(this.pending.get(threadId).get(requestId)) }; }
  async pendingRespond(threadId, requestId, answers) {
    this.calls.push(["respond", { threadId, requestId, answers }]);
    this.pending.get(threadId).delete(requestId);
    const thread = this.threads.get(threadId);
    for (const item of thread.items) if (item.type === "user_input_request" && item.status === "waiting") item.status = "completed";
    return { sequence: 1 };
  }

  async interruptThread(args) {
    this.calls.push(["interrupt", args]);
    const thread = this.threads.get(args.threadId);
    if (!thread) throw new Error("thread not found");
    return { threadId: args.threadId, runId: thread.latestRunId, status: "interrupt_requested" };
  }

  async pendingRuntimeRequests(threadId) {
    return clone(this.runtimeRequests.get(threadId) ?? []);
  }

  async respondApproval(args) {
    this.calls.push(["approval", args]);
    const requests = this.runtimeRequests.get(args.threadId) ?? [];
    this.runtimeRequests.set(args.threadId, requests.filter(request => request.id !== args.requestId));
    const thread = this.threads.get(args.threadId);
    if (thread) {
      thread.pendingRequestCount = Math.max(0, (thread.pendingRequestCount ?? 0) - 1);
      for (const item of thread.items) if (item.type === "approval_request" && item.status === "waiting") item.status = "completed";
    }
    return { sequence: 1 };
  }
}

class FakeWorkspace {
  constructor() {
    this.changesResult = { files: [], stats: {} };
    this.diffs = {};
  }
  async snapshot() { return clone(this.changesResult.files); }
  async changes() { return clone(this.changesResult); }
  async diff(root, file) { return this.diffs[file] ?? ""; }
}

function createBridge(overrides = {}) {
  const t3 = overrides.t3 ?? new FakeT3();
  const workspace = overrides.workspace ?? new FakeWorkspace();
  const sent = [];
  const errors = [];
  const state = overrides.state ?? normalizeState(null);
  let now = 1_000;
  const bridge = new Bridge({
    t3, workspace, state,
    save: async () => {},
    send: async (text) => { sent.push(text); },
    ownerId: "owner",
    log: { error: message => errors.push(message) },
    now: () => now,
  });
  return { bridge, t3, workspace, state, sent, errors, setNow: value => { now = value; } };
}

let inboundCounter = 100;
function wechat(text, extra = {}) {
  return {
    from_user_id: "owner", message_type: 1, message_state: 2, message_id: String(++inboundCounter),
    context_token: "ctx-token", item_list: [{ type: 1, text_item: { text } }],
    ...extra,
  };
}

function setThreadActive(t3, threadId, patch) {
  const thread = t3.threads.get(threadId);
  Object.assign(thread, patch);
  if (patch.status && ["completed", "failed", "interrupted", "cancelled"].includes(patch.status)) {
    const run = thread.recentRuns.find(item => item.runId === thread.latestRunId);
    if (run) { run.status = patch.status; run.completedAt = "2026-12-20T00:01:05.000Z"; }
    thread.activeRunId = null;
  }
}

test("路径开头的第一条消息登记项目并原样创建线程", async () => {
  const { bridge, t3, sent } = createBridge();
  const directory = mkdtempSync(join(tmpdir(), "wx-bridge-"));
  try {
    const task = `${directory} 修复登录\n  保留缩进`;
    await bridge.handleMessage(wechat(task));
    const launch = t3.calls.find(call => call[0] === "launch")[1];
    const project = t3.projects.find(item => item.id === launch.projectId);
    assert.equal(project.workspaceRoot, directory);
    assert.equal(launch.message, "修复登录\n  保留缩进");
    assert.equal(launch.runtimeMode, "approval-required");
    assert.deepEqual(launch.modelSelection, { instanceId: "claudeAgent", model: "claude-opus-5-5" });
    assert.equal(sent.length, 0);
    assert.equal(bridge.state.activeProjectId, project.id);
    assert.equal(Object.keys(bridge.state.threads).length, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("存在当前会话时普通消息直接续聊，无需命令", async () => {
  const { bridge, t3, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("检查 README"));
  const threadId = Object.keys(bridge.state.threads)[0];
  await bridge.handleMessage(wechat("请说明修改了哪些行\n第二行"));
  const send = t3.calls.find(call => call[0] === "send")[1];
  assert.equal(send.threadId, threadId);
  assert.equal(send.message, "请说明修改了哪些行\n第二行");
  assert.equal(sent.length, 1);
  assert.match(sent[0], /当前项目：Reya/);
});

test("同一消息 ID 重放只处理一次", async () => {
  const { bridge, t3, sent } = createBridge();
  const message = wechat("/project Reya");
  assert.equal(await bridge.handleMessage(message), true);
  const before = sent.length;
  assert.equal(await bridge.handleMessage(message), false);
  assert.equal(sent.length, before);
  assert.equal(t3.calls.filter(call => call[0] === "launch").length, 0);
});

test("新会话不会覆盖旧会话，/threads 与 /use 可切换", async () => {
  const { bridge, t3, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("第一个任务"));
  await bridge.handleMessage(wechat("/new 第二个任务"));
  assert.equal(Object.keys(bridge.state.threads).length, 2);
  assert.equal(t3.calls.filter(call => call[0] === "launch").length, 2);
  await bridge.handleMessage(wechat("/threads"));
  assert.match(sent.at(-1), /1\. 000002/);
  assert.match(sent.at(-1), /2\. 000001/);
  await bridge.handleMessage(wechat("/use 2"));
  assert.match(sent.at(-1), /已切换到会话 000001/);
  const active = bridge.state.activeThreadByProject["p-reya"];
  assert.match(active, /000001/);
});

test("Provider 选择路由到两种已登记 Provider", async () => {
  const { bridge, t3, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/provider opencode deepseek-v4.1-flash-free"));
  assert.match(sent.at(-1), /当前 Provider：OpenCode（opencode）· opencode\/deepseek-v4\.1-flash-free/);
  await bridge.handleMessage(wechat("/new 第一个任务"));
  await bridge.handleMessage(wechat("/provider claude haiku"));
  assert.match(sent.at(-1), /Claude（claudeAgent）· claude-haiku-5-5/);
  await bridge.handleMessage(wechat("/new 第二个任务"));
  const launches = t3.calls.filter(call => call[0] === "launch").map(call => call[1].modelSelection);
  assert.deepEqual(launches, [
    { instanceId: "opencode", model: "opencode/deepseek-v4.1-flash-free" },
    { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
  ]);
});

test("轮询推送执行、审批等待、继续执行和完成结果", async () => {
  const workspace = new FakeWorkspace();
  workspace.changesResult = { files: [{ code: "M", path: "other.ts", untracked: false, hash: "same" }], stats: {} };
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
  thread.items.push({ position: t3.nextPosition(thread), type: "approval_request", status: "waiting", title: "edit", text: "README.md", itemId: "approval-1", runId: thread.latestRunId });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /等待审批/);
  assert.match(sent.at(-1), /编辑文件：README\.md/);
  assert.match(sent.at(-1), /\/approve/);
  await bridge.pollThreads();
  assert.match(sent.at(-1), /等待审批/);
  thread.pendingRequestCount = 0;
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
  thread.items.push({ position: t3.nextPosition(thread), type: "command_execution", status: "completed", title: "npm test", text: "$ npm test\nok", runId: thread.latestRunId });
  thread.items.push({ position: t3.nextPosition(thread), type: "assistant_message", status: "completed", text: "已更新 README。", runId: thread.latestRunId });
  setThreadActive(t3, threadId, { status: "completed" });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /已更新 README。/);
  const done = sent.at(-1);
  assert.match(done, /本次改动：1 个文件/);
  assert.match(done, /M README\.md（\+1 -1）/);
  assert.doesNotMatch(done, /other\.ts/);
  assert.match(done, /命令执行：1 条（全部成功：npm test）/);
  assert.equal(state.threads[threadId].notifiedTerminal, `${thread.latestRunId}:completed`);
});

test("等待提问时微信回复直接回答问题", async () => {
  const { bridge, t3, state, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 请问我"));
  const threadId = Object.keys(state.threads)[0];
  const thread = t3.threads.get(threadId);
  const requestId = "req-1";
  t3.pending.set(threadId, new Map([[requestId, [{ id: "question-0", header: "颜色", question: "喜欢红色还是蓝色？", options: [{ label: "红色" }, { label: "蓝色" }] }]]]));
  thread.items.push({ position: t3.nextPosition(thread), type: "user_input_request", status: "waiting", title: "User input", text: "[]", runId: thread.latestRunId });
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
  thread.items.push({ position: t3.nextPosition(thread), type: "assistant_message", status: "completed", text: "你选择了蓝色。", runId: thread.latestRunId });
  setThreadActive(t3, threadId, { status: "completed" });
  await bridge.pollThreads();
  assert.equal(sent.at(-1), "你选择了蓝色。");
});

test("简短续聊只返回一条最终回复，不发送受理与执行中消息", async () => {
  const { bridge, t3, state, sent, setNow } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 先完成一轮"));
  const threadId = Object.keys(state.threads)[0];
  const thread = t3.threads.get(threadId);
  setThreadActive(t3, threadId, { status: "completed" });
  await bridge.pollThreads();
  const before = sent.length;
  await bridge.handleMessage(wechat("你好"));
  assert.equal(sent.length, before);
  setThreadActive(t3, threadId, { status: "running" });
  setNow(10_000);
  await bridge.pollThreads();
  assert.equal(sent.length, before);
  thread.items.push({ position: t3.nextPosition(thread), type: "assistant_message", status: "completed", text: "你好，需要我做什么？", runId: thread.latestRunId });
  setThreadActive(t3, threadId, { status: "completed" });
  await bridge.pollThreads();
  assert.equal(sent.length, before + 1);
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

test("等待审批时普通消息提示先到 T3 处理且不发送", async () => {
  const { bridge, t3, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 修改文件"));
  const threadId = Object.keys(bridge.state.threads)[0];
  const thread = t3.threads.get(threadId);
  thread.status = "running";
  thread.pendingRequestCount = 1;
  thread.items.push({ position: t3.nextPosition(thread), type: "approval_request", status: "waiting", title: "edit", text: "README.md", itemId: "a1", runId: thread.latestRunId });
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
  t3.runtimeRequests.set(threadId, [{ id: "req-command", kind: "command", status: "pending" }]);
  thread.items.push({ position: t3.nextPosition(thread), type: "approval_request", status: "waiting", title: "command", text: "node --version", itemId: "approval-cmd", runId: thread.latestRunId });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /1\. 执行命令：node --version/);
  assert.match(sent.at(-1), /回复 \/approve 批准/);
  await bridge.handleMessage(wechat("/approve"));
  const approved = t3.calls.find(call => call[0] === "approval")[1];
  assert.deepEqual(approved, { threadId, requestId: "req-command", decision: "accept" });
  assert.match(sent.at(-1), /已批准会话 000001 的审批：执行命令：node --version/);
  const countAfterApprove = sent.length;
  await bridge.pollThreads();
  assert.equal(sent.length, countAfterApprove);

  setThreadActive(t3, threadId, { status: "running", pendingRequestCount: 1 });
  t3.runtimeRequests.set(threadId, [{ id: "req-edit", kind: "file-change", status: "pending" }]);
  thread.items.push({ position: t3.nextPosition(thread), type: "approval_request", status: "waiting", title: "edit", text: "README.md", itemId: "approval-edit", runId: thread.latestRunId });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /1\. 编辑文件：README\.md/);
  await bridge.handleMessage(wechat("/reject 不需要改这个文件"));
  const rejected = t3.calls.filter(call => call[0] === "approval").at(-1)[1];
  assert.deepEqual(rejected, { threadId, requestId: "req-edit", decision: "decline", feedback: "不需要改这个文件" });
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
    { id: "req-edit", kind: "file-change", status: "pending" },
    { id: "req-cmd", kind: "command", status: "pending" },
  ]);
  thread.items.push({ position: t3.nextPosition(thread), type: "approval_request", status: "waiting", title: "edit", text: "README.md", itemId: "a1", runId: thread.latestRunId });
  thread.items.push({ position: t3.nextPosition(thread), type: "approval_request", status: "waiting", title: "command", text: "node --version", itemId: "a2", runId: thread.latestRunId });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /1\. 编辑文件：README\.md/);
  assert.match(sent.at(-1), /2\. 执行命令：node --version/);
  assert.match(sent.at(-1), /\/approve all/);
  await bridge.handleMessage(wechat("/approve all"));
  const approvals = t3.calls.filter(call => call[0] === "approval").map(call => call[1]);
  assert.deepEqual(approvals.map(item => [item.requestId, item.decision]), [["req-edit", "accept"], ["req-cmd", "accept"]]);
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
  thread.items.push({ position: t3.nextPosition(thread), type: "command_execution", status: "failed", title: "npm test", text: "$ npm test\nError: test failed", runId: thread.latestRunId });
  setThreadActive(t3, threadId, { status: "failed", error: { message: "Provider process exited" } });
  await bridge.pollThreads();
  const notice = sent.at(-1);
  assert.match(notice, /会话 000001 失败/);
  assert.match(notice, /原因：Provider process exited/);
  assert.match(notice, /1 条失败：npm test/);
  assert.match(notice, /可直接发送新消息重试/);
});

test("/changes 与 /diff 返回工作区真实信息", async () => {
  const workspace = new FakeWorkspace();
  const { bridge, t3, state, sent } = createBridge({ workspace });
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 修改代码"));
  workspace.changesResult = { files: [{ code: "M", path: "src/app.js", untracked: false, hash: "h1" }, { code: "??", path: "notes.txt", untracked: true, hash: "h2" }], stats: { "src/app.js": { added: 3, deleted: 1 } } };
  workspace.diffs["src/app.js"] = "--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-old\n+new\n";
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
  workspace.changesResult = { files: [{ code: "M", path: "preexisting.ts", untracked: false, hash: "same" }], stats: { "preexisting.ts": { added: 2, deleted: 0 } } };
  const { bridge, t3, state, sent } = createBridge({ workspace });
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 只读取文件"));
  const threadId = Object.keys(state.threads)[0];
  const thread = t3.threads.get(threadId);
  setThreadActive(t3, threadId, { status: "running" });
  await bridge.pollThreads();
  thread.items.push({ position: t3.nextPosition(thread), type: "assistant_message", status: "completed", text: "标题是 README", runId: thread.latestRunId });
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
  assert.equal(t3.calls.find(call => call[0] === "launch")[1].message, "新的任务内容");
});

test("重启后沿用已处理消息与当前会话", async () => {
  const first = createBridge();
  const message = wechat("/project Reya");
  await first.bridge.handleMessage(message);
  await first.bridge.handleMessage(wechat("/new 任务一"));
  const persisted = JSON.parse(JSON.stringify(first.state));
  const second = createBridge({ t3: first.t3, state: normalizeState(persisted) });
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
  first.items.push({ position: t3.nextPosition(first), type: "assistant_message", status: "completed", text: "旧会话完成", runId: first.latestRunId });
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
  thread.items.push({ position: t3.nextPosition(thread), type: "assistant_message", status: "completed", text: "第一轮回复", runId: thread.latestRunId });
  setThreadActive(t3, threadId, { status: "completed" });
  await bridge.pollThreads();
  assert.match(sent.at(-1), /第一轮回复/);
  await bridge.handleMessage(wechat("第二轮任务"));
  thread.items.push({ position: t3.nextPosition(thread), type: "assistant_message", status: "completed", text: "第二轮回复", runId: thread.latestRunId });
  setThreadActive(t3, threadId, { status: "completed" });
  await bridge.pollThreads();
  const notice = sent.at(-1);
  assert.match(notice, /第二轮回复/);
  assert.doesNotMatch(notice, /第一轮回复/);
});

function voice(text) {
  return wechat("", { item_list: [{ type: 3, voice_item: { text } }] });
}

test("微信语音按项目、服务商和模型编号新建会话", async () => {
  const { bridge, t3, sent } = createBridge();
  for (const phrase of ["选择项目。", "选第二个。", "设置模型", "选第1个", "选二", "新建会话。", "解释入口函数。"]) {
    await bridge.handleMessage(voice(phrase));
  }
  const launch = t3.calls.find(c => c[0] === "launch")?.[1];
  assert.equal(launch?.projectId, "p-notes", sent.join("\n"));
  assert.deepEqual(launch.modelSelection, { instanceId: "claudeAgent", model: "claude-haiku-5-5" });
  assert.equal(launch.message, "解释入口函数。");
});

test("语音转写缺失、过期选择和取消不会启动任务", async () => {
  const { bridge, sent, setNow, t3 } = createBridge();
  await bridge.handleMessage(voice(undefined));
  assert.match(sent.at(-1), /语音输入/);
  await bridge.handleMessage(voice("新建会话，检查测试"));
  setNow(150000);
  await bridge.handleMessage(voice("选第一个"));
  assert.match(sent.at(-1), /没有有效列表/);
  await bridge.handleMessage(voice("选择项目"));
  await bridge.handleMessage(voice("取消"));
  await bridge.handleMessage(voice("选第一个"));
  assert.equal(t3.calls.length, 0);
});

for (const [word, decision] of [["批准", "accept"], ["拒绝", "decline"]]) {
  test("语音" + word + "只处理有效期内核对过的请求", async () => {
    const { bridge, t3, state, setNow } = createBridge();
    const say = text => bridge.handleMessage(voice(text));
    await say("新建会话，运行测试");
    await say("选第一个");
    const threadId = Object.keys(state.threads)[0];
    const requests = ids => t3.runtimeRequests.set(threadId, ids.map(id => ({ id, kind: "command" })));
    const decisions = () => t3.calls.filter(c => c[0] === "approval").map(c => c[1]);
    requests(["a", "b"]);
    await say(word);
    await say("确认" + word);
    await say(word + "第一项");
    requests(["b"]);
    await say("确认" + word);
    await say(word);
    setNow(65000);
    await say("确认" + word);
    await say("/approve all");
    assert.deepEqual(decisions(), []);
    await say(word);
    requests(["c", "b"]);
    await say("确认" + word + "。");
    assert.deepEqual(decisions(), [{ threadId, requestId: "b", decision }]);
  });
}

test("新建项目仅接受文字绝对路径，允许重试并复用已登记目录", async t => {
  const { bridge, t3, state, sent } = createBridge();
  const root = mkdtempSync(join(tmpdir(), "wx create "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await bridge.handleMessage(voice("新建项目。"));
  assert.match(sent.at(-1), /手动输入/);
  await bridge.handleMessage(voice(root));
  assert.match(sent.at(-1), /不能使用语音/);
  await bridge.handleMessage(wechat("Reya"));
  assert.match(sent.at(-1), /绝对路径/);
  await bridge.handleMessage(wechat(join(root, "missing")));
  assert.match(sent.at(-1), /目录不存在/);
  assert.equal(t3.projects.length, 2);
  await bridge.handleMessage(wechat(root));
  assert.equal(t3.projects[2].workspaceRoot, root);
  assert.equal(state.activeProjectId, t3.projects[2].id);
  await bridge.handleMessage(wechat("/create"));
  await bridge.handleMessage(wechat('"' + root + '"'));
  assert.equal(t3.projects.length, 3);
  assert.equal(t3.calls.length, 0);
});

test("/create 可取消，超时路径不会被当成任务", async () => {
  const { bridge, setNow, sent, t3 } = createBridge();
  await bridge.handleMessage(wechat("/create"));
  await bridge.handleMessage(voice("取消"));
  assert.equal(bridge.dialog, null);
  await bridge.handleMessage(wechat("/create"));
  setNow(130000);
  await bridge.handleMessage(wechat(tmpdir()));
  assert.match(sent.at(-1), /超时/);
  assert.equal(t3.projects.length, 2);
  assert.equal(t3.calls.length, 0);
});

test("权限立即应用于当前线程，重启后按项目和服务商沿用", async () => {
  const { bridge, state, t3, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(voice("新建绘画，检查绘画工具"));
  const first = [...t3.threads.values()][0];
  assert.equal(first.items[0].text, "检查绘画工具");
  await bridge.handleMessage(voice("设置工具调用权限。"));
  assert.match(sent.at(-1), /4\. 完全访问/);
  await bridge.handleMessage(voice("选第四个"));
  assert.match(sent.at(-1), /确认完全访问/);
  assert.deepEqual(state.permissions, {});
  await bridge.handleMessage(voice("确认完全访问。"));
  assert.equal(first.runtimeMode, "full-access");
  const resumed = createBridge({ state: normalizeState(clone(state)), t3 });
  for (const text of ["新建会话，检查", "/project Notes", "/new 检查", "/project Reya", "/provider opencode", "/new 检查"]) {
    await resumed.bridge.handleMessage(wechat(text));
  }
  assert.deepEqual([...t3.threads.values()].map(t => t.runtimeMode),
    ["full-access", "full-access", "approval-required", "approval-required"]);
});

test("权限菜单过滤不支持的选项，超时、取消及确认词不匹配均不放宽权限", async () => {
  const { bridge, state, sent, t3, setNow } = createBridge();
  const caps = await t3.capabilities();
  caps.providers[1].runtimeModes = ["approval-required", "auto"];
  t3.capabilities = async () => caps;
  const say = text => bridge.handleMessage(wechat(text));
  await say("/project Reya");
  for (const action of ["取消", "确认完全访问", "超时"]) {
    await say("/permissions");
    assert.match(sent.at(-1), /2\. 自动模式/);
    assert.doesNotMatch(sent.at(-1), /完全访问/);
    await say("选第二个");
    if (action === "超时") setNow(62000);
    else await say(action);
    await say("确认自动模式");
    assert.deepEqual(state.permissions, {});
  }
  await say("设置工具调用权限");
  await say("选第二个");
  await say("确认自动模式");
  assert.deepEqual(Object.values(state.permissions), ["auto"]);
  await say("设置工具调用权限");
  await say("选第一个");
  assert.deepEqual(Object.values(state.permissions), ["approval-required"]);
});

test("语音中止当前绘画和文字终止当前会话均复用停止流程，保留线程", async () => {
  const { bridge, t3, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("新建绘画板组件"));
  const [thread] = t3.threads.values();
  assert.equal(thread.items[0].text, "新建绘画板组件");
  t3.interruptThread = async args => {
    assert.equal(args.threadId, thread.threadId);
    assert.equal(args.stop, true);
    setThreadActive(t3, thread.threadId, { status: "interrupted" });
  };
  await bridge.handleMessage(voice("中止当前绘画。"));
  assert.match(sent.at(-1), /已停止/);
  await bridge.handleMessage(wechat("终止当前会话"));
  assert.match(sent.at(-1), /当前未在运行/);
  assert.equal(bridge.currentRecord().threadId, thread.threadId);
});

test("语音切换服务商后在同一线程调整权限，无需重建会话", async () => {
  const { bridge, t3, sent } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 任务"));
  const record = bridge.currentRecord();
  for (const phrase of ["设置模型", "选第二个", "选第二个", "设置工具调用权限", "选第三个", "确认自动模式"]) {
    await bridge.handleMessage(voice(phrase));
  }
  assert.equal(t3.threads.size, 1);
  const live = await t3.configureThread(record.threadId);
  assert.equal(live.modelSelection.instanceId, "opencode");
  assert.equal(live.modelSelection.model, "opencode/deepseek-v4.1-flash-free");
  assert.equal(live.runtimeMode, "auto");
  assert.equal(record.runtimeMode, "auto");
  assert.equal(record.model, live.modelSelection.model);
  await bridge.handleMessage(wechat("/status"));
  assert.match(sent.at(-1), /工具调用权限：自动模式/);
  await bridge.handleMessage(wechat("/permissions"));
  await bridge.handleMessage(wechat("选第一项"));
  assert.equal(t3.threads.get(record.threadId).runtimeMode, "approval-required");
});

test("T3 拒绝模型切换或未应用权限时不写入新默认值", async () => {
  const { bridge, t3, sent, state } = createBridge();
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new 任务"));
  const read = t3.configureThread.bind(t3);
  t3.configureThread = async (id, model) => {
    if (model) throw new Error("任务忙碌");
    return read(id);
  };
  t3.setRuntimeMode = async () => {};
  await bridge.handleMessage(wechat("/provider opencode"));
  assert.match(sent.at(-1), /任务忙碌/);
  assert.equal(state.selection.modelSelection.instanceId, "claudeAgent");
  for (const text of ["/permissions", "选第四个", "确认完全访问"]) await bridge.handleMessage(wechat(text));
  assert.match(sent.at(-1), /尚未确认/);
  assert.deepEqual(state.permissions, {});
  assert.equal(bridge.currentRecord().runtimeMode, "approval-required");
});

for (const id of ["reasoningEffort", "effort", "thought_level"]) {
  test(`思考量 ${id} 支持语音、文字和命令，保留其他选项并按模型记忆`, async () => {
    const { bridge, t3, state, sent } = createBridge();
    const caps = await t3.capabilities();
    caps.providers[1].models[0].options = [{ id, values: ["low", "medium", "high"], default: "low" }];
    t3.capabilities = async () => caps;
    const say = text => bridge.handleMessage(wechat(text));
    await say("/project Reya");
    await say("/effort medium");
    await say("/new 测试");
    const thread = [...t3.threads.values()][0];
    assert.equal(thread.options[id], "medium");
    thread.options.other = true;
    await bridge.handleMessage(voice("设置模型思考量为高。"));
    assert.deepEqual(thread.options, { [id]: "high", other: true });
    await say("设置思考量");
    assert.match(sent.at(-1), /当前思考量：高（high）/);
    await bridge.handleMessage(voice("选第一个"));
    assert.equal(thread.options[id], "low");
    await say("配置思考量为中等");
    assert.equal(thread.options[id], "medium");
    await say("/effort max");
    assert.match(sent.at(-1), /不支持/);
    assert.equal(thread.options[id], "medium");
    await bridge.handleMessage(voice("高。"));
    assert.equal(thread.options[id], "high");
    await say("/effort default");
    assert.equal(thread.options[id], "low");
    await say("/effort high");
    const resumed = createBridge({ state: normalizeState(clone(state)), t3 });
    await resumed.bridge.handleMessage(wechat("/new 继续测试"));
    assert.deepEqual([...t3.threads.values()][1].options, { [id]: "high" });
    await resumed.bridge.handleMessage(wechat("/provider claude haiku"));
    await resumed.bridge.handleMessage(wechat("/effort"));
    assert.match(resumed.sent.at(-1), /没有可配置/);
    assert.equal([...t3.threads.values()][1].options, undefined);
  });
}

test("思考量菜单过期或模型被外部切换时不修改其他模型", async () => {
  const { bridge, t3, sent, state, setNow } = createBridge();
  const caps = await t3.capabilities();
  for (const m of caps.providers[1].models) m.options = [{ id: "effort", values: ["high"] }];
  t3.capabilities = async () => caps;
  const say = text => bridge.handleMessage(wechat(text));
  await say("/project Reya");
  await say("/new 任务");
  await say("/effort");
  setNow(150000);
  await say("选一");
  assert.match(sent.at(-1), /没有有效列表/);
  await say("/effort");
  [...t3.threads.values()][0].model = "claude-haiku-5-5";
  await say("选一");
  assert.match(sent.at(-1), /模型已变化/);
  assert.deepEqual(state.efforts, {});
});

test("微信授权低于会话时允许降级，禁止越权设置和启动", async () => {
  const { bridge, state, t3, sent } = createBridge();
  const caps = await t3.capabilities();
  t3.capabilities = async () => caps;
  const say = text => bridge.handleMessage(wechat(text));
  await say("/project Reya");
  await say("/new 测试");
  const thread = [...t3.threads.values()][0];
  await say("/permissions");
  await say("选第四个");
  caps.runtimeMode = "approval-required";
  await say("确认完全访问");
  assert.match(sent.at(-1), /授权已变化/);
  assert.equal(thread.runtimeMode, "approval-required");
  thread.runtimeMode = "full-access";
  state.permissions[JSON.stringify([thread.projectId, thread.providerInstanceId])] = "full-access";
  await say("/new 不应创建");
  assert.equal(t3.threads.size, 1);
  await say("/permissions");
  assert.match(sent.at(-1), /1\. 需要审批/);
  assert.doesNotMatch(sent.at(-1), /2\. /);
  await say("选第一项");
  assert.equal(thread.runtimeMode, "approval-required");
  assert.deepEqual(Object.values(state.permissions), ["approval-required"]);
});
