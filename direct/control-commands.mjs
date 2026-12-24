import { setTimeout as sleep } from "node:timers/promises";
import {
  isTerminal,
  parseApprovalArg,
  statusLabel,
} from "./policy.mjs";

export const controlCommands = {
  async cmdApprove(arg, requestId) {
    const record = this.requireCurrentThread();    const pending = await this.t3.pendingList(record.threadId).catch(() => ({ requestIds: [] }));
    if ((pending.requestIds ?? []).length) throw new Error("当前等待你回答问题，请直接回复答案。");
    const approvals = await this.pendingApprovals(record);
    if (!approvals.length) return `会话 ${record.code} 当前没有等待审批的请求。`;
    const value = String(arg ?? "").trim();
    let targets;
    if (typeof requestId === "string" && requestId) {
      targets = approvals.filter(item => item.requestId === requestId);
      if (targets.length !== 1) return "审批已变化，请重新核对。";
    } else if (value.toLowerCase() === "all") {
      targets = approvals;
    } else {
      const { index } = parseApprovalArg(value, approvals.length);
      targets = [approvals[index - 1]];
    }
    if (targets.some(target => !target.requestId)) throw new Error("未能读取审批请求编号，请稍后重试。");
    const operations = this.approvalOperations(record, targets, "accept");
    const completed = targets;
    const reply = completed.length === 1
      ? `已批准会话 ${record.code} 的审批：${completed[0].description}`
      : `已批准会话 ${record.code} 的 ${completed.length} 项审批。`;
    return await this.runPlan("reply", operations, { reply });
  },

  async cmdReject(arg, requestId) {
    const record = this.requireCurrentThread();
    const approvals = await this.pendingApprovals(record);
    if (!approvals.length) return `会话 ${record.code} 当前没有等待审批的请求。`;
    const value = String(arg ?? "").trim();
    let targets;
    let feedback = "";
    if (typeof requestId === "string" && requestId) {
      targets = approvals.filter(item => item.requestId === requestId);
      if (targets.length !== 1) return "审批已变化，请重新核对。";
    } else if (value.toLowerCase() === "all") {
      targets = approvals;
    } else {
      const parsed = parseApprovalArg(value, approvals.length);
      targets = [approvals[parsed.index - 1]];
      feedback = parsed.feedback;
    }
    if (targets.some(target => !target.requestId)) throw new Error("未能读取审批请求编号，请稍后重试。");
    const operations = this.approvalOperations(
      record, targets, "decline", feedback,
    );
    const completed = targets;
    const reply = completed.length === 1
      ? `已拒绝会话 ${record.code} 的审批：${completed[0].description}${feedback ? `（原因：${feedback}）` : ""}`
      : `已拒绝会话 ${record.code} 的 ${completed.length} 项审批。`;
    return await this.runPlan("reply", operations, { reply });
  },

  approvalOperations(record, targets, decision, feedback) {
    return targets.map(target => ({
      kind: "approval",
      args: {
        threadId: record.threadId,
        requestId: target.requestId,
        decision,
        ...(feedback ? { feedback } : {}),
      },
    }));
  },

  async cmdStop(arg, meta) {
    const record = this.requireCurrentThread();
    const initial = await this.t3.readThread({ threadId: record.threadId, view: "activity", limit: 1, maxCharsPerItem: 1000 });
    const initialStatus = initial.thread?.status;
    if (isTerminal(initialStatus) || initialStatus === "idle") {
      return `会话 ${record.code} 当前未在运行（状态：${statusLabel(initialStatus)}）。`;
    }
    const args = {
      threadId: record.threadId, stop: true, reason: "微信请求停止",
      clientRequestId: `wx-stop-${meta.id}`,
    };
    return await this.runPlan("stop", [{ kind: "interrupt", args }], {
      initialStatus,
    });
  },

  async completeStop(plan) {
    const { threadId } = plan.operations[0].args;
    const record = this.state.threads[threadId];
    let finalStatus = plan.context.initialStatus;
    let latestRunId = record.latestRunId;
    for (let attempt = 0; attempt < 12; attempt++) {
      await sleep(500);
      const read = await this.t3.readThread({
        threadId, view: "activity", limit: 1, maxCharsPerItem: 1000,
      });
      finalStatus = read.thread?.status ?? finalStatus;
      latestRunId = read.thread?.latestRunId ?? latestRunId;
      if (isTerminal(finalStatus)) break;
    }
    record.status = finalStatus;
    record.latestRunId = latestRunId ?? record.latestRunId;
    if (isTerminal(finalStatus)) {
      record.notifiedRunId = record.latestRunId;
      record.notifiedPhase = finalStatus;
      record.notifiedTerminal = `${record.latestRunId}:${finalStatus}`;
      record.pendingKey = null;
      record.lastPendingCount = 0;
      const label = ["interrupted", "cancelled"].includes(finalStatus) ? "已停止" : "已结束";
      return `会话 ${record.code} ${label}（状态：${statusLabel(finalStatus)}，T3: ${finalStatus}）。`;
    }
    return `已请求停止会话 ${record.code}；当前状态：${statusLabel(finalStatus)}。最终状态到达后会通知。`;
  },
};
