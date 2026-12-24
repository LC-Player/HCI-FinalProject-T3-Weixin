import { Bridge, normalizeState } from "./bridge.mjs";

export function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function readsForward({ afterPosition, beforePosition }) {
  return afterPosition !== undefined && beforePosition === undefined;
}

function matchesItem(item, { view, itemId }) {
  if (itemId !== undefined) return item.itemId === itemId;
  if (view === "activity") return true;
  return ["user_message", "assistant_message"].includes(item.type);
}

function visibleItems(items, query) {
  const { afterPosition = -1, beforePosition = Infinity } = query;
  return items.filter(item => matchesItem(item, query))
    .filter(item => item.position > afterPosition)
    .filter(item => item.position < beforePosition);
}

function textPage(item, query) {
  if (typeof item.text !== "string") return item;
  const { textOffset = 0, maxCharsPerItem = 500 } = query;
  const end = textOffset + maxCharsPerItem;
  const nextTextOffset = end < item.text.length ? end : null;
  return {
    ...item, text: item.text.slice(textOffset, end),
    textTruncated: nextTextOffset !== null, nextTextOffset,
  };
}

function activityPage(entries, query) {
  const { limit = 100 } = query;
  const matching = visibleItems(entries, query);
  const forward = readsForward(query);
  const page = forward ? matching.slice(0, limit) : matching.slice(-limit);
  return {
    items: clone(page.map(item => textPage(item, query))),
    ...activityBounds(page),
    hasMore: forward && matching.length > page.length,
  };
}

function activityBounds(items) {
  const firstPosition = items[0]?.position ?? 0;
  return {
    nextPosition: items.at(-1)?.position ?? null,
    earlierPosition: firstPosition > 0 ? firstPosition : null,
  };
}

class FakeT3 {
  constructor() {
    this.projects = [
      { id: "p-reya", title: "Reya", workspaceRoot: "C:\\projects\\Reya", defaultModelSelection: null },
      { id: "p-notes", title: "Notes", workspaceRoot: "D:\\work\\Notes", defaultModelSelection: null },
    ];
    this.threads = new Map();
    this.calls = [];
    this.pending = new Map();
    this.runtimeRequests = new Map();
    this.sequence = 0;
    this.launchSequence = 0;
  }

  async projectList() { return clone(this.projects); }
  async projectRead(projectId) { return clone(this.projects.find(project => project.id === projectId)); }
  async addProject(path, title) {
    const project = { id: `p-${++this.sequence}`, title, workspaceRoot: path, defaultModelSelection: null };
    this.projects.push(project);
    return { projectId: project.id, output: `Added project ${project.id}` };
  }

  async capabilities() {
    return {
      runtimeMode: "full-access",
      providers: [
        { providerInstanceId: "codex", displayName: "Codex", models: [], constraints: ["Provider instance is disabled."] },
        { providerInstanceId: "claudeAgent", displayName: "Claude", models: [{ id: "claude-opus-5-5" }, { id: "claude-haiku-5-5" }], constraints: [] },
        { providerInstanceId: "opencode", displayName: "OpenCode", models: [{ id: "opencode/big-pickle" }, { id: "opencode/deepseek-v4.1-flash-free" }], constraints: [] },
      ],
    };
  }

  async configureThread(threadId, selection) {
    const thread = this.threads.get(threadId);
    if (selection) {
      thread.providerInstanceId = selection.instanceId;
      thread.model = selection.model;
      thread.options = selection.options;
    }
    return { threadId, runtimeMode: thread.runtimeMode,
      modelSelection: { instanceId: thread.providerInstanceId, model: thread.model, options: thread.options } };
  }

  async setRuntimeMode(threadId, mode) {
    this.threads.get(threadId).runtimeMode = mode;
  }

  async launchThread(args) {
    this.calls.push(["launch", args]);
    const threadId = `mcp:launch:${String(++this.launchSequence).padStart(6, "0")}0000`;
    const runId = `run:${threadId}:ordinal:1`;
    const thread = {
      threadId, projectId: args.projectId, title: args.title, link: `https://app.t3.codes/threads/env/${encodeURIComponent(threadId)}`,
      status: "preparing", providerInstanceId: args.modelSelection.instanceId, model: args.modelSelection.model,
      options: args.modelSelection.options, runtimeMode: args.runtimeMode, pendingRequestCount: 0, latestRunId: runId, activeRunId: runId, runCount: 1,
      itemCount: 1, recentRuns: [{ runId, ordinal: 1, status: "running", requestedAt: "2026-12-20T00:00:00.000Z", startedAt: "2026-12-20T00:00:00.000Z", completedAt: null }],
      items: [{ position: 0, type: "user_message", status: "completed", text: args.message, runId }],
    };
    this.threads.set(threadId, thread);
    return { threadId, link: thread.link, projectId: args.projectId, modelSelection: args.modelSelection, runId, status: "preparing" };
  }

  async sendThread(args) {
    this.calls.push(["send", args]);
    for (const thread of this.threads.values()) {
      if (thread.threadId !== args.threadId) continue;
      const nextOrdinal = thread.runCount + 1;
      const runId = `run:${thread.threadId}:ordinal:${nextOrdinal}`;
      thread.runCount = nextOrdinal;
      thread.latestRunId = runId;
      thread.activeRunId = runId;
      thread.status = "starting";
      thread.recentRuns.unshift({ runId, ordinal: nextOrdinal, status: "running", requestedAt: "2026-12-20T00:00:00.000Z", startedAt: "2026-12-20T00:00:00.000Z", completedAt: null });
      thread.items.push({ position: this.nextPosition(thread), type: "user_message", status: "completed", text: args.message, runId });
      return { threadId: thread.threadId, link: thread.link, messageId: `m-${nextOrdinal}`, runId, status: "starting", delivery: "started" };
    }
    throw new Error("thread not found");
  }

  nextPosition(thread) {
    return Math.max(-1, ...thread.items.map(item => item.position)) + 1;
  }

  async readThread(query) {
    const { threadId, view = "activity", runLimit = 10 } = query;
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error("thread not found");
    const pending = this.pending.get(threadId)?.size;
    const pendingRequestCount = pending || (thread.pendingRequestCount ?? 0);
    return {
      thread: clone({ ...thread, pendingRequestCount }),
      recentRuns: clone(thread.recentRuns.slice(0, runLimit)),
      ...activityPage(thread.items, { ...query, view }),
    };
  }

  async listThreads(projectId, limit = 10) {
    const threads = [...this.threads.values()].filter(thread => thread.projectId === projectId).slice(-limit).reverse();
    return { projectId, threads: clone(threads), total: threads.length, nextCursor: null };
  }

  async pendingList(threadId) { return { requestIds: [...(this.pending.get(threadId)?.keys() ?? [])] }; }
  async pendingRead(threadId, requestId) { return { requestId, questions: clone(this.pending.get(threadId).get(requestId)) }; }
  async pendingRespond(threadId, requestId, answers) {
    this.calls.push(["respond", { threadId, requestId, answers }]);
    this.pending.get(threadId).delete(requestId);
    const thread = this.threads.get(threadId);
    for (const item of thread.items) if (item.type === "user_input_request" && item.status === "waiting") item.status = "completed";
    return { sequence: 1 };
  }

  async interruptThread(args) {
    this.calls.push(["interrupt", args]);
    const thread = this.threads.get(args.threadId);
    if (!thread) throw new Error("thread not found");
    return { threadId: args.threadId, runId: thread.latestRunId, status: "interrupt_requested" };
  }

  async pendingRuntimeRequests(threadId) {
    return clone(this.runtimeRequests.get(threadId) ?? []);
  }

  async respondApproval(args) {
    this.calls.push(["approval", args]);
    const requests = this.runtimeRequests.get(args.threadId) ?? [];
    this.runtimeRequests.set(args.threadId, requests.filter(request => request.id !== args.requestId));
    const thread = this.threads.get(args.threadId);
    if (thread) {
      thread.pendingRequestCount = Math.max(0, (thread.pendingRequestCount ?? 0) - 1);
      for (const item of thread.items) if (item.type === "approval_request" && item.status === "waiting") item.status = "completed";
    }
    return { sequence: 1 };
  }
}

export class FakeWorkspace {
  constructor() {
    this.changesResult = { files: [], stats: {} };
    this.diffs = {};
  }
  async snapshot() { return clone(this.changesResult.files); }
  async changes() { return clone(this.changesResult); }
  async diff(root, file) { return this.diffs[file] ?? ""; }
}

export function createBridge(overrides = {}) {
  const t3 = overrides.t3 ?? new FakeT3();
  const workspace = overrides.workspace ?? new FakeWorkspace();
  const sent = [];
  const errors = [];
  const state = overrides.state ?? normalizeState(null);
  let now = 1_000;
  const bridge = new Bridge({
    t3, workspace, state,
    save: overrides.save ?? (async () => {}),
    send: overrides.send ?? (async text => { sent.push(text); }),
    independentDelivery: overrides.independentDelivery,
    ownerId: "owner",
    log: { error: message => errors.push(message) },
    now: () => now,
  });
  return { bridge, t3, workspace, state, sent, errors, setNow: value => { now = value; } };
}

let inboundCounter = 100;
export function wechat(text, extra = {}) {
  return {
    from_user_id: "owner", message_type: 1, message_state: 2, message_id: String(++inboundCounter),
    context_token: "ctx-token", item_list: [{ type: 1, text_item: { text } }],
    ...extra,
  };
}

export function setThreadActive(t3, threadId, patch) {
  const thread = t3.threads.get(threadId);
  Object.assign(thread, patch);
  if (patch.status && ["completed", "failed", "interrupted", "cancelled"].includes(patch.status)) {
    const run = thread.recentRuns.find(item => item.runId === thread.latestRunId);
    if (run) { run.status = patch.status; run.completedAt = "2026-12-20T00:01:05.000Z"; }
    thread.activeRunId = null;
  }
}
