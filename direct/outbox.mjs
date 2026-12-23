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

  enqueue(text) {
    if (!text) return;
    const chunks = this.chunked ? splitMessage(text) : [text];
    const queue = this.store.state.outbox;
    for (const chunk of chunks) {
      queue.push({ id: randomUUID(), text: chunk });
    }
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
      this.store.state.outbox.shift();
      await this.store.save();
    });
    return true;
  }
}
