import { createThreadRecord } from "./state.mjs";
import { MODES } from "./settings-commands.mjs";
import {
  isTerminal,
  phaseOf,
  previewLine,
  statusLabel,
  threadCode,
} from "./policy.mjs";

export const threadCommands = {
  currentRecord() {
    if (!this.state.activeProjectId) return null;
    const threadId = this.state.activeThreadByProject[this.state.activeProjectId];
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
    for (const thread of threads) this.state.threadCodes[threadCode(thread.threadId)] = thread.threadId;
    this.state.lastThreadList = { projectId: project.id, threadIds: threads.map(thread => thread.threadId) };
    await this.save();
    if (!threads.length) return `项目 ${project.title} 还没有会话。发送任务内容开始第一个会话。`;
    const currentId = this.state.activeThreadByProject[project.id];
    const lines = [`项目 ${project.title} 的会话（最新在前）：`];
    threads.forEach((thread, index) => {
      const code = threadCode(thread.threadId);
      const title = previewLine(thread.title ?? "", 36) || "（无标题）";
      lines.push(`${index + 1}. ${code} · ${statusLabel(thread.status)} · ${title}`);
    });
    if (currentId) lines.push(`当前会话：${this.state.threads[currentId]?.code ?? threadCode(currentId)}`);
    lines.push("发送 /use <序号或编号> 切换会话。");
    return lines.join("\n");
  },

  async cmdUse(arg) {
    if (!arg) return await this.cmdThreads();
    const rawArg = arg.trim().replace(/^#/, "");
    let threadId = null;
    let projectId = null;
    if (/^\d+$/.test(rawArg)) {
      const list = this.state.lastThreadList;
      const index = Number(rawArg) - 1;
      if (!list?.threadIds?.length) throw new Error("请先发送 /threads 查看会话列表。");
      if (index < 0 || index >= list.threadIds.length) throw new Error(`序号超出范围：1 至 ${list.threadIds.length}`);
      threadId = list.threadIds[index];
      projectId = list.projectId;
    } else {
      const query = rawArg.toLowerCase();
      const candidates = new Set();
      for (const [code, id] of Object.entries(this.state.threadCodes)) {
        if (code === query || (query.length >= 3 && code.startsWith(query))) candidates.add(id);
      }
      for (const id of Object.keys(this.state.threads)) {
        if (id.toLowerCase() === query || (query.length >= 4 && id.toLowerCase().includes(query))) candidates.add(id);
      }
      if (!candidates.size && this.state.activeProjectId) {
        const result = await this.t3.listThreads(this.state.activeProjectId, 100);
        for (const thread of result.threads ?? []) {
          const code = threadCode(thread.threadId);
          this.state.threadCodes[code] = thread.threadId;
          if (code === query || (query.length >= 3 && code.startsWith(query)) || thread.threadId.toLowerCase().includes(query)) candidates.add(thread.threadId);
        }
      }
      if (!candidates.size) throw new Error(`未找到会话 ${rawArg}。发送 /threads 查看列表。`);
      if (candidates.size > 1) throw new Error(`编号 ${rawArg} 匹配多个会话：${[...candidates].map(threadCode).join("、")}`);
      threadId = [...candidates][0];
    }
    const fresh = await this.t3.readThread({ threadId, view: "activity", limit: 1, maxCharsPerItem: 2000 });
    const thread = fresh.thread;
    if (!thread) throw new Error("T3 未返回线程信息。");
    projectId = thread.projectId ?? projectId;
    const project = await this.getProjectById(projectId);
    const code = threadCode(threadId);
    const latestPosition = Math.max(-1, ...(fresh.items ?? []).map(item => Number.isInteger(item.position) ? item.position : -1));
    const pendingCount = thread.pendingRequestCount ?? 0;
    const status = thread.status ?? "unknown";
    const phase = phaseOf(status, pendingCount);
    const previous = this.state.threads[threadId] ?? {};
    const record = {
      ...createThreadRecord(),
      ...previous,
      threadId,
      code,
      projectId: project.id,
      projectTitle: project.title,
      projectPath: project.workspaceRoot ?? "",
      title: thread.title ?? previous.title ?? "",
      link: thread.link ?? previous.link ?? "",
      providerInstanceId: thread.providerInstanceId ?? previous.providerInstanceId ?? "",
      model: thread.model ?? previous.model ?? "",
      status,
      latestRunId: thread.latestRunId ?? previous.latestRunId ?? "",
      lastPosition: Math.max(latestPosition, Number.isInteger(previous.lastPosition) ? previous.lastPosition : -1),
      recipient: this.ownerId,
      stopPending: false,
      notifiedRunId: thread.latestRunId ?? null,
      notifiedPhase: pendingCount > 0 ? "waiting" : phase,
      pendingKey: null,
      lastPendingCount: pendingCount,
      pollErrors: 0,
      pollErrorNotified: false,
      nextPollAt: 0,
    };
    this.state.threads[threadId] = record;
    this.state.threadCodes[code] = threadId;
    this.state.activeProjectId = project.id;
    this.state.activeThreadByProject[project.id] = threadId;
    this.state.pendingNew = false;
    this.selectWebThread(threadId, latestPosition);
    await this.save();
    const lines = [
      `已切换到会话 ${code}（项目 ${project.title}）`,
      `状态：${statusLabel(status)} · 模型：${[record.providerInstanceId, record.model].filter(Boolean).join(" / ") || "未知"}`,
      `标题：${thread.title ?? ""}`,
    ];
    if (record.link) lines.push(`T3：${record.link}`);
    return lines.join("\n");
  },

  async cmdStatus() {
    const record = this.requireCurrentThread();
    const fresh = await this.t3.readThread({ threadId: record.threadId, view: "activity", limit: 3, maxCharsPerItem: 2000 });
    const thread = fresh.thread;
    const status = thread?.status ?? record.status;
    const pendingCount = thread?.pendingRequestCount ?? 0;
    let pendingNotice = null;
    let pendingError = null;
    if (pendingCount > 0 || status === "waiting") {
      try {
        pendingNotice = await this.inspectPending(record, fresh.items ?? []);
      } catch (error) {
        pendingError = error;
      }
    }
    let statusText = statusLabel(status);
    if (pendingNotice) {
      if (pendingNotice.text.includes("等待审批")) statusText = "等待审批";
      else if (pendingNotice.text.includes("等待你的回答")) statusText = "等待回答";
      else statusText = "等待处理";
    }
    const lines = [
      `会话 ${record.code} · ${statusText}`,
      `项目：${record.projectTitle}（${record.projectPath}）`,
      `模型：${[thread?.providerInstanceId ?? record.providerInstanceId, thread?.model ?? record.model].filter(Boolean).join(" / ")}`,
      `标题：${thread?.title ?? record.title}`,
    ];
    const runtimeMode = thread?.runtimeMode ?? record.runtimeMode;
    if (runtimeMode) lines.push("工具调用权限：" + (MODES.find(m => m.id === runtimeMode)?.label ?? runtimeMode));
    let linkShown = false;
    if (pendingNotice) {
      lines.push("", pendingNotice.text);
      linkShown = Boolean(record.link) && pendingNotice.text.includes(record.link);
    } else if (pendingError) {
      lines.push("", `等待状态读取失败：${pendingError.message}`);
    } else if (!isTerminal(status)) {
      const items = fresh.items ?? [];
      const step = [...items].reverse().find(item => ["command_execution", "dynamic_tool", "file_change", "reasoning"].includes(item.type) && item.status === "running")
        ?? [...items].reverse().find(item => !["checkpoint", "user_message", "assistant_message"].includes(item.type));
      if (step) lines.push(`最近步骤：${previewLine([step.title, step.text].filter(Boolean).join(" ").replace(/\s+/g, " "), 100)}`);
    }
    const link = thread?.link ?? record.link;
    if (link && !linkShown) lines.push(`T3：${link}`);
    return lines.join("\n");
  },
};
