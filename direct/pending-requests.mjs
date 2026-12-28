import {
  approvalKindMatches,
  describeApproval,
  describeRequestKind,
  formatQuestions,
} from "./policy.mjs";

function waiting(items = []) {
  return items.filter(item =>
    item.type === "approval_request" && item.status === "waiting");
}

function takeItem(items, kind) {
  const index = items.findIndex(item => approvalKindMatches(item.title, kind));
  return items.splice(Math.max(0, index), 1)[0];
}

function describeRequest(request, items) {
  const item = takeItem(items, request.kind);
  return {
    requestId: request.id,
    kind: request.kind,
    description: item ? describeApproval(item)
      : describeRequestKind(request.kind),
  };
}

function withoutIds(items) {
  return items.map(item => ({
    requestId: null,
    kind: item.title,
    description: describeApproval(item),
  }));
}

export function approvalKey(approvals) {
  return "a:" + JSON.stringify(approvals.map(item =>
    [item.requestId, item.kind, item.description]));
}

function rememberApproval(record, key, review) {
  // An unsolicited update must not retarget an earlier numbered reply.
  if (review || !record.approvalKey) record.approvalKey = key;
}

function approvalNotice(record, approvals, review) {
  if (!approvals.length) return waitingNotice(record);
  const key = approvalKey(approvals);
  rememberApproval(record, key, review);
  const lines = [`会话 ${record.code} 等待审批：`];
  approvals.forEach((item, i) => lines.push(`${i + 1}. ${item.description}`));
  lines.push("可说“批准第一项”或“拒绝第一项”，核对后再确认。");
  lines.push(approvalHint(record.approvalKey === key, approvals.length));
  return { key, text: lines.join("\n") };
}

function waitingNotice(record) {
  return {
    key: `w:${record.threadId}`,
    text: `会话 ${record.code} 等待你处理。\nT3：${record.link}`,
  };
}

function approvalHint(current, count) {
  if (!current) return "审批已变化，请发送 /status 重新核对。";
  return count > 1
    ? "回复 /approve <序号> 或 /reject <序号> [原因]；/approve all 批准全部。"
    : "回复 /approve 批准，或 /reject [原因] 拒绝。";
}

async function questionNotice(t3, record, ids) {
  const questions = [];
  for (const id of ids) {
    const data = await t3.pendingRead(record.threadId, id);
    questions.push(...(data.questions ?? []));
  }
  const lines = [`会话 ${record.code} 等待你的回答：`, formatQuestions(questions)];
  if (questions.length > 1) {
    lines.push(`请按顺序分 ${questions.length} 行回复，或打开 T3：${record.link}`);
  }
  return { key: "q:" + ids.join("|"), text: lines.join("\n") };
}

export const pendingRequests = {
  async findWaitingApprovals(threadId, items) {
    const fromItems = waiting(items);
    if (fromItems.length) return fromItems;
    const latest = await this.t3.readThread({
      threadId, view: "activity", limit: 50, maxCharsPerItem: 4000,
    });
    return waiting(latest.items);
  },

  async pendingApprovals(record, items) {
    const [runtime, activity] = await Promise.all([
      this.t3.pendingRuntimeRequests(record.threadId).catch(() => []),
      this.findWaitingApprovals(record.threadId, items),
    ]);
    const requests = runtime.filter(r => r.kind !== "user_input");
    if (!requests.length) return withoutIds(activity);
    return requests.map(request => describeRequest(request, activity));
  },

  async inspectPending(record, items, { polling = false } = {}) {
    const list = await this.t3.pendingList(record.threadId);
    const ids = list.requestIds ?? [];
    if (ids.length) return questionNotice(this.t3, record, ids);
    // A short status page can omit earlier entries in a numbered list.
    const activity = polling ? items : [];
    const approvals = await this.pendingApprovals(record, activity);
    return approvalNotice(record, approvals, !polling);
  },
};
