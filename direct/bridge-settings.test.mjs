import assert from "node:assert/strict";
import test from "node:test";
import { normalizeState } from "./bridge.mjs";
import {
  clone, createBridge, setThreadActive, voice, wechat,
} from "./bridge-fixture.mjs";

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
  for (const text of [
    "新建会话，检查", "/project Notes", "/new 检查", "/project Reya",
    "/provider opencode", "/new 检查"
  ]) {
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
  for (const phrase of [
    "设置模型", "选第二个", "选第二个", "设置工具调用权限", "选第三个", "确认自动模式"
  ]) {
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
  assert.equal(t3.threads.get(record.threadId).runtimeMode,
    "approval-required");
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
  for (const text of [
    "/permissions", "选第四个", "确认完全访问"]) {
    await bridge.handleMessage(wechat(text));
  }
  assert.match(sent.at(-1), /尚未确认/);
  assert.deepEqual(state.permissions, {});
  assert.equal(bridge.currentRecord().runtimeMode, "approval-required");
});

for (const id of ["reasoningEffort", "effort", "thought_level"]) {
  test(`思考量 ${id} 支持语音、文字和命令，保留其他选项并按模型记忆`, async () => {
    const { bridge, t3, state, sent } = createBridge();
    const caps = await t3.capabilities();
    caps.providers[1].models[0].options = [{
      id, values: ["low", "medium", "high"], default: "low",
    }];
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
  for (const m of caps.providers[1].models) {
    m.options = [{ id: "effort", values: ["high"] }];
  }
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
  const key = JSON.stringify([thread.projectId, thread.providerInstanceId]);
  state.permissions[key] = "full-access";
  await say("/new 不应创建");
  assert.equal(t3.threads.size, 1);
  await say("/permissions");
  assert.match(sent.at(-1), /1\. 需要审批/);
  assert.doesNotMatch(sent.at(-1), /2\. /);
  await say("选第一项");
  assert.equal(thread.runtimeMode, "approval-required");
  assert.deepEqual(Object.values(state.permissions), ["approval-required"]);
});
