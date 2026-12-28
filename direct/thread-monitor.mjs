import { StateWriteError } from "./state-store.mjs";
import { isTerminal } from "./policy.mjs";
import {
  hasLiveActivity, hasPendingSend, queueNotice, submittedActivity,
} from "./task-feedback.mjs";

const PROGRESS_NOTICE_DELAY_MS = 30_000;

function activeAt(record, now) {
  if (!record.recipient) return false;
  if (!hasLiveActivity(record)) return false;
  return record.nextPollAt <= now;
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
  record.status = thread.status ?? "unknown";
}

function isWaiting(status, pendingCount) {
  return pendingCount > 0 || status === "waiting";
}

function shouldInspect(record, pendingCount, items) {
  if (!record.pendingKey || record.lastPendingCount !== pendingCount) {
    return true;
  }
  return items.some(item => item.status === "waiting" &&
    ["approval_request", "user_input_request"].includes(item.type));
}

function enqueueWaiting(bridge, record, pending) {
  const { threadId, code } = record;
  if (bridge.currentRecord()?.threadId === threadId) {
    bridge.outbox.enqueue(pending.text, pending.review ?? { threadId });
    return;
  }
  const text = `后台会话 ${code} ${pending.label ?? "等待处理"}。` +
    `请先 /use ${code}，再发送 /status 核对。`;
  bridge.outbox.enqueue(text, { threadId });
}

function noticeRunKey(record, thread) {
  return record.latestRunId || thread.activeRunId || "";
}

function formatProgressNotice(record) {
  return `会话 ${record.code} 执行中（项目 ${record.projectTitle}）`;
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
        await this.pollTrackedRecord(record);
      });
    } catch (error) {
      if (error instanceof StateWriteError) throw error;
      await this.store.run(() => this.handlePollError(id, error));
    }
  },

  async pollTrackedRecord(record) {
    const active = activeAt(record, this.now());
    if (this.shouldPollWeb(record, active)) {
      await this.pollWithWeb(record, active);
      return;
    }
    if (active) await this.pollThread(record);
  },

  async pollThread(record) {
    if (hasPendingSend(this.state.inbox, record.threadId)) {
      await this.save();
      return;
    }
    const read = await this.t3.readThread({
      threadId: record.threadId,
      view: "activity",
      afterPosition: record.lastPosition,
      limit: 100,
      maxCharsPerItem: 6_000,
    });
    const { thread, items = [] } = read;
    if (!thread) throw new Error("T3 未返回线程信息。");
    const activity = submittedActivity(record, read);
    observeActivity(record, activity ?? thread, items);
    await this.queueObservedActivity(record, activity, items);
    await this.save();
  },

  async queueObservedActivity(record, thread, items) {
    if (!thread) return;
    record.latestRunId = thread.latestRunId ?? record.latestRunId;
    this.outbox.enqueue(queueNotice(record));
    await this.queueActivityNotice(record, thread, items);
  },

  async queueActivityNotice(record, thread, items) {
    const pendingCount = thread.pendingRequestCount ?? 0;
    const status = record.status;
    if (isTerminal(status)) {
      await this.queueTerminalNotice(record, thread, items);
      return;
    }
    if (isWaiting(status, pendingCount)) {
      await this.queueWaitingNotice(record, pendingCount, items);
      return;
    }
    this.queueProgressNotice(record);
  },

  async queueTerminalNotice(record, thread, items) {
    const runKey = noticeRunKey(record, thread);
    const terminalKey = `${runKey}:${record.status}`;
    record.submission = null;
    if (record.notifiedTerminal === terminalKey) return;
    if (!this.webRunNotified(record, runKey)) {
      const text = await this.buildTerminalNotice(record, thread, items);
      this.outbox.enqueue(text);
    }
    this.markTerminalNotified(record, runKey, terminalKey);
  },

  markTerminalNotified(record, runKey, terminalKey) {
    record.submission = null;
    record.approvalKey = null;
    record.deliveredApprovalKey = null;
    record.notifiedTerminal = terminalKey;
    record.notifiedRunId = runKey;
    record.notifiedPhase = record.status;
    record.pendingKey = null;
    record.lastPendingCount = 0;
    record.progressNotified = true;
  },

  async queueWaitingNotice(record, count, items) {
    if (!shouldInspect(record, count, items)) return;
    const pending = await this.inspectPending(record, items, {
      polling: true,
    });
    this.applyWaitingNotice(record, pending);
    record.lastPendingCount = count;
  },

  applyWaitingNotice(record, pending) {
    if (!pending || record.pendingKey === pending.key) return;
    enqueueWaiting(this, record, pending);
    record.pendingKey = pending.key;
    record.notifiedRunId = record.latestRunId;
    record.notifiedPhase = "waiting";
    record.progressNotified = true;
  },

  queueProgressNotice(record) {
    this.clearPendingNotice(record);
    record.lastPendingCount = 0;
    record.runStartedAt ||= record.createdAt || this.now();
    if (this.shouldNotifyProgress(record)) {
      this.outbox.enqueue(formatProgressNotice(record));
      record.progressNotified = true;
    }
  },

  clearPendingNotice(record) {
    if (!record.pendingKey) return;
    record.pendingKey = null;
    record.progressNotified = false;
    record.runStartedAt = this.now();
  },

  shouldNotifyProgress(record) {
    if (record.progressNotified) return false;
    if (this.now() - record.runStartedAt < PROGRESS_NOTICE_DELAY_MS) {
      return false;
    }
    return record.status === "running";
  },

  async handlePollError(id, error) {
    const record = this.state.threads[id];
    record.pollErrors = (record.pollErrors ?? 0) + 1;
    const attempt = Math.min(record.pollErrors - 1, 5);
    const delay = Math.min(30_000, 1_500 * 2 ** attempt);
    record.nextPollAt = this.now() + delay;
    this.log.error?.(`T3 thread ${record.code}: ${error.message}`);
    if (record.pollErrors >= 3 && !record.pollErrorNotified) {
      this.outbox.enqueue(`T3 ${record.code}: ${error.message}`);
      record.pollErrorNotified = true;
    }
    await this.save();
  },
};
