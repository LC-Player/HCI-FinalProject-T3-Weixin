import { randomUUID } from "node:crypto";

import { splitMessage } from "./policy.mjs";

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

  confirmReview({ threadId, key }) {
    const record = this.store.state.threads[threadId];
    if (record?.approvalKey === key) record.deliveredApprovalKey = key;
  }
}
