import { randomUUID } from "node:crypto";

import { setDialog } from "./interaction.mjs";
import { splitMessage } from "./policy.mjs";
import { confirmReview, prepareReview } from "./review-delivery.mjs";

function attachReview(entries, review) {
  if (!review) return;
  const last = entries.at(-1);
  last.review = review;
  for (const entry of entries) entry.group = last.id;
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
    attachReview(entries, review);
    this.store.state.outbox.push(...entries);
  }

  enqueuePrompt(text) {
    this.enqueue(text);
    const { interaction, outbox } = this.store.state;
    setDialog(this.store.state, {
      ...interaction.dialog, promptId: outbox.at(-1).id,
    });
    return null;
  }

  flush() {
    this.sending ??= this.drain().finally(() => { this.sending = null; });
    return this.sending;
  }

  async drain() {
    let left = await this.store.run(() => this.store.state.outbox.length);
    while (left > 0) {
      left = await this.deliverNext(left - 1);
    }
  }

  async deliverNext(left) {
    const entry = await this.store.run(async () => {
      if (prepareReview(this.store.state)) await this.store.save();
      return this.store.state.outbox[0];
    });
    if (!entry) return false;
    try {
      await this.send(entry.text, entry.id);
    } catch (error) {
      this.log.error?.(`WeChat delivery failed: ${error.message}`);
      return false;
    }
    return this.store.run(() => this.confirm(left));
  }

  async confirm(left) {
    const { state } = this.store;
    const { review } = state.outbox.shift();
    const followUp = review && confirmReview(state, review);
    await this.store.save();
    return followUp ? state.outbox.length : left;
  }
}
