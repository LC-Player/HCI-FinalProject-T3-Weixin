import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalRequest, clone, createBridge, voice, wechat,
} from "./bridge-fixture.mjs";
import { normalizeState } from "./bridge.mjs";

function session({ t3, raw, now = 1_000, onSend } = {}) {
  let disk;
  const sent = [];
  const f = createBridge({
    independentDelivery: true,
    state: normalizeState(raw),
    t3,
    send: async text => {
      await onSend?.(text);
      sent.push(text);
    },
    save: async snapshot => { disk = clone(snapshot); },
  });
  f.setNow(now);
  const flush = () => f.bridge.flushNotifications();
  const say = async (text, message = wechat) => {
    await f.bridge.handleMessage(message(text));
    await flush();
  };
  const restart = async time => {
    const next = session({ t3: f.t3, raw: disk, now: time });
    await next.bridge.recoverPending();
    await next.flush();
    return next;
  };
  return { ...f, sent, flush, say, restart };
}

async function running(onSend) {
  const f = session({ onSend });
  await f.say("/project Reya");
  await f.say("/new first");
  const [thread] = f.t3.threads.values();
  thread.status = "running";
  await f.bridge.pollThreads();
  await f.flush();
  f.sent.length = 0;
  f.t3.calls.length = 0;
  return { ...f, thread, id: thread.threadId };
}

function ask({ t3, id }) {
  const questions = [{ id: "q", question: "Which color?" }];
  t3.pending.set(id, new Map([["color", questions]]));
  return questions;
}

async function deliverQuestion(f, expected = /Which color/) {
  const start = f.sent.length;
  ask(f);
  await f.bridge.pollThreads();
  await f.flush();
  assert.match(f.sent.slice(start).join("\n"), expected);
}

async function expectLaunch(f, projectId) {
  await f.say("second");
  assert.deepEqual(f.t3.calls.map(([kind]) => kind), ["launch"]);
  const [, args] = f.t3.calls[0];
  assert.equal(args.projectId, projectId);
  assert.equal(args.message, "second");
}

test("a previous thread cannot take a new task after restart", async () => {
  const f = await running();
  await f.say("/new");
  await deliverQuestion(f, /000001/);
  await expectLaunch(await f.restart(2_000), "p-reya");
});

test("a background question leaves an empty project ready", async () => {
  const f = await running();
  await f.say("/project Notes");
  await deliverQuestion(f, /000001/);
  await expectLaunch(f, "p-notes");
});

test("a question in transit across /new leaves a new-task hint", async () => {
  const f = await running(async text => {
    if (text.includes("Which color")) {
      await f.bridge.handleMessage(wechat("/new"));
    }
  });
  ask(f);
  await f.bridge.pollThreads();
  await f.flush();
  await f.flush();
  const index = f.sent.findIndex(text => text.includes("Which color"));
  assert.ok(index >= 0);
  const following = f.sent.slice(index + 1);
  assert.ok(following.length >= 2, following.join("\n"));
  assert.match(following.at(-1), /新会话|新建|新任务/);
  await expectLaunch(f, "p-reya");
});

for (const input of [wechat, voice]) {
  for (const word of ["取消", "停止会话"]) {
    test(`${input.name} treats ${word} as a literal answer`, async () => {
      const f = await running();
      await deliverQuestion(f);
      await f.say(word, input);
      assert.deepEqual(f.t3.calls, [["respond", {
        threadId: f.id, requestId: "color", answers: { q: word },
      }]]);
    });
  }
}

test("explicit /new supersedes a delivered question", async () => {
  const f = await running();
  await deliverQuestion(f);
  await f.say("/new");
  await expectLaunch(f, "p-reya");
});

test("a project menu keeps its choices across restart", async () => {
  const f = await running();
  await f.say("选择项目", voice);
  const next = await f.restart(90_000);
  await next.say("选第二个", voice);
  await expectLaunch(next, "p-notes");
});

test("menu cancellation restores a pending new task", async () => {
  const f = await running();
  await f.say("/new");
  await f.say("/permissions");
  const next = await f.restart(30_000);
  await next.say("取消");
  await expectLaunch(next, "p-reya");
});

test("restarting cannot extend a menu or forward expired text", async () => {
  const f = await running();
  await f.say("选择项目");
  const next = await f.restart(90_000);
  next.setNow(122_000);
  await next.say("Reya");
  assert.deepEqual(f.t3.calls, []);
  assert.match(next.sent.at(-1), /超时|过期|重新/);
});

async function confirmApproval() {
  const f = await running();
  f.thread.pendingRequestCount = 1;
  f.t3.runtimeRequests.set(f.id, [approvalRequest("req")]);
  await f.bridge.pollThreads();
  await f.flush();
  await f.say("批准第一项", voice);
  assert.match(f.sent.at(-1), /确认批准/);
  return f;
}

test("restart preserves approval target and requires consent", async () => {
  const f = await confirmApproval();
  const next = await f.restart(50_000);
  assert.deepEqual(f.t3.calls, []);
  await next.say("确认批准", voice);
  assert.deepEqual(f.t3.calls, [["approval", {
    threadId: f.id, requestId: "req", decision: "accept",
  }]]);
});

test("the original approval deadline survives restart", async () => {
  const f = await confirmApproval();
  const next = await f.restart(50_000);
  next.setNow(62_000);
  await next.say("确认批准");
  assert.deepEqual(f.t3.calls, []);
  assert.match(next.sent.at(-1), /超时|过期|重新/);
});

async function confirmPermission() {
  const f = await running();
  await f.say("/permissions");
  await f.say("选第四个");
  assert.match(f.sent.at(-1), /确认完全访问/);
  return f;
}

test("restart preserves permission choice without granting it", async () => {
  const f = await confirmPermission();
  const next = await f.restart(50_000);
  assert.equal(f.thread.runtimeMode, "approval-required");
  await next.say("确认完全访问");
  assert.equal(f.thread.runtimeMode, "full-access");
  assert.deepEqual(f.t3.calls, []);
});

test("restart cannot extend permission consent", async () => {
  const f = await confirmPermission();
  const next = await f.restart(50_000);
  next.setNow(62_000);
  await next.say("确认完全访问");
  assert.equal(f.thread.runtimeMode, "approval-required");
  assert.deepEqual(f.t3.calls, []);
  assert.match(next.sent.at(-1), /超时|过期|重新/);
});

function legacy(f) {
  return {
    activeProjectId: "p-reya",
    activeThreadByProject: { "p-reya": f.id },
    threads: { [f.id]: {
      threadId: f.id, code: "000001", projectId: "p-reya",
      latestRunId: f.thread.latestRunId, status: "running",
    } },
    seen: ["1"], pendingNew: false, contextToken: "ctx-token",
  };
}

// Delivery keys captured from the ce6a8c3 gateway with these FakeT3 inputs.
function legacyQuestion(f) {
  ask(f);
  const raw = legacy(f);
  const key = "q:" +
    "7bf36f5c00dfa3def80184a8921005f0ae1d100dd815ab9d56434d51ad712136";
  raw.threads[f.id].questionKey = key;
  raw.threads[f.id].deliveredQuestionKey = key;
  return raw;
}

test("a legacy approval still needs an explicit decision", async () => {
  const f = await running();
  f.thread.pendingRequestCount = 1;
  f.t3.runtimeRequests.set(f.id, [approvalRequest("req")]);
  const raw = legacy(f);
  const key = 'a:[["req","command","执行命令：req"]]';
  raw.threads[f.id].approvalKey = key;
  raw.threads[f.id].deliveredApprovalKey = key;
  const next = session({ t3: f.t3, raw });
  await next.bridge.recoverPending();
  await next.flush();
  assert.deepEqual(f.t3.calls, []);
  await next.say("/approve");
  assert.deepEqual(f.t3.calls, [["approval", {
    threadId: f.id, requestId: "req", decision: "accept",
  }]]);
});

test("legacy pending new wins over an old delivered question", async () => {
  const f = await running();
  const raw = legacyQuestion(f);
  raw.pendingNew = true;
  await expectLaunch(session({ t3: f.t3, raw }), "p-reya");
});

test("legacy delivered question still accepts a literal answer", async () => {
  const f = await running();
  await session({ t3: f.t3, raw: legacyQuestion(f) }).say("取消");
  assert.deepEqual(f.t3.calls, [["respond", {
    threadId: f.id, requestId: "color", answers: { q: "取消" },
  }]]);
});

test("a lost legacy confirmation prompts for a fresh choice", async () => {
  const f = await running();
  const next = session({ t3: f.t3, raw: legacy(f) });
  await next.bridge.recoverPending();
  await next.flush();
  assert.deepEqual(f.t3.calls, []);
  assert.match(next.sent.join("\n"), /重新|重开/);
  const again = await next.restart(2_000);
  assert.deepEqual(again.sent, []);
});

test("late recovery cannot select the launched thread", async () => {
  const f = await running();
  const lookups = [];
  const launch = f.t3.launchThread.bind(f.t3);
  f.t3.prepareMutation = async () => ({ mode: "extended", scope: "wx" });
  f.t3.canReplayMutation = () => true;
  f.t3.launchThread = async args => {
    const { threadId, runId } = await launch(args);
    f.t3.lookupMutation = async kind => {
      lookups.push(kind);
      return { status: "accepted", threadId, runId };
    };
    throw new Error("response lost");
  };
  await f.say("/new delayed");
  await f.say("/project Notes");
  f.t3.launchThread = launch;
  const next = await f.restart(8_000);
  assert.deepEqual(lookups, ["launch"]);
  assert.equal(f.t3.threads.size, 2);
  f.t3.calls.length = 0;
  await expectLaunch(next, "p-notes");
});
