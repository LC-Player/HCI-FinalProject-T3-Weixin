export function createEmptyState() {
  return {
    cursor: "",
    seen: [],
    inbox: {},
    outbox: [],
    contextToken: "",
    activeProjectId: null,
    activeThreadByProject: {},
    threads: {},
    selection: { modelSelection: null },
    providerModels: {},
    pendingNew: false,
    lastThreadList: { projectId: null, threadIds: [] },
    lastChanges: null,
    threadCodes: {},
  };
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
  };
}

export function normalizeState(raw) {
  const state = createEmptyState();
  if (!raw || typeof raw !== "object") return state;
  state.cursor = typeof raw.cursor === "string" ? raw.cursor : raw.cursor ? JSON.stringify(raw.cursor) : "";
  state.inbox = raw.inbox ?? {};
  state.outbox = raw.outbox ?? [];
  state.seen = Array.isArray(raw.seen) ? raw.seen.map(String) : [];
  state.contextToken = typeof raw.contextToken === "string" ? raw.contextToken : "";
  state.activeProjectId = raw.activeProjectId ?? null;
  state.activeThreadByProject = raw.activeThreadByProject && typeof raw.activeThreadByProject === "object" ? raw.activeThreadByProject : {};
  state.selection = { modelSelection: raw.selection?.modelSelection ?? null };
  state.providerModels = raw.providerModels && typeof raw.providerModels === "object" ? raw.providerModels : {};
  state.pendingNew = Boolean(raw.pendingNew);
  state.lastThreadList = raw.lastThreadList && typeof raw.lastThreadList === "object"
    ? { projectId: raw.lastThreadList.projectId ?? null, threadIds: Array.isArray(raw.lastThreadList.threadIds) ? raw.lastThreadList.threadIds : [] }
    : { projectId: null, threadIds: [] };
  state.lastChanges = raw.lastChanges && typeof raw.lastChanges === "object" ? raw.lastChanges : null;
  state.threadCodes = raw.threadCodes && typeof raw.threadCodes === "object" ? raw.threadCodes : {};
  for (const [key, value] of Object.entries(raw.threads ?? {})) {
    if (!value || value.threadId !== key) continue;
    state.threads[key] = { ...createThreadRecord(), ...value, stopPending: false };
  }
  return state;
}
