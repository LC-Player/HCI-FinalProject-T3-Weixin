import { randomUUID } from "node:crypto";
import { focus, retainGuards } from "./interaction.mjs";

function selectable(current) {
  return current.threadId &&
    ["normal", "question", "approval"].includes(current.kind);
}

function selected(current, threadId) {
  return selectable(current) && current.threadId === threadId;
}

function reminder(state, record, label = "等待处理") {
  const code = record?.code;
  const hint = state.interaction.kind === "new"
    ? "当前仍在等待新建会话的任务。"
    : "当前交互不变。";
  return `后台会话 ${code} ${label}。${hint}` +
    `请发送 /use ${code}，再发送 /status 核对。`;
}

function background(current, record, notice) {
  if (!selected(current, record.threadId)) return true;
  return current.kind === "question" && notice.review?.kind === "approval";
}

function conflictReview(current, threadId) {
  if (!selectable(current.previous ?? current)) return;
  if (current.threadId === threadId) return;
  return { threadId, version: current.version, conflict: true };
}

function supersede(queue, threadId) {
  for (const entry of queue) {
    if (entry.review?.threadId === threadId) entry.review.obsolete = true;
  }
}

function sameNotice(queue, version, notice) {
  if (!notice.review) return false;
  return queue.some(({ review }) =>
    review?.version === version && review.key === notice.key &&
    !review.obsolete);
}

export function enqueueWaiting(bridge, record, notice) {
  const { state, outbox } = bridge;
  const { interaction } = state;
  const { threadId } = record;
  if (background(interaction, record, notice)) {
    const review = conflictReview(interaction, threadId);
    outbox.enqueue(reminder(state, record, notice.label), review);
    return;
  }
  if (sameNotice(state.outbox, interaction.version, notice)) return;
  supersede(state.outbox, threadId);
  outbox.enqueue(notice.text, {
    threadId, version: interaction.version, ...notice.review,
  });
}

export function enqueueStatus(bridge, record, notice, text) {
  const { state, outbox } = bridge;
  const { version } = state.interaction;
  const { threadId } = record;
  supersede(state.outbox, threadId);
  outbox.enqueue(text, {
    threadId, version, resolved: !notice, ...notice?.review,
  });
}

function matches(state, review) {
  const current = state.interaction;
  if (review.version !== current.version || review.obsolete) return false;
  return selected(current, review.threadId);
}

function reviewOf(queue, entry) {
  if (!entry) return;
  if (!entry.group) return entry.review;
  return queue.find(item => item.id === entry.group)?.review;
}

function reminderEntry(state, threadId) {
  const text = reminder(state, state.threads[threadId]);
  const review = conflictReview(state.interaction, threadId);
  return { id: randomUUID(), text, review };
}

function replace(queue, group, entry) {
  const count = queue.findIndex(item => item.id === group) + 1;
  queue.splice(0, count, entry);
}

export function prepareReview(state) {
  const [entry] = state.outbox;
  const review = reviewOf(state.outbox, entry);
  if (!review || keepText(state, review)) return false;
  const hint = reminderEntry(state, review.threadId);
  replace(state.outbox, entry.group ?? entry.id, hint);
  return true;
}

function keepText(state, review) {
  return review.conflict || matches(state, review);
}

function guardReply(state, review) {
  const { version, projectId } = state.interaction;
  if (version !== review.version) return;
  state.replyConflict = { projectId, threadId: review.threadId };
}

function activate(state, record, review) {
  const { key, kind } = review;
  if (kind === "question") {
    if (record.questionKey !== key) return;
    record.deliveredQuestionKey = key;
    record.approvalKey = record.deliveredApprovalKey = null;
    return updateFocus(state, kind, key);
  }
  completeReview(state, record, review);
}

function completeReview(state, record, review) {
  if (review.resolved) {
    record.questionKey = record.deliveredQuestionKey = null;
    record.approvalKey = record.deliveredApprovalKey = null;
    return updateFocus(state, "normal", null);
  }
  if (review.kind === "approval") acceptApproval(state, record, review);
}

function acceptApproval(state, record, { key, kind }) {
  if (record.approvalKey === key) {
    record.questionKey = record.deliveredQuestionKey = null;
    record.deliveredApprovalKey = key;
    return updateFocus(state, kind, key);
  }
}

function updateFocus(state, kind, key) {
  const { version } = state.interaction;
  focus(state, kind, { key });
  // Later reminders in the same batch still guard the selected thread.
  retainGuards(state, version);
}

export function confirmReview(state, review) {
  if (review.conflict) return guardReply(state, review);
  const record = state.threads[review.threadId];
  if (!matches(state, review)) {
    state.outbox.push(reminderEntry(state, review.threadId));
    return true;
  }
  return activate(state, record, review);
}
