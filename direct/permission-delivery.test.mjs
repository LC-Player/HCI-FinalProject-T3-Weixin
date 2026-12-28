import assert from "node:assert/strict";
import test from "node:test";
import { createBridge, voice, wechat } from "./bridge-fixture.mjs";

async function selectFullAccess() {
  const fixture = createBridge({ independentDelivery: true });
  const { bridge, t3 } = fixture;
  for (const text of ["/project Reya", "/new demo", "/permissions"]) {
    await bridge.handleMessage(wechat(text));
    await bridge.flushNotifications();
  }
  await bridge.handleMessage(voice("选第四个"));
  const [thread] = t3.threads.values();
  return { ...fixture, thread };
}

test("undelivered risk prompt cannot grant full access", async () => {
  const { bridge, state, thread, sent } = await selectFullAccess();
  assert.match(state.outbox.at(-1).text, /确认完全访问/);
  await bridge.handleMessage(voice("确认完全访问"));
  assert.equal(thread.runtimeMode, "approval-required");
  assert.deepEqual(state.permissions, {});
  await bridge.flushNotifications();
  assert.match(sent.at(-1), /送达|重新/);
  assert.equal(thread.runtimeMode, "approval-required");
});

test("later queued notices do not invalidate a delivered prompt", async () => {
  const { bridge, thread, sent } = await selectFullAccess();
  await bridge.flushNotifications();
  assert.match(sent.at(-1), /确认完全访问/);
  bridge.outbox.enqueue("另一会话已完成");
  await bridge.handleMessage(wechat("确认完全访问"));
  assert.equal(thread.runtimeMode, "full-access");
});
