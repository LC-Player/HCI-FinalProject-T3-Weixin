import { isTerminal, statusLabel, threadCode } from "./policy.mjs";
import {
  findWebRunAnswer,
  isLocalActivity,
  readWebActivity,
  readWebActivityItem,
  readWebActivityText,
} from "./web-activity.mjs";

const WEB_IDLE_INTERVAL_MS = 10_000;
const MAX_ACTIVITY_PAGES = 3;

function isWebMessage(item) {
  return item.type === "user_message" &&
    item.createdBy === "user" && item.creationSource === "web";
}

function messageLabel(record, id) {
  return `T3 Web ${record.code} #${threadCode(id)}`;
}

function runStatus(read, runId) {
  if (!runId) return undefined;
  const run = read.recentRuns?.find(item => item.runId === runId);
  return run?.status;
}

export const webMessageSync = {
  isWebSelected(record) {
    return this.currentRecord()?.threadId === record.threadId;
  },

  selectWebThread(threadId, position) {
    if (this.state.webSelection?.threadId === threadId) return;
    this.state.webSelection = threadId ? { threadId, position } : null;
    this.webPollAfter.delete(threadId);
  },

  async checkpointWebThread(threadId) {
    if (!threadId) return this.selectWebThread(null);
    if (this.state.webSelection?.threadId === threadId) return;
    const read = await readWebActivity(this.t3, threadId, { limit: 1 });
    this.selectWebThread(threadId, read.items?.at(-1)?.position ?? -1);
    return read;
  },

  shouldPollWeb(record, active) {
    if (record.recipient !== this.ownerId) return false;
    return this.hasWebWork(record) && this.webPollDue(record, active);
  },

  hasWebWork(record) {
    return this.isWebSelected(record) || record.webPending.length > 0;
  },

  webPollDue(record, active) {
    const now = this.now();
    if (record.nextPollAt > now) return false;
    const idleDue = this.webPollAfter.get(record.threadId) ?? now;
    return active || now >= idleDue;
  },

  async pollWithWeb(record, active) {
    const read = await this.pollWebActivity(record);
    if (read.hasMore) return await this.save();
    await this.settleWebMessages(record, read);
    await this.saveWebPoll(record, active);
    this.webPollAfter.set(record.threadId, this.now() + WEB_IDLE_INTERVAL_MS);
  },

  async saveWebPoll(record, active) {
    if (active || record.webPending.length) {
      return await this.pollThread(record);
    }
    record.pollErrors = 0;
    record.pollErrorNotified = false;
    record.nextPollAt = 0;
    await this.save();
  },

  async pollWebActivity(record) {
    const { threadId } = record;
    if (!this.isWebSelected(record)) {
      const read = await readWebActivity(this.t3, threadId, { limit: 1 });
      return { ...read, hasMore: false };
    }
    const checkpoint = await this.checkpointWebThread(threadId);
    if (checkpoint) return { ...checkpoint, hasMore: false };
    return await this.consumeWebPages(record, this.state.webSelection);
  },

  async consumeWebPages(record, selection) {
    let read;
    for (let page = 0; page < MAX_ACTIVITY_PAGES; page++) {
      read = await this.consumeWebPage(record, selection);
      if (!read.hasMore) break;
    }
    return read;
  },

  async consumeWebPage(record, selection) {
    const read = await readWebActivity(this.t3, record.threadId, {
      afterPosition: selection.position,
    });
    const items = newerItems(read, selection.position);
    const { threadId } = record;
    const messages = items.filter(item => isLocalActivity(item, threadId))
      .filter(isWebMessage);
    for (const item of messages) await this.queueWebMessage(record, item);
    const position = items.at(-1)?.position ?? selection.position;
    selection.position = forwardBoundary(read, selection.position, position);
    return read;
  },

  async queueWebMessage(record, item) {
    if (!item.messageId) return;
    const key = `message:${item.messageId}`;
    if (Object.hasOwn(record.webSeen, key)) return;
    const text = await readWebActivityText(this.t3, record.threadId, item);
    const label = messageLabel(record, item.messageId);
    this.outbox.enqueue(`[${label}]\n${text}`);
    record.webSeen[key] = true;
    record.webPending.push({
      id: item.messageId, itemId: item.itemId,
      position: item.position, runId: item.runId,
    });
  },

  async settleWebMessages(record, read) {
    const pending = [];
    for (const message of record.webPending) {
      if (!await this.settleWebMessage(record, message, read)) {
        pending.push(message);
      }
    }
    record.webPending = pending;
  },

  async settleWebMessage(record, message, read) {
    await this.refreshWebRun(record.threadId, message);
    const status = runStatus(read, message.runId);
    if (!isTerminal(status)) return false;
    await this.queueWebResult(record, message, status);
    return true;
  },

  async refreshWebRun(threadId, message) {
    if (message.runId) return;
    const item = await readWebActivityItem(this.t3, threadId, message.itemId);
    message.runId = item?.runId ?? null;
  },

  webRunNotified(record, runId) {
    return Object.hasOwn(record.webCompletedRuns, `run:${runId}`);
  },

  async queueWebResult(record, message, status) {
    if (this.webRunNotified(record, message.runId)) return;
    const label = messageLabel(record, message.id);
    const summary = `[${label}] ${statusLabel(status)}`;
    const answer = await findWebRunAnswer(this.t3, record.threadId, message);
    this.outbox.enqueue(answer ? `${summary}\n${answer}` : summary);
    record.webCompletedRuns[`run:${message.runId}`] = true;
  },
};

function newerItems(read, position) {
  return (read.items ?? []).filter(item => item.position > position);
}

function forwardBoundary(read, previous, position) {
  if (read.hasMore && position <= previous) {
    throw new Error("T3 did not page to newer activity");
  }
  return Math.max(previous, position);
}
