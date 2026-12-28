import { randomUUID } from "node:crypto";

import { splitMessage } from "./policy.mjs";

function replyConflict(state, threadId) {
  const projectId = state.activeProjectId;
  const selected = state.activeThreadByProject[projectId];
  return threadId === selected ? null : { projectId, threadId };
}

function acknowledge(record, key) {
  if (record.approvalKey === key) record.deliveredApprovalKey = key;
  if (record.questionKey === key) record.deliveredQuestionKey = key;
}

function clearResolved(record, resolved) {
  if (!resolved || record.questionKey !== resolved) return;
  record.questionKey = null;
  record.deliveredQuestionKey = null;
}

export class Outbox {
  constructor(store, send, log, chunked) {
    this.store = store;
    this.send = send;
    this.log = log;
    this.chunked = chunked;
    this.sending = null;
  }

  enqueue(text, review) {
    if (!text) return;
    const chunks = this.chunked ? splitMessage(text) : [text];
    const entries = chunks.map(text => ({ id: randomUUID(), text }));
    entries.at(-1).review = review;
    this.store.state.outbox.push(...entries);
  }

  flush() {
    this.sending ??= this.drain().finally(() => { this.sending = null; });
    return this.sending;
  }

  async drain() {
    const count = await this.store.run(() => this.store.state.outbox.length);
    for (let index = 0; index < count; index++) {
      if (!await this.deliverNext()) return;
    }
  }

  async deliverNext() {
    const entry = await this.store.run(() => this.store.state.outbox[0]);
    if (!entry) return false;
    try {
      await this.send(entry.text, entry.id);
    } catch (error) {
      this.log.error?.(`WeChat delivery failed: ${error.message}`);
      return false;
    }
    await this.store.run(async () => {
      if (entry.review) this.confirmReview(entry.review);
      this.store.state.outbox.shift();
      await this.store.save();
    });
    return true;
  }

  confirmReview({ threadId, key, resolved }) {
    const state = this.store.state;
    state.replyConflict = replyConflict(state, threadId);
    const record = state.threads[threadId];
    if (!record) return;
    if (key) acknowledge(record, key);
    clearResolved(record, resolved);
  }
}
