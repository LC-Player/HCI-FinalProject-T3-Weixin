import { StateWriteError } from "./state-store.mjs";
import { isTerminal, phaseOf } from "./policy.mjs";

const PROGRESS_NOTICE_DELAY_MS = 30_000;

function activeAt(record, now) {
  if (!record.recipient || record.status === "idle") return false;
  if (isTerminal(record.status)) return false;
  return (record.nextPollAt ?? 0) <= now;
}

function observeActivity(record, thread, items) {
  const positions = items.map(item => item.position).filter(Number.isInteger);
  record.lastPosition = Math.max(record.lastPosition, ...positions);
  record.link = thread.link ?? record.link;
  record.title = thread.title ?? record.title;
  record.providerInstanceId = thread.providerInstanceId
    ?? record.providerInstanceId;
  record.model = thread.model ?? record.model;
  record.pollErrors = 0;
  record.pollErrorNotified = false;
  record.nextPollAt = 0;
  record.status = thread.status ?? record.status;
  record.latestRunId = thread.latestRunId ?? record.latestRunId;
}

function shouldInspect(record, pendingCount, items) {
  if (!record.pendingKey || record.lastPendingCount !== pendingCount) {
    return true;
  }
  return items.some(item => item.status === "waiting" &&
    ["approval_request", "user_input_request"].includes(item.type));
}

export const threadMonitor = {
  async pollThreads() {
    const ids = await this.store.run(() => Object.keys(this.state.threads));
    for (const id of ids) {
      await this.pollTrackedThread(id);
    }
    await this.deliverIfInline();
  },

  async pollTrackedThread(id) {
    try {
      await this.store.run(async () => {
        const record = this.state.threads[id];
        if (activeAt(record, this.now())) await this.pollThread(record);
      });
    } catch (error) {
      if (error instanceof StateWriteError) throw error;
      await this.store.run(() => this.handlePollError(id, error));
    }
  },

  async pollThread(record) {
    const read = await this.t3.readThread({
      threadId: record.threadId,
      view: "activity",
      afterPosition: record.lastPosition,
      limit: 100,
      maxCharsPerItem: 6_000,
    });
    const { thread, items = [] } = read;
    if (!thread) throw new Error("T3 \u672a\u8fd4\u56de\u7ebf\u7a0b\u4fe1\u606f\u3002");
    observeActivity(record, thread, items);
    await this.queueActivityNotice(record, thread, items);
    await this.save();
  },

  async queueActivityNotice(record, thread, items) {
    const pendingCount = thread.pendingRequestCount ?? 0;
    const status = record.status;
    if (isTerminal(status)) {
      await this.queueTerminalNotice(record, thread, items);
      return;
    }
    if (pendingCount > 0 || status === "waiting") {
      await this.queueWaitingNotice(record, pendingCount, items);
      return;
    }
    this.queueProgressNotice(record);
  },

  async queueTerminalNotice(record, thread, items) {
    const runKey = record.latestRunId || thread.activeRunId || "";
    const terminalKey = `${runKey}:${record.status}`;
    if (record.notifiedTerminal === terminalKey) return;
    this.outbox.enqueue(await this.buildTerminalNotice(record, thread, items));
    record.notifiedTerminal = terminalKey;
    record.notifiedRunId = runKey;
    record.notifiedPhase = record.status;
    record.pendingKey = null;
    record.lastPendingCount = 0;
    record.progressNotified = true;
  },

  async queueWaitingNotice(record, count, items) {
    if (!shouldInspect(record, count, items)) return;
    const pending = await this.inspectPending(record, items);
    if (pending && record.pendingKey !== pending.key) {
      this.outbox.enqueue(pending.text);
      record.pendingKey = pending.key;
      record.notifiedRunId = record.latestRunId;
      record.notifiedPhase = "waiting";
      record.progressNotified = true;
    }
    record.lastPendingCount = count;
  },

  queueProgressNotice(record) {
    if (record.pendingKey) {
      record.pendingKey = null;
      record.progressNotified = false;
      record.runStartedAt = this.now();
    }
    record.lastPendingCount = 0;
    record.runStartedAt ||= record.createdAt || this.now();
    if (this.shouldNotifyProgress(record)) {
      const status = record.status === "running" ? "\u6267\u884c\u4e2d" : "\u6392\u961f\u4e2d";
      this.outbox.enqueue(`\u4f1a\u8bdd ${record.code} ${status}\uff08\u9879\u76ee ${record.projectTitle}\uff09`);
      record.progressNotified = true;
    }
  },

  shouldNotifyProgress(record) {
    if (record.progressNotified) return false;
    if (this.now() - record.runStartedAt < PROGRESS_NOTICE_DELAY_MS) {
      return false;
    }
    return ["queued", "running"].includes(phaseOf(record.status));
  },

  async handlePollError(id, error) {
    const record = this.state.threads[id];
    record.pollErrors = (record.pollErrors ?? 0) + 1;
    const delay = Math.min(30_000, 1_500 * 2 ** Math.min(record.pollErrors - 1, 5));
    record.nextPollAt = this.now() + delay;
    this.log.error?.(`T3 thread ${record.code}: ${error.message}`);
    if (record.pollErrors >= 3 && !record.pollErrorNotified) {
      this.outbox.enqueue(`T3 ${record.code}: ${error.message}`);
      record.pollErrorNotified = true;
    }
    await this.save();
  },
};
