import assert from "node:assert/strict";
import test from "node:test";
import { createPhoneticMatcher } from "./phonetic.mjs";
import { spokenControl } from "./voice.mjs";

test("通用拼音词表支持扩展、原词优先及歧义保护", () => {
  const match = createPhoneticMatcher({ review: ["审查"], a: ["会话"], b: ["绘画"] });
  assert.equal(match("沈茶"), "review");
  assert.equal(match("会话"), "a");
  assert.equal(match("绘画"), "b");
  assert.equal(match("汇话"), null);
  assert.equal(match("shencha"), null);
});

test("不同指令使用同一套拼音匹配，英文名称保留大小写兼容", () => {
  for (const [phrase, action] of [
    ["菜丹。", "menu"], ["心建橡木", "create"], ["切换向目", "project"],
    ["设置模形", "provider"], ["设制服务伤", "provider"], ["设制 Provider", "provider"],
    ["设制工具掉用全线", "permissions"], ["中止当前绘画", "stop"], ["取肖", "cancel"],
  ]) assert.deepEqual(spokenControl(phrase), { action }, phrase);
  assert.deepEqual(spokenControl("选泽第二个"), { action: "choose", index: 2 });
});

test("带任务的同音开头只识别指令部分，不能截断普通句子", () => {
  assert.deepEqual(spokenControl("心建一个新绘画，检查绘画工具，保留 A/B。"),
    { action: "new", task: "检查绘画工具，保留 A/B。" });
  for (const text of ["新建绘画板组件", "解释一下设置模形", "项目", "/new", "终止当前绘画的渲染"])
    assert.equal(spokenControl(text), null, text);
});

test("审批、确认及序号不做同音猜测", () => {
  for (const text of ["批淮", "皮准第一项", "巨绝", "确认皮准", "确认完全仿问", "选第衣个"])
    assert.equal(spokenControl(text), null, text);
  assert.deepEqual(spokenControl("批准第一项"), { action: "批准", index: 1 });
});
