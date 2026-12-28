import { setTimeout as sleep } from "node:timers/promises";
import { focus } from "./interaction.mjs";
import {
  approvalKey, requirePromptDelivery, requireReplyThread,
} from "./pending-requests.mjs";
import { isTerminal, parseApprovalArg, statusLabel } from "./policy.mjs";

const REVIEW = "审批已变化，请发送 /status 重新核对。";

function selectTargets(bridge, record, approvals, value, dialog) {
  if (dialog?.action === "approval") {
    requirePromptDelivery(bridge, dialog);
    if (dialog.threadId !== record.threadId) throw new Error(REVIEW);
    return { targets: voiceTarget(approvals, dialog) };
  }
  const current = bridge.state.interaction;
  requireDelivery(record, approvalKey(approvals), current);
  return selectByNumber(approvals, value);
}

function requireDelivery(record, key, current) {
  if (current.threadId !== record.threadId) throw new Error(REVIEW);
  if (record.approvalKey !== key) throw new Error(REVIEW);
  requireFocus(current, key);
  requireReceipt(record);
}

function requireReceipt(record) {
  if (record.deliveredApprovalKey !== record.approvalKey) {
    throw new Error("审批清单尚未送达，请发送 /status 重新核对。");
  }
}

function requireFocus(current, key) {
  if (current.kind !== "approval" || current.key !== key) {
    throw new Error(REVIEW);
  }
}

function voiceTarget(approvals, dialog) {
  const matches = approvals.filter(a => a.requestId === dialog.id);
  if (matches.length !== 1) throw new Error(REVIEW);
  if (dialog.key !== approvalKey(matches)) throw new Error(REVIEW);
  return matches;
}

function selectByNumber(approvals, value) {
  if (value.toLowerCase() === "all") return { targets: approvals };
  const { index, feedback } = parseApprovalArg(value, approvals.length);
  return { targets: [approvals[index - 1]], feedback };
}

function approvalReply(record, targets, action, feedback) {
  const prefix = `已${action}会话 ${record.code} 的`;
  if (targets.length > 1) return `${prefix} ${targets.length} 项审批。`;
  const reason = feedback ? `（原因：${feedback}）` : "";
  return `${prefix}审批：${targets[0].description}${reason}`;
}

function operations(threadId, targets, decision, feedback) {
  return targets.map(({ requestId }) => ({
    kind: "approval",
    args: { threadId, requestId, decision, ...(feedback ? { feedback } : {}) },
  }));
}

async function decide(bridge, record, value, dialog, decision) {
  requireThreadContext(bridge);
  requireReplyThread(bridge);
  const pending = await bridge.t3.pendingList(record.threadId);
  if (pending.requestIds?.length) {
    throw new Error("当前等待你回答问题，请直接回复答案。");
  }
  const approvals = await bridge.pendingApprovals(record);
  if (!approvals.length) return `会话 ${record.code} 当前没有等待审批的请求。`;
  checkApprovalDetails(approvals);
  const { targets, feedback } = selectTargets(
    bridge, record, approvals, value, dialog,
  );
  return submitDecision(bridge, record, targets, decision, feedback);
}

function requireThreadContext(bridge) {
  if (bridge.state.interaction.kind === "new") {
    throw new Error("正在等待新建会话。请先 /use 切换会话，再 /status 核对。");
  }
}

function checkApprovalDetails(approvals) {
  if (approvals.some(item => !item.requestId)) {
    throw new Error("无法核实审批内容，请在 T3 处理。");
  }
}

async function submitDecision(bridge, record, targets, decision, feedback) {
  const plan = operations(record.threadId, targets, decision, feedback);
  const action = decision === "accept" ? "批准" : "拒绝";
  const reply = approvalReply(record, targets, action, feedback);
  record.approvalKey = null;
  record.deliveredApprovalKey = null;
  focus(bridge.state);
  return bridge.runPlan("reply", plan, { reply });
}

function readActivity(t3, threadId) {
  return t3.readThread({
    threadId, view: "activity", limit: 1, maxCharsPerItem: 1000,
  });
}

async function waitForStop(t3, record, initialStatus) {
  let thread = { status: initialStatus, latestRunId: record.latestRunId };
  for (let attempt = 0; attempt < 12; attempt++) {
    await sleep(500);
    const read = await readActivity(t3, record.threadId);
    thread = mergeActivity(thread, read);
    if (isTerminal(thread.status)) break;
  }
  return thread;
}

function mergeActivity(previous, { thread, items, recentRuns }) {
  return {
    ...thread, items, recentRuns,
    status: thread?.status ?? previous.status,
    latestRunId: thread?.latestRunId ?? previous.latestRunId,
  };
}

function stopSummary(record, status) {
  const stopped = ["interrupted", "cancelled"].includes(status);
  const label = stopped ? "已停止" : "已结束";
  const state = `状态：${statusLabel(status)}，T3: ${status}`;
  return `会话 ${record.code} ${label}（${state}）。`;
}

async function stopReply(bridge, record, thread) {
  const summary = stopSummary(record, thread.status);
  if (!["completed", "failed"].includes(thread.status)) return summary;
  if (bridge.webRunNotified(record, thread.latestRunId)) return summary;
  const result = await bridge.buildTerminalNotice(
    record, thread, thread.items,
  );
  return summary + "\n" + result;
}

export const controlCommands = {
  async cmdApprove(arg, dialog) {
    const record = this.requireCurrentThread();
    const value = String(arg ?? "").trim();
    if (!/^(?:[0-9]+|all)?$/i.test(value)) {
      return "请使用 /approve、/approve <序号> 或 /approve all。";
    }
    return decide(this, record, value, dialog, "accept");
  },

  async cmdReject(arg, dialog) {
    const record = this.requireCurrentThread();
    const value = String(arg ?? "").trim();
    return decide(this, record, value, dialog, "decline");
  },

  async cmdStop(arg, meta) {
    requireThreadContext(this);
    const { threadId, code } = this.requireCurrentThread();
    const initial = await readActivity(this.t3, threadId);
    const initialStatus = initial.thread?.status;
    if (isTerminal(initialStatus) || initialStatus === "idle") {
      return `会话 ${code} 当前未在运行（状态：${statusLabel(initialStatus)}）。`;
    }
    const args = {
      threadId, stop: true, reason: "微信请求停止",
      clientRequestId: `wx-stop-${meta.id}`,
    };
    return this.runPlan("stop", [{ kind: "interrupt", args }], {
      initialStatus,
    });
  },

  async completeStop(plan) {
    const { threadId } = plan.operations[0].args;
    const record = this.state.threads[threadId];
    const { initialStatus } = plan.context;
    const thread = await waitForStop(this.t3, record, initialStatus);
    record.status = thread.status;
    record.latestRunId = thread.latestRunId;
    if (!isTerminal(thread.status)) {
      return `已请求停止会话 ${record.code}；当前状态：${statusLabel(thread.status)}。` +
        "最终状态到达后会通知。";
    }
    const key = `${record.latestRunId}:${record.status}`;
    if (record.notifiedTerminal === key) {
      return stopSummary(record, record.status);
    }
    const reply = await stopReply(this, record, thread);
    this.markTerminalNotified(record, record.latestRunId, key);
    return reply;
  },
};
