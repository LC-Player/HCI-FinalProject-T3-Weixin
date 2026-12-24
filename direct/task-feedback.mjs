import { isTerminal } from "./policy.mjs";

const LIVE_STATUSES = new Set([
  "preparing", "starting", "queued", "running", "waiting",
]);

export function hasLiveActivity(record) {
  if (record.submission?.needsRead) return true;
  if (isTerminal(record.status)) return false;
  return [
    LIVE_STATUSES.has(record.status),
    record.lastPendingCount > 0,
  ].includes(true);
}

export function hasPendingSend(inbox, threadId) {
  return Object.values(inbox).some(intent =>
    awaitingAcceptance(intent, threadId),
  );
}

function awaitingAcceptance(intent, threadId) {
  const plan = intent.plan;
  if (!isSendTo(plan, threadId)) return false;
  return !intent.unknown || plan.step?.identity.mode === "extended";
}

function isSendTo(plan, threadId) {
  if (plan?.purpose !== "send") return false;
  return plan.operations[0].args.threadId === threadId;
}

export function acceptTask(record, result, previousRunId = "") {
  const queued = [result.delivery, result.status].includes("queued");
  record.submission = {
    runId: result.runId ?? "", previousRunId, queued, needsRead: true,
  };
  record.status = result.status === "accepted" ? "unknown" : result.status;
  record.status ??= "unknown";
  record.latestRunId = result.runId ?? "";
  record.lastPendingCount = 0;
  if (queued) record.queuedRunId = result.runId ?? record.queuedRunId;
  return formatAcceptance(record.code, queued, result.status);
}

function formatAcceptance(code, queued, status) {
  const running = status === "running" ? "执行中" : "";
  const label = queued ? "排队中" : running;
  return [`会话 ${code} 已受理`, label].filter(Boolean).join(" · ");
}

export function submittedActivity(record, read) {
  const { submission } = record;
  const { thread } = read;
  if (!submission) return thread;
  submission.needsRead = false;
  if (submission.runId) return activityForRun(submission.runId, read);
  return activityForUnresolvedRun(record, thread, submission.previousRunId);
}

function activityForUnresolvedRun(record, thread, previousRunId) {
  if (thread.latestRunId === previousRunId) return null;
  bindSubmissionRun(record, thread.latestRunId);
  return thread;
}

function bindSubmissionRun(record, runId) {
  if (!runId) return;
  record.submission.runId = runId;
  if (record.submission.queued) record.queuedRunId = runId;
}

function activityForRun(runId, { thread, recentRuns = [] }) {
  if (isReportedRun(thread, runId)) {
    return {
      ...thread, latestRunId: runId,
      recentRuns: thread.recentRuns ?? recentRuns,
    };
  }
  return activityFromRun(runId, thread, recentRuns);
}

function isReportedRun(thread, runId) {
  const reportedRunId = thread.activeRunId ?? thread.latestRunId;
  return reportedRunId === runId;
}

function activityFromRun(runId, thread, recentRuns) {
  const run = recentRuns.find(run => run.runId === runId);
  if (!run) return null;
  return {
    ...thread,
    latestRunId: runId,
    status: run.status,
    recentRuns,
  };
}

export function queueNotice(record) {
  if (record.status !== "queued") return null;
  if (queueAlreadyReported(record)) return null;
  markQueueReported(record);
  return `会话 ${record.code} 排队中`;
}

function markQueueReported(record) {
  record.queuedRunId = record.latestRunId;
  if (record.submission) record.submission.queued = true;
}

function queueAlreadyReported(record) {
  if (!record.latestRunId) {
    return record.submission?.queued ?? record.queuedRunId === "";
  }
  return record.submission?.queued ||
    record.latestRunId === record.queuedRunId;
}
