import { focus, initInteraction } from "./interaction.mjs";

export function createEmptyState() {
  const state = {
    cursor: "",
    seen: [],
    inbox: {},
    outbox: [],
    contextToken: "",
    activeProjectId: null,
    replyConflict: null,
    activeThreadByProject: {},
    webSelection: null,
    threads: {},
    selection: { modelSelection: null },
    efforts: {},
    permissions: {},
    providerModels: {},
    pendingNew: false,
    lastThreadList: { projectId: null, threadIds: [] },
    lastChanges: null,
    threadCodes: {},
  };
  focus(state);
  return state;
}

export function createThreadRecord() {
  return {
    threadId: "",
    code: "",
    projectId: null,
    projectTitle: "",
    projectPath: "",
    title: "",
    link: "",
    providerInstanceId: "",
    model: "",
    status: "preparing",
    latestRunId: "",
    submission: null,
    queuedRunId: null,
    lastPosition: -1,
    baselineChanges: null,
    progressNotified: false,
    runStartedAt: 0,
    recipient: "",
    createdAt: 0,
    updatedAt: 0,
    notifiedRunId: null,
    notifiedPhase: null,
    notifiedTerminal: null,
    pendingKey: null,
    lastPendingCount: 0,
    stopPending: false,
    pollErrors: 0,
    pollErrorNotified: false,
    nextPollAt: 0,
    webSeen: {},
    webPending: [],
    webCompletedRuns: {},
  };
}

function objectOr(value, fallback) {
  return value && typeof value === "object" ? value : fallback;
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

function textOf(value) {
  return typeof value === "string" ? value : "";
}

function restoreCursor(cursor) {
  if (!cursor) return "";
  return typeof cursor === "string" ? cursor : JSON.stringify(cursor);
}

function restoreSelection(state, raw) {
  state.activeProjectId = raw.activeProjectId ?? null;
  state.activeThreadByProject = objectOr(raw.activeThreadByProject, {});
  state.webSelection = objectOr(raw.webSelection, null);
  state.selection.modelSelection = raw.selection?.modelSelection ?? null;
  state.efforts = { ...objectOr(raw.efforts, {}) };
  state.permissions = { ...objectOr(raw.permissions, {}) };
  state.providerModels = objectOr(raw.providerModels, {});
  state.pendingNew = Boolean(raw.pendingNew);
  state.threadCodes = objectOr(raw.threadCodes, {});
}

function restoreThreadHistory(state, raw) {
  const list = objectOr(raw.lastThreadList, {});
  state.lastThreadList = {
    projectId: list.projectId ?? null,
    threadIds: listOf(list.threadIds),
  };
  state.lastChanges = objectOr(raw.lastChanges, null);
  for (const [key, value] of Object.entries(raw.threads ?? {})) {
    if (value?.threadId !== key) continue;
    state.threads[key] = { ...createThreadRecord(), ...value };
    state.threads[key].stopPending = false;
  }
}

function restoreJournal(state, raw) {
  state.cursor = restoreCursor(raw.cursor);
  state.inbox = objectOr(raw.inbox, {});
  state.outbox = [...listOf(raw.outbox)];
  state.seen = listOf(raw.seen).map(String);
  state.contextToken = textOf(raw.contextToken);
}

export function normalizeState(raw) {
  const state = createEmptyState();
  if (!objectOr(raw, null)) return state;
  restoreJournal(state, raw);
  restoreSelection(state, raw);
  restoreThreadHistory(state, raw);
  initInteraction(state, raw);
  return state;
}
