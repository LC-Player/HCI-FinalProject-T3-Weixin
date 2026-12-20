import assert from "node:assert/strict";
import test from "node:test";
import { inboundMessageId } from "./policy.mjs";

test("未绑定身份不能触发任务", () => {
  const seen = new Set();
  const message = { from_user_id: "unbound", message_type: 1, message_state: 2, message_id: 17 };
  assert.equal(inboundMessageId(message, "owner", seen), null);
  assert.equal(seen.size, 0);
});

test("同一微信消息重放时只接受首次", () => {
  const message = { from_user_id: "owner", message_type: 1, message_state: 2, message_id: 17 };
  const seen = new Set();
  const id = inboundMessageId(message, "owner", seen);
  assert.equal(id, "17");
  seen.add(id);
  const afterRestart = new Set([...seen]);
  assert.equal(inboundMessageId(message, "owner", afterRestart), null);
});
