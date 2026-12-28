import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createBridge, setThreadActive, wechat,
} from "./bridge-fixture.mjs";

test("路径开头的第一条消息登记项目并原样创建线程", async () => {
  const { bridge, t3, sent } = createBridge();
  const tempRoot = process.platform === "win32"
    ? "C:\\temp"
    : join(homedir(), "temp");
  const projectTemp = join(tempRoot, "HCI-FinalProject-T3-Weixin");
  mkdirSync(projectTemp, { recursive: true });
  const directory = mkdtempSync(join(projectTemp, "wx-bridge-test-"));
  try {
    const task = `${directory} 修复登录\n  保留缩进`;
    await bridge.handleMessage(wechat(task));
    const launch = t3.calls.find(call => call[0] === "launch")[1];
    const project = t3.projects.find(item => item.id === launch.projectId);
    assert.equal(project.workspaceRoot, directory);
    assert.equal(launch.message, "修复登录\n  保留缩进");
    assert.equal(launch.runtimeMode, "approval-required");
    assert.deepEqual(launch.modelSelection, {
      instanceId: "claudeAgent", model: "claude-opus-5-5",
    });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /会话 000001 已受理$/);
    assert.equal(bridge.state.activeProjectId, project.id);
    assert.equal(Object.keys(bridge.state.threads).length, 1);
  } finally {
    rmdirSync(directory);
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
  assert.equal(sent.length, 3);
  assert.match(sent[0], /当前项目：Reya/);
  assert.deepEqual(sent.slice(1), Array(2).fill("会话 000001 已受理"));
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
  await bridge.handleMessage(
    wechat("/provider opencode deepseek-v4.1-flash-free"));
  assert.match(sent.at(-1),
    /当前 Provider：OpenCode（opencode）· opencode\/deepseek-v4\.1-flash-free/);
  await bridge.handleMessage(wechat("/new 第一个任务"));
  await bridge.handleMessage(wechat("/provider claude haiku"));
  assert.match(sent.at(-1), /Claude（claudeAgent）· claude-haiku-5-5/);
  await bridge.handleMessage(wechat("/new 第二个任务"));
  const launches = t3.calls
    .filter(call => call[0] === "launch")
    .map(call => call[1].modelSelection);
  assert.deepEqual(launches, [
    { instanceId: "opencode", model: "opencode/deepseek-v4.1-flash-free" },
    { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
  ]);
});

for (const failure of ["rejects", "stale"]) {
  test(`失败会话无法切换模型时仍保存新会话 Provider（${failure}）`, async () => {
    const { bridge, t3, sent, state } = createBridge();
    await bridge.handleMessage(wechat("/project Reya"));
    await bridge.handleMessage(wechat("/new 任务"));
    const record = bridge.currentRecord();
    setThreadActive(t3, record.threadId, { status: "failed" });
    const read = t3.configureThread.bind(t3);
    t3.configureThread = async (id, selection) => {
      if (!selection) return read(id);
      if (failure === "rejects") throw new Error("任务已失败");
      return {
        modelSelection: {
          instanceId: "claudeAgent", model: "claude-opus-5-5",
        },
      };
    };
    await bridge.handleMessage(wechat("/provider opencode"));
    assert.equal(state.selection.modelSelection.instanceId, "opencode");
    assert.equal(state.selection.modelSelection.model, "opencode/big-pickle");
    assert.equal(record.model, "claude-opus-5-5");
    assert.match(sent.at(-1),
      /新会话将使用 OpenCode（opencode）· opencode\/big-pickle/);
    assert.match(sent.at(-1), /当前会话 000001 未切换模型/);
    await bridge.handleMessage(wechat("/new 重试"));
    const launch = t3.calls.filter(call => call[0] === "launch").at(-1)[1];
    assert.deepEqual(launch.modelSelection, {
      instanceId: "opencode", model: "opencode/big-pickle",
    });
  });
}
