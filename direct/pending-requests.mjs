import { createHash } from "node:crypto";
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

export function pendingFromProjection(projection = {}) {
  const requests = projection.runtimeRequests ?? [];
  const items = waiting(projection.turnItems);
  return requests.filter(r => r.status === "pending").map(request => {
    const matches = items.filter(item => item.requestId === request.id);
    const approval = matches.length === 1 ? matches[0] : null;
    return { id: request.id, kind: request.kind, approval };
  });
}

function matchesRequest({ id, kind, approval }) {
  if (!id || approval?.requestId !== id) return false;
  return approval.requestKind === kind;
}

function verifiedDetail(request) {
  if (!matchesRequest(request)) return null;
  const { title, prompt } = request.approval;
  if (!approvalKindMatches(title, request.kind)) return null;
  return prompt?.trim();
}

function describeRequest(request) {
  const text = verifiedDetail(request);
  return {
    requestId: text ? request.id : null,
    kind: request.kind,
    detail: request.approval?.prompt,
    description: text
      ? describeApproval({ title: request.approval.title, text })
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

function approvalIdentity(item) {
  const parts = [item.requestId, item.kind, item.description];
  if (item.detail && !item.description.endsWith(item.detail)) {
    parts.push(createHash("sha256").update(item.detail).digest("hex"));
  }
  return parts;
}

export function approvalKey(approvals) {
  return "a:" + JSON.stringify(approvals.map(approvalIdentity));
}

function rememberApproval(record, key, review) {
  // An unsolicited update must not retarget an earlier numbered reply.
  if (!review && record.approvalKey) return;
  record.approvalKey = key;
  record.deliveredApprovalKey = null;
}

function approvalNotice(record, approvals, review) {
  if (!approvals.length) return waitingNotice(record);
  const key = approvalKey(approvals);
  if (invalidList(approvals)) return unverified(record, key);
  rememberApproval(record, key, review);
  const lines = [`会话 ${record.code} 等待审批：`];
  approvals.forEach((item, i) => lines.push(`${i + 1}. ${item.description}`));
  lines.push("可说“批准第一项”或“拒绝第一项”，核对后再确认。");
  lines.push(approvalHint(record.approvalKey === key, approvals.length));
  return reviewedNotice(record, key, lines.join("\n"));
}

function invalidList(approvals) {
  const ids = approvals.map(a => a.requestId);
  return ids.some(id => !id) || new Set(ids).size !== ids.length;
}

function unverified(record, key) {
  record.approvalKey = null;
  record.deliveredApprovalKey = null;
  const text = `会话 ${record.code} 等待审批，无法核实审批内容，请在 T3 处理。`;
  return { key, text, label: "等待审批" };
}

function reviewedNotice(record, key, text) {
  const notice = { key, text, label: "等待审批" };
  if (record.approvalKey === key) {
    notice.review = { threadId: record.threadId, key, kind: "approval" };
  }
  return notice;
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

export function requirePromptDelivery(bridge, { promptId }) {
  if (!promptId || bridge.state.outbox.some(entry => entry.id === promptId)) {
    throw new Error("请等确认提示送达后重新选择。");
  }
}

export function requireReplyThread(bridge) {
  const { replyConflict, activeProjectId, threads } = bridge.state;
  if (!bridge.currentRecord()) return;
  if (replyConflict?.projectId !== activeProjectId) return;
  const code = threads[replyConflict.threadId]?.code;
  throw new Error(`上一条待处理通知来自会话 ${code}。` +
    `请先 /use ${code}，或发送 /status 核对当前会话。`);
}

export function questionKey(requests) {
  const hash = createHash("sha256").update(JSON.stringify(requests));
  return "q:" + hash.digest("hex");
}

export async function readQuestions(t3, threadId, ids) {
  if (!uniqueIds(ids)) throw new Error("问题编号异常，请在 T3 处理。");
  const requests = [];
  for (const id of ids) {
    const data = await t3.pendingRead(threadId, id);
    verifyRequestId(data, id);
    requests.push({ requestId: id, questions: data.questions ?? [] });
  }
  return requests;
}

function verifyRequestId(data, id) {
  if (data.requestId != null && data.requestId !== id) {
    throw new Error("问题编号已变化，请重新核对。");
  }
}

function uniqueIds(ids) {
  return ids.every(Boolean) && new Set(ids).size === ids.length;
}

function validQuestions({ questions }) {
  if (!questions.length || !uniqueIds(questions.map(q => q.id))) {
    return false;
  }
  return questions.every(q => q.question?.trim());
}

function rememberQuestions(record, key, polling) {
  if (polling && record.questionKey) return;
  record.questionKey = key;
  record.deliveredQuestionKey = null;
}

async function questionNotice(t3, record, ids, polling) {
  const requests = await readQuestions(t3, record.threadId, ids);
  const key = questionKey(requests);
  if (!requests.every(validQuestions)) {
    return { key, text: "问题内容或编号异常，请在 T3 处理。" };
  }
  rememberQuestions(record, key, polling);
  const questions = requests.flatMap(r => r.questions);
  return formatNotice(record, key, questions);
}

function formatNotice(record, key, questions) {
  const lines = [`会话 ${record.code} 等待你的回答：`, formatQuestions(questions)];
  if (key !== record.questionKey) {
    lines.push("问题已变化，请发送 /status 重新核对。");
    return { key, text: lines.join("\n"), label: "等待回答" };
  }
  if (questions.length > 1) {
    lines.push(`请按顺序分 ${questions.length} 行回复，或打开 T3：${record.link}`);
  }
  return {
    key, text: lines.join("\n"), label: "等待回答",
    review: { threadId: record.threadId, key, kind: "question" },
  };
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
    return requests.map(describeRequest);
  },

  async inspectPending(record, items, { polling = false } = {}) {
    const list = await this.t3.pendingList(record.threadId);
    const ids = list.requestIds ?? [];
    if (ids.length) return questionNotice(this.t3, record, ids, polling);
    // A short status page can omit earlier entries in a numbered list.
    const activity = polling ? items : [];
    const approvals = await this.pendingApprovals(record, activity);
    return approvalNotice(record, approvals, !polling);
  },
};
