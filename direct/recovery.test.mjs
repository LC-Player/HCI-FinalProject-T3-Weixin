import assert from "node:assert/strict";
import test from "node:test";

import { normalizeState } from "./bridge.mjs";
import { createBridge, setThreadActive, wechat } from "./bridge-fixture.mjs";

function memoryState(fail = () => false) {
  let persisted;
  return {
    save: async state => {
      if (fail(state)) throw new Error("write failed");
      persisted = structuredClone(state);
    },
    restart: () => normalizeState(structuredClone(persisted)),
  };
}

function operationOf(state) {
  return Object.values(state.inbox)[0]?.plan;
}

async function newThread(bridge) {
  await bridge.handleMessage(wechat("/project Reya"));
  await bridge.handleMessage(wechat("/new Test"));
}

function useStock(t3, scope) {
  t3.prepareMutation = async () => ({ mode: "stock", scope });
  t3.canReplayMutation = identity => identity.scope === scope;
}

test("failed authorization checkpoint prevents routing and cursor changes",
  async () => {
    let blocked = true;
    const disk = memoryState(() => blocked);
    const { bridge, state } = createBridge({ save: disk.save });
    const command = wechat("/project Reya");

    await assert.rejects(bridge.handleMessage(command), /write failed/);
    assert.equal(state.contextToken, "");
    assert.deepEqual(state.inbox, {});
    assert.equal(state.activeProjectId, null);

    blocked = false;
    await bridge.handleMessage(command);
    blocked = true;
    await assert.rejects(bridge.advanceCursor("next"), /write failed/);
    assert.equal(state.cursor, "");
    assert.equal(disk.restart().cursor, "");
  });

test("prepared operation survives failed pre-send write and restart",
  async () => {
    let blocked = true;
    const disk = memoryState(
      state => blocked && Boolean(operationOf(state)?.step),
    );
    const first = createBridge({ save: disk.save });
    await first.bridge.handleMessage(wechat("/project Reya"));
    await assert.rejects(
      first.bridge.handleMessage(wechat("/new Recover me")), /write failed/,
    );
    assert.equal(first.t3.threads.size, 0);
    assert.equal(operationOf(disk.restart()).step, null);

    blocked = false;
    const second = createBridge({
      t3: first.t3, state: disk.restart(), save: disk.save,
    });
    await second.bridge.recoverPending();
    assert.equal(second.t3.threads.size, 1);
    assert.equal(operationOf(disk.restart()), undefined);
  });

test("stock retry reuses the same request and only the original bearer",
  async () => {
    const disk = memoryState();
    const first = createBridge({ save: disk.save });
    const { bridge, t3, setNow } = first;
    useStock(t3, "bearer-a");
    const launch = t3.launchThread.bind(t3);
    let result;
    const attempts = [];
    t3.launchThread = async (args, identity) => {
      attempts.push([args.clientRequestId, identity.scope]);
      if (result) return result;
      result = await launch(args);
      throw new Error("response lost after commit");
    };

    await newThread(bridge);
    setNow(6_000);
    await bridge.recoverPending();
    assert.equal(t3.threads.size, 1);
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
    assert.equal(Object.keys(disk.restart().threads).length, 1);
  });

test("after bearer rotation, ambiguous stock send remains for the owner",
  async () => {
    const disk = memoryState();
    const first = createBridge({ save: disk.save });
    const { bridge, t3 } = first;
    useStock(t3, "bearer-a");
    await newThread(bridge);
    const send = t3.sendThread.bind(t3);
    t3.sendThread = async args => {
      await send(args);
      throw new Error("response lost after commit");
    };

    const message = wechat("send only once");
    await bridge.handleMessage(message);
    await bridge.advanceCursor("next");
    const persisted = disk.restart();
    assert.equal(persisted.cursor, "next");
    assert.equal(operationOf(persisted).step.identity.scope, "bearer-a");

    t3.canReplayMutation = identity => identity.mode === "extended";
    t3.prepareMutation = async () => ({ mode: "extended", scope: "new" });
    const second = createBridge({ t3, state: persisted, save: disk.save });
    second.setNow(8_000);
    await second.bridge.recoverPending();
    await second.bridge.handleMessage(message);
    const ignored = wechat("/status", { from_user_id: "other" });
    assert.equal(await second.bridge.handleMessage(ignored), false);
    await second.bridge.handleMessage(wechat("/status"));

    assert.equal(t3.calls.filter(([kind]) => kind === "send").length, 1);
    assert.equal(Object.values(disk.restart().inbox)[0].unknown, true);
    assert.match(second.sent.at(-1), new RegExp(message.message_id));
    assert.equal(second.sent.some(text => text.includes("已受理")), false);
  });

test("accepted extended lookup restores a launch after restart with no replay",
  async () => {
    const disk = memoryState();
    const first = createBridge({ save: disk.save });
    const { bridge, t3 } = first;
    const identity = { mode: "extended", scope: "weixin-bridge" };
    t3.prepareMutation = async () => identity;
  t3.canReplayMutation = () => true;
    const launch = t3.launchThread.bind(t3);
    let result;
    t3.launchThread = async args => {
      result = await launch(args);
      throw new Error("launch response lost");
    };
    await newThread(bridge);

    const request = operationOf(disk.restart()).operations[0].args;
    t3.lookupMutation = async (...params) => {
      assert.deepEqual(params, ["launch", request.clientRequestId, identity]);
      const { threadId, runId } = result;
      return { status: "accepted", threadId, runId };
    };
    const second = createBridge({ t3, state: disk.restart(), save: disk.save });
    second.setNow(8_000);
    await second.bridge.recoverPending();

    assert.equal(t3.threads.size, 1);
    assert.equal(Object.keys(disk.restart().threads).length, 1);
    assert.deepEqual(disk.restart().inbox, {});
    assert.deepEqual(second.sent, ["会话 000001 已受理"]);
  });

test("terminal activity and the pending notification share a checkpoint",
  async () => {
    let failTerminal = false;
    const disk = memoryState(state => failTerminal && state.outbox.length > 0);
    const first = createBridge({ save: disk.save, independentDelivery: true });
    await newThread(first.bridge);
    await first.bridge.flushNotifications();
    const threadId = Object.keys(first.state.threads)[0];
    setThreadActive(first.t3, threadId, { status: "completed" });

    failTerminal = true;
    await assert.rejects(first.bridge.pollThreads(), /write failed/);
    assert.notEqual(first.state.threads[threadId].status, "completed");
    assert.deepEqual(disk.restart().outbox, []);

    failTerminal = false;
    await first.bridge.pollThreads();
    assert.equal(disk.restart().threads[threadId].status, "completed");
    assert.equal(disk.restart().outbox.length, 1);
  });

test("a pending notification retries after restart with the same delivery ID",
  async () => {
    const disk = memoryState();
    const attempts = [];
    const first = createBridge({
      save: disk.save,
      send: async (text, id) => {
        if (!text.includes("已受理")) return;
        attempts.push({ text, id });
        throw new Error("acknowledgment lost");
      },
      independentDelivery: true,
    });
    await newThread(first.bridge);
    await first.bridge.flushNotifications();
    assert.equal(disk.restart().outbox.length, 1);

    const second = createBridge({
      save: disk.save, state: disk.restart(),
      send: async (text, id) => { attempts.push({ text, id }); },
    });
    await second.bridge.flushNotifications();
    assert.deepEqual(attempts, [attempts[0], attempts[0]]);
    assert.deepEqual(disk.restart().outbox, []);
  });

test("delayed WeChat delivery permits accepting inbound and advancing cursor",
  async () => {
    const disk = memoryState();
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    const { bridge } = createBridge({
      save: disk.save, independentDelivery: true,
      send: async () => {
        started.resolve();
        await response.promise;
      },
    });
    await bridge.handleMessage(wechat("/help"));
    const sending = bridge.flushNotifications();
    await started.promise;

    await bridge.handleMessage(wechat("/project Reya"));
    await bridge.advanceCursor("next");
    assert.equal(disk.restart().activeProjectId, "p-reya");
    assert.equal(disk.restart().cursor, "next");
    assert.equal(disk.restart().outbox.length, 2);

    response.resolve();
    await sending;
    assert.equal(disk.restart().outbox.length, 1);
  });

test("extended lookup replays only a missing request with the original ID",
  async () => {
    const disk = memoryState();
    const first = createBridge({ save: disk.save });
    const { bridge, t3 } = first;
    const identity = { mode: "extended", scope: "gateway" };
    t3.prepareMutation = async () => identity;
    t3.canReplayMutation = () => true;
    const launch = t3.launchThread.bind(t3);
    const attempts = [];
    t3.launchThread = async (args, scope) => {
      attempts.push({ args, scope });
      if (attempts.length === 1) throw new Error("lost before commit");
      return await launch(args);
    };
    const lookups = [];
    t3.lookupMutation = async (_operation, id) => {
      lookups.push(id);
      return { status: lookups.length === 1 ? "pending" : "not_found" };
    };

    await newThread(bridge);
    const second = createBridge({ t3, state: disk.restart(), save: disk.save });
    second.setNow(8_000);
    await second.bridge.recoverPending();
    assert.equal(attempts.length, 1);
    second.setNow(12_000);
    await second.bridge.recoverPending();

    assert.deepEqual(attempts, [attempts[0], attempts[0]]);
    assert.deepEqual(lookups, Array(2).fill(attempts[0].args.clientRequestId));
    assert.equal(t3.threads.size, 1);
    assert.deepEqual(disk.restart().inbox, {});
  });

test("a successful WeChat send with a failed local dequeue can repeat",
  async () => {
    let failDequeue = false;
    const disk = memoryState(state => failDequeue && !state.outbox.length);
    const delivered = [];
    const { bridge } = createBridge({
      save: disk.save,
      send: async (_text, id) => { delivered.push(id); },
      independentDelivery: true,
    });
    await bridge.handleMessage(wechat("/help"));
    failDequeue = true;
    await assert.rejects(bridge.flushNotifications(), /write failed/);
    assert.equal(disk.restart().outbox.length, 1);
    failDequeue = false;
    await bridge.flushNotifications();

    assert.deepEqual(delivered, [delivered[0], delivered[0]]);
    assert.deepEqual(disk.restart().outbox, []);
  });
