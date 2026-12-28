import { focus } from "./interaction.mjs";
import { enqueueStatus } from "./review-delivery.mjs";
import { createThreadRecord } from "./state.mjs";
import { MODES } from "./settings-commands.mjs";
import {
  isTerminal,
  phaseOf,
  previewLine,
  statusLabel,
  threadCode,
} from "./policy.mjs";

function byIndex(list, index) {
  if (!list.threadIds.length) throw new Error("请先发送 /threads 查看会话列表。");
  const id = list.threadIds[index - 1];
  if (!id) throw new Error(`序号超出范围：1 至 ${list.threadIds.length}`);
  return { threadId: id, projectId: list.projectId };
}

function matches(id, query) {
  const code = threadCode(id);
  if (/^\d{6}$/.test(query)) return code === query;
  if (query.length < 3) return id.toLowerCase() === query;
  return matchesPrefix(code, id, query);
}

function matchesPrefix(code, id, query) {
  if (code.startsWith(query)) return true;
  return matchesId(id.toLowerCase(), query);
}

function matchesId(id, query) {
  return id === query || (query.length >= 4 && id.includes(query));
}

function localIds(state) {
  return new Set([
    ...Object.keys(state.threads), ...state.lastThreadList.threadIds,
    ...Object.values(state.threadCodes),
  ]);
}

async function remoteIds(bridge) {
  const { state, t3 } = bridge;
  if (!state.activeProjectId) return [];
  const result = await t3.listThreads(state.activeProjectId, 100);
  const ids = (result.threads ?? []).map(thread => thread.threadId);
  for (const id of ids) state.threadCodes[threadCode(id)] = id;
  return ids;
}

function uniqueThread(ids, code) {
  if (!ids.length) {
    throw new Error(`未找到会话 ${code}。发送 /threads 查看列表。`);
  }
  if (ids.length > 1) {
    throw new Error(`编号 ${code} 匹配多个会话，请使用列表序号。`);
  }
  return { threadId: ids[0] };
}

async function resolveThread(bridge, arg) {
  const query = arg.trim().replace(/^#/, "").toLowerCase();
  if (isListIndex(query)) {
    return byIndex(bridge.state.lastThreadList, Number(query));
  }
  const local = [...localIds(bridge.state)].filter(id => matches(id, query));
  if (local.length) return uniqueThread(local, query);
  const remote = await remoteIds(bridge);
  return uniqueThread(remote.filter(id => matches(id, query)), query);
}

function isListIndex(query) {
  return query.length !== 6 && /^\d+$/.test(query);
}

function latestPosition(items = []) {
  return Math.max(-1, ...items.map(i => i.position).filter(Number.isInteger));
}

function modelLabel(thread) {
  return [thread.providerInstanceId, thread.model].filter(Boolean).join(" / ");
}

function currentStep(items = []) {
  const recent = [...items].reverse();
  const tools = [
    "command_execution", "dynamic_tool", "file_change", "reasoning",
  ];
  const skip = ["checkpoint", "user_message", "assistant_message"];
  return recent.find(i => tools.includes(i.type) && i.status === "running")
    ?? recent.find(i => !skip.includes(i.type));
}

function progress(items, status) {
  if (isTerminal(status)) return "";
  const step = currentStep(items);
  if (!step) return "";
  const label = [step.title, step.text].filter(Boolean).join(" ");
  return "当前步骤：" + previewLine(label.replace(/\s+/g, " "), 100);
}

async function inspect(bridge, record, fresh, status) {
  if (fresh.thread?.pendingRequestCount > 0 || status === "waiting") {
    return bridge.inspectPending(record, fresh.items);
  }
  return null;
}

function noticeLabel(notice, status) {
  if (!notice) return statusLabel(status);
  return notice.label ?? "等待处理";
}

function statusLines(record, thread, label) {
  const lines = [
    `会话 ${record.code} · ${label}`,
    `项目：${record.projectTitle}（${record.projectPath}）`,
    `模型：${modelLabel(thread)}`,
    `标题：${thread.title}`,
  ];
  const mode = thread.runtimeMode;
  const selected = MODES.find(m => m.id === mode);
  if (mode) lines.push("工具调用权限：" + (selected?.label ?? mode));
  return lines;
}

function appendDetails(lines, notice, fresh, thread) {
  const detail = notice?.text ?? progress(fresh.items, thread.status);
  if (detail) lines.push("", detail);
  appendLink(lines, detail, thread.link);
}

function appendLink(lines, detail, link) {
  if (link && !detail.includes(link)) lines.push(`T3：${link}`);
}

export const threadCommands = {
  currentRecord() {
    if (!this.state.activeProjectId) return null;
    const { activeThreadByProject, activeProjectId } = this.state;
    const threadId = activeThreadByProject[activeProjectId];
    if (!threadId) return null;
    return this.state.threads[threadId] ?? null;
  },

  requireCurrentThread() {
    const record = this.currentRecord();
    if (!record) throw new Error("当前没有会话。发送 /project 选择项目，或直接发送任务。");
    return record;
  },

  async cmdThreads() {
    if (!this.state.activeProjectId) return "请先选择项目：/project <名称或路径>。";
    const project = await this.getProjectById(this.state.activeProjectId);
    const result = await this.t3.listThreads(project.id, 10);
    const threads = result.threads ?? result.items ?? [];
    const threadIds = threads.map(thread => thread.threadId);
    for (const id of threadIds) this.state.threadCodes[threadCode(id)] = id;
    this.state.lastThreadList = { projectId: project.id, threadIds };
    await this.save();
    return this.formatThreads(project, threads);
  },

  formatThreads(project, threads) {
    if (!threads.length) return `项目 ${project.title} 还没有会话。发送任务内容开始第一个会话。`;
    const currentId = this.state.activeThreadByProject[project.id];
    const lines = [`项目 ${project.title} 的会话（最新在前）：`];
    threads.forEach((thread, index) => {
      const code = threadCode(thread.threadId);
      const title = previewLine(thread.title ?? "", 36) || "（无标题）";
      const label = statusLabel(thread.status);
      lines.push(`${index + 1}. ${code} · ${label} · ${title}`);
    });
    if (currentId) lines.push(`当前会话：${threadCode(currentId)}`);
    lines.push("发送 /use <序号或编号> 切换会话。");
    return lines.join("\n");
  },

  async cmdUse(arg) {
    if (!arg) return await this.cmdThreads();
    const { threadId, projectId } = await resolveThread(this, arg);
    return this.activateThread(threadId, projectId);
  },

  async activateThread(threadId, projectId) {
    const fresh = await this.t3.readThread({
      threadId, view: "activity", limit: 1, maxCharsPerItem: 2000,
    });
    const thread = fresh.thread;
    if (!thread) throw new Error("T3 未返回线程信息。");
    const project = await this.getProjectById(thread.projectId ?? projectId);
    const position = latestPosition(fresh.items);
    const source = { ...thread, threadId };
    const record = this.switchRecord(source, project, position);
    const { code } = record;
    this.state.threads[threadId] = record;
    this.state.threadCodes[code] = threadId;
    this.state.activeProjectId = project.id;
    this.state.activeThreadByProject[project.id] = threadId;
    focus(this.state);
    this.selectWebThread(threadId, position);
    await this.save();
    return this.switchSummary(record);
  },

  switchSummary(record) {
    const { code, status, projectTitle, title } = record;
    const lines = [
      `已切换到会话 ${code}（项目 ${projectTitle}）`,
      `状态：${statusLabel(status)} · 模型：${modelLabel(record) || "未知"}`,
      `标题：${title}`,
    ];
    if (record.link) lines.push(`T3：${record.link}`);
    return lines.join("\n");
  },

  switchRecord(thread, project, position) {
    const threadId = thread.threadId;
    const code = threadCode(threadId);
    const pendingCount = thread.pendingRequestCount ?? 0;
    const status = thread.status ?? "unknown";
    const phase = phaseOf(status, pendingCount);
    const previous = this.state.threads[threadId] ?? {};
    const previousRecord = { ...createThreadRecord(), ...previous };
    const info = this.threadInfo(previousRecord, thread);
    return {
      ...previousRecord, ...info,
      threadId, code, status,
      projectId: project.id,
      projectTitle: project.title,
      projectPath: project.workspaceRoot ?? "",
      lastPosition: Math.max(position, previousRecord.lastPosition),
      recipient: this.ownerId,
      stopPending: false,
      notifiedRunId: thread.latestRunId ?? null,
      notifiedPhase: pendingCount > 0 ? "waiting" : phase,
      pendingKey: null,
      approvalKey: null, deliveredApprovalKey: null,
      questionKey: null, deliveredQuestionKey: null,
      lastPendingCount: pendingCount,
      pollErrors: 0,
      pollErrorNotified: false,
      nextPollAt: 0,
    };
  },

  threadInfo(previous, thread) {
    const fields = [
      "title", "link", "providerInstanceId", "model", "latestRunId",
    ];
    return Object.fromEntries(fields.map(key => [
      key, thread[key] ?? previous[key],
    ]));
  },

  async cmdStatus() {
    if (this.state.interaction.kind === "new") {
      return "当前仍在等待新建会话的任务。如需切换，请发送 /use 会话编号。";
    }
    const record = this.requireCurrentThread();
    const fresh = await this.t3.readThread({
      threadId: record.threadId, view: "activity", limit: 3,
      maxCharsPerItem: 2000,
    });
    const thread = { ...record, ...fresh.thread };
    const notice = await inspect(this, record, fresh, thread.status)
      .catch(error => ({
        key: "error", text: "等待状态读取失败：" + error.message,
      }));
    const label = noticeLabel(notice, thread.status);
    const lines = statusLines(record, thread, label);
    appendDetails(lines, notice, fresh, thread);
    const text = lines.join("\n");
    enqueueStatus(this, record, notice, text);
    return null;
  },
};
