import assert from "node:assert/strict";
import test from "node:test";

import { normalizeState } from "./bridge.mjs";
import { createBridge, setThreadActive, wechat } from "./bridge-fixture.mjs";

test("approval batch leaves remaining original targets unsent after ambiguity",
  async () => {
    const first = createBridge();
    const { bridge, state, t3 } = first;
    await bridge.handleMessage(wechat("/project Reya"));
    await bridge.handleMessage(wechat("/new Approval batch"));
    const [threadId] = Object.keys(state.threads);
    const requests = ["one", "two", "three"].map(requestId => ({
      id: requestId, kind: "command", status: "pending",
    }));
    t3.runtimeRequests.set(threadId, requests);
    setThreadActive(t3, threadId, {
      status: "running", pendingRequestCount: 3,
    });
    const respondApproval = t3.respondApproval.bind(t3);
    t3.respondApproval = async args => {
      await respondApproval(args);
      if (args.requestId === "two") throw new Error("approval response lost");
    };
    await bridge.pollThreads();
    const message = wechat("/approve all");
    await bridge.handleMessage(message);

    const second = createBridge({ t3, state: normalizeState(state) });
    await second.bridge.recoverPending();
    await second.bridge.handleMessage(message);
    const actions = t3.calls.filter(([kind]) => kind === "approval");
    const ids = actions.map(([, args]) => args.requestId);
    assert.deepEqual(ids, ["one", "two"]);
    const [intent] = Object.values(second.state.inbox);
    assert.equal(intent.unknown, true);
    assert.equal(intent.plan.index, 1);
    assert.equal(intent.plan.operations[2].args.requestId, "three");
  });
