import {
  approvalKindMatches,
  describeApproval,
  describeRequestKind,
  formatQuestions,
} from "./policy.mjs";

export const pendingRequests = {
  async findWaitingApprovals(threadId, items) {
    const fromItems = (items ?? []).filter(item => item.type === "approval_request" && item.status === "waiting");
    if (fromItems.length) return fromItems;
    const latest = await this.t3.readThread({ threadId, view: "activity", limit: 50, maxCharsPerItem: 4000 });
    return (latest.items ?? []).filter(item => item.type === "approval_request" && item.status === "waiting");
  },

  async pendingApprovals(record, items) {
    const [runtimeRequests, waitingItems] = await Promise.all([
      this.t3.pendingRuntimeRequests(record.threadId).catch(() => []),
      this.findWaitingApprovals(record.threadId, items),
    ]);
    const requests = runtimeRequests.filter(request => request.kind !== "user_input");
    if (requests.length) {
      const used = new Set();
      return requests.map(request => {
        let item = waitingItems.find(candidate => !used.has(candidate.itemId) && approvalKindMatches(candidate.title, request.kind));
        item = item ?? waitingItems.find(candidate => !used.has(candidate.itemId));
        if (item) used.add(item.itemId);
        return {
          requestId: request.id,
          kind: request.kind,
          description: item ? describeApproval(item) : describeRequestKind(request.kind),
        };
      });
    }
    return waitingItems.map(item => ({
      requestId: null,
      kind: item.title,
      description: describeApproval(item),
    }));
  },

  async inspectPending(record, incrementalItems) {
    const list = await this.t3.pendingList(record.threadId);
    const requestIds = list.requestIds ?? [];
    if (requestIds.length) {
      const questions = [];
      for (const requestId of requestIds) {
        const data = await this.t3.pendingRead(record.threadId, requestId);
        for (const question of data.questions ?? []) questions.push(question);
      }
      const key = `q:${requestIds.join("|")}`;
      const lines = [`会话 ${record.code} 等待你的回答：`, formatQuestions(questions)];
      if (questions.length > 1) lines.push(`请按顺序分 ${questions.length} 行回复，或打开 T3：${record.link}`);
      return { key, text: lines.join("\n") };
    }
    const approvals = await this.pendingApprovals(record, incrementalItems);
    if (approvals.length) {
      const lines = [`会话 ${record.code} 等待审批：`];
      approvals.forEach((item, index) => lines.push(`${index + 1}. ${item.description}`));
      lines.push("可说“批准第一项”或“拒绝第一项”，核对后再确认。");
      lines.push(approvals.length > 1
        ? "回复 /approve <序号> 或 /reject <序号> [原因]；/approve all 批准全部。"
        : "回复 /approve 批准，或 /reject [原因] 拒绝。");
      return { key: `a:${approvals.map(item => item.requestId ?? item.description).join("|")}`, text: lines.join("\n") };
    }
    return { key: `w:${record.threadId}`, text: `会话 ${record.code} 等待你处理。\nT3：${record.link}` };
  },
};
