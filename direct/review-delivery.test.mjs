import assert from "node:assert/strict";
import test from "node:test";
import { approvalRequest, createBridge, wechat } from "./bridge-fixture.mjs";
import { normalizeState } from "./state.mjs";

async function withTwoThreads() {
  const { bridge, t3, state } = createBridge({ independentDelivery: true });
  const send = text => bridge.handleMessage(wechat(text));
  await send("/project Reya");
  for (const task of ["first", "second"]) {
    await send("/new " + task);
    t3.threads.get(bridge.currentRecord().threadId).status = "running";
  }
  const [other, selected] = t3.threads.keys();
  const request = async id => {
    t3.threads.get(id).pendingRequestCount = 1;
    t3.runtimeRequests.set(id, [approvalRequest(id)]);
    await bridge.pollThreads();
  };
  await request(selected);
  await bridge.flushNotifications();
  assert.equal(state.interaction.kind, "approval");
  return { bridge, state, t3, send, request, other, selected };
}

for (const timing of ["before", "during"]) {
  test(`approval queued ${timing} a menu guards replies`, async () => {
    const f = await withTwoThreads();
    if (timing === "before") await f.request(f.other);
    await f.send("/permissions");
    await f.bridge.flushNotifications();
    assert.equal(f.state.interaction.kind, "dialog");
    if (timing === "during") await f.request(f.other);
    await f.bridge.flushNotifications();
    const state = normalizeState(structuredClone(f.state));
    const { bridge, sent } = createBridge({ state, t3: f.t3 });
    await bridge.handleMessage(wechat("/approve"));
    const approvals = () => f.t3.calls.filter(([kind]) => kind === "approval");
    assert.deepEqual(approvals(), []);
    assert.match(sent.at(-1), /\/use 000001/);
    await bridge.handleMessage(wechat("/status"));
    await bridge.handleMessage(wechat("/approve"));
    assert.equal(approvals()[0][1].threadId, f.selected);
  });
}

test("legacy reminders keep cross-thread approval protection", async () => {
  const f = await withTwoThreads();
  const raw = structuredClone(f.state);
  delete raw.interaction;
  raw.outbox.push({
    id: "oldA", text: "后台会话 000001 等待审批。",
    review: { threadId: f.other },
  });
  const state = normalizeState(raw);
  const { bridge, sent } = createBridge({ state, t3: f.t3 });
  await bridge.flushNotifications();
  await bridge.handleMessage(wechat("/approve"));
  assert.deepEqual(f.t3.calls.filter(([kind]) => kind === "approval"), []);
  assert.match(sent.at(-1), /\/use 000001/);
});
