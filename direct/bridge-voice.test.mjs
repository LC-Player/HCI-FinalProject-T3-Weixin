import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  approvalRequest, createBridge, voice, wechat,
} from "./bridge-fixture.mjs";

test("微信语音按项目、服务商和模型编号新建会话", async () => {
  const { bridge, t3, sent } = createBridge();
  for (const phrase of [
    "选择项目。", "选第二个。", "设置模型", "选第1个", "选二", "新建会话。", "解释入口函数。"
  ]) {
    await bridge.handleMessage(voice(phrase));
  }
  const launch = t3.calls.find(c => c[0] === "launch")?.[1];
  assert.equal(launch?.projectId, "p-notes", sent.join("\n"));
  assert.deepEqual(launch.modelSelection, {
    instanceId: "claudeAgent", model: "claude-haiku-5-5",
  });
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
    const requests = ids => t3.runtimeRequests.set(
      threadId, ids.map(id => approvalRequest(id)),
    );
    const decisions = () => t3.calls
      .filter(c => c[0] === "approval")
      .map(c => c[1]);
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
