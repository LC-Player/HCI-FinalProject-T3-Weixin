export function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function approvalRequest(id, prompt = id, title = "command") {
  const kind = title === "edit" ? "file-change" : "command";
  const approval = {
    type: "approval_request", status: "waiting",
    requestId: id, requestKind: kind, title, prompt,
  };
  return { id, kind, status: "pending", approval };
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

function completeWaiting(thread, type) {
  for (const item of thread.items.filter(entry => entry.type === type)) {
    if (item.status === "waiting") item.status = "completed";
  }
}

function runInfo(runId, ordinal) {
  const start = "2026-12-20T00:00:00.000Z";
  return {
    runId, ordinal, status: "running",
    requestedAt: start, startedAt: start, completedAt: null,
  };
}

export class FakeT3 {
  constructor() {
    this.projects = [
      { id: "p-reya", title: "Reya", workspaceRoot: "C:\\projects\\Reya",
        defaultModelSelection: null },
      { id: "p-notes", title: "Notes", workspaceRoot: "D:\\work\\Notes",
        defaultModelSelection: null },
    ];
    this.threads = new Map();
    this.calls = [];
    this.pending = new Map();
    this.runtimeRequests = new Map();
    this.sequence = 0;
    this.launchSequence = 0;
  }

  async projectList() { return clone(this.projects); }
  async projectRead(projectId) {
    return clone(this.projects.find(project => project.id === projectId));
  }
  async addProject(path, title) {
    const project = {
      id: `p-${++this.sequence}`, title, workspaceRoot: path,
      defaultModelSelection: null,
    };
    this.projects.push(project);
    return { projectId: project.id, output: `Added project ${project.id}` };
  }

  async capabilities() {
    return {
      runtimeMode: "full-access",
      providers: [
        {
          providerInstanceId: "codex", displayName: "Codex",
          models: [],
          constraints: ["Provider instance is disabled."],
        },
        {
          providerInstanceId: "claudeAgent", displayName: "Claude",
          models: [{ id: "claude-opus-5-5" },
            { id: "claude-haiku-5-5" }],
          constraints: [],
        },
        {
          providerInstanceId: "opencode", displayName: "OpenCode",
          models: [{ id: "opencode/big-pickle" },
            { id: "opencode/deepseek-v4.1-flash-free" }],
          constraints: [],
        },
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
      modelSelection: { instanceId: thread.providerInstanceId,
        model: thread.model, options: thread.options } };
  }

  async setRuntimeMode(threadId, mode) {
    this.threads.get(threadId).runtimeMode = mode;
  }

  async launchThread(args) {
    this.calls.push(["launch", args]);
    const sequence = String(++this.launchSequence).padStart(6, "0");
    const threadId = `mcp:launch:${sequence}0000`;
    const runId = `run:${threadId}:ordinal:1`;
    const thread = {
      threadId, projectId: args.projectId, title: args.title,
      link: `https://app.t3.codes/threads/env/${encodeURIComponent(threadId)}`,
      status: "preparing", providerInstanceId: args.modelSelection.instanceId,
      model: args.modelSelection.model,
      options: args.modelSelection.options, runtimeMode: args.runtimeMode,
      pendingRequestCount: 0, latestRunId: runId, activeRunId: runId,
      runCount: 1,
      itemCount: 1, recentRuns: [runInfo(runId, 1)],
      items: [{ position: 0, type: "user_message", status: "completed",
        text: args.message, runId }],
    };
    this.threads.set(threadId, thread);
    return { threadId, link: thread.link, projectId: args.projectId,
      modelSelection: args.modelSelection,
      runId, status: "preparing" };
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
      thread.recentRuns.unshift(runInfo(runId, nextOrdinal));
      thread.items.push({ position: this.nextPosition(thread),
        type: "user_message", status: "completed",
        text: args.message, runId });
      return { threadId: thread.threadId, link: thread.link,
        messageId: `m-${nextOrdinal}`,
        runId, status: "starting", delivery: "started" };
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
    const threads = [...this.threads.values()]
      .filter(thread => thread.projectId === projectId)
      .slice(-limit).reverse();
    return { projectId, threads: clone(threads), total: threads.length,
      nextCursor: null };
  }

  async pendingList(threadId) {
    const keys = this.pending.get(threadId)?.keys() ?? [];
    return { requestIds: [...keys] };
  }
  async pendingRead(threadId, requestId) {
    const questions = this.pending.get(threadId).get(requestId);
    return { requestId, questions: clone(questions) };
  }
  async pendingRespond(threadId, requestId, answers) {
    this.calls.push(["respond", { threadId, requestId, answers }]);
    this.pending.get(threadId).delete(requestId);
    const thread = this.threads.get(threadId);
    completeWaiting(thread, "user_input_request");
    return { sequence: 1 };
  }

  async interruptThread(args) {
    this.calls.push(["interrupt", args]);
    const thread = this.threads.get(args.threadId);
    if (!thread) throw new Error("thread not found");
    return { threadId: args.threadId, runId: thread.latestRunId,
      status: "interrupt_requested" };
  }

  async pendingRuntimeRequests(threadId) {
    return clone(this.runtimeRequests.get(threadId) ?? []);
  }

  async respondApproval(args) {
    this.calls.push(["approval", args]);
    const requests = this.runtimeRequests.get(args.threadId) ?? [];
    const remaining = requests.filter(r => r.id !== args.requestId);
    this.runtimeRequests.set(args.threadId, remaining);
    const thread = this.threads.get(args.threadId);
    if (thread) {
      thread.pendingRequestCount = Math.max(0,
        (thread.pendingRequestCount ?? 0) - 1);
      completeWaiting(thread, "approval_request");
    }
    return { sequence: 1 };
  }
}

export function setThreadActive(t3, threadId, patch) {
  const thread = t3.threads.get(threadId);
  Object.assign(thread, patch);
  const terminal = ["completed", "failed", "interrupted", "cancelled"];
  if (terminal.includes(patch.status)) {
    const run = thread.recentRuns
      .find(item => item.runId === thread.latestRunId);
    if (run) {
      run.status = patch.status;
      run.completedAt = "2026-12-20T00:01:05.000Z";
    }
    thread.activeRunId = null;
  }
}
