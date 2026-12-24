import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { createThreadRecord } from "./state.mjs";
import { acceptTask } from "./task-feedback.mjs";
import {
  allowedModes, modeFor, modelKey, withEffort,
} from "./settings-commands.mjs";
import {
  MAX_MESSAGE_LENGTH,
  buildQuestionAnswers,
  describeText,
  parseLeadingPath,
  threadCode,
  titleFromText,
} from "./policy.mjs";

export const taskCommands = {
  async captureBaseline(root) {
    if (!root) return null;
    try {
      return await this.workspace.snapshot(root);
    } catch {
      return null;
    }
  },

  async workspaceRootFor(record) {
    if (record.projectPath) return record.projectPath;
    const project = await this.getProjectById(record.projectId);
    return project.workspaceRoot;
  },

  async launchThread(project, task, meta) {
    const { chars } = describeText(task);
    if (!task.trim()) throw new Error("任务内容不能为空。");
    if (chars > MAX_MESSAGE_LENGTH) throw new Error(`任务内容须为 1 至 ${MAX_MESSAGE_LENGTH} 字。`);
    if (!this.state.selection.modelSelection) {
      this.state.selection.modelSelection = await this.resolveDefaultModel(project);
      await this.save();
    }
    const selection = this.state.selection.modelSelection;
    const mode = modeFor(this.state, JSON.stringify([project.id, selection.instanceId]));
    if (mode.id !== "approval-required") {
      const allowed = allowedModes(await this.t3.capabilities(), selection.instanceId);
      if (!allowed.some(item => item.id === mode.id)) throw new Error("已保存的权限超过微信授权，请说“设置工具调用权限”改为需要审批后重试。");
    }
    const baselineChanges = await this.captureBaseline(project.workspaceRoot);
    const args = {
      projectId: project.id,
      title: titleFromText(task),
      message: task,
      modelSelection: withEffort(selection, this.state.efforts[modelKey(selection)]),
      runtimeMode: mode.id,
      clientRequestId: `wx-${meta.id}`,
    };
    return await this.runPlan("launch", [{ kind: "launch", args }], {
      project, baselineChanges,
    });
  },

  completeLaunch(plan) {
    const { result, context: { project, baselineChanges } } = plan;
    const args = plan.operations[0].args;
    const selection = args.modelSelection;
    const code = threadCode(result.threadId);
    const now = this.now();
    const record = {
      ...createThreadRecord(),
      threadId: result.threadId,
      code,
      projectId: project.id,
      projectTitle: project.title,
      projectPath: project.workspaceRoot ?? "",
      title: args.title,
      link: result.link ?? "",
      runtimeMode: args.runtimeMode,
      providerInstanceId: result.modelSelection?.instanceId ?? selection.instanceId,
      model: result.modelSelection?.model ?? selection.model,
      baselineChanges,
      progressNotified: false,
      runStartedAt: now,
      recipient: this.ownerId,
      createdAt: now,
      updatedAt: now,
    };
    this.state.threads[record.threadId] = record;
    this.selectWebThread(record.threadId, -1);
    this.state.threadCodes[code] = record.threadId;
    this.state.activeProjectId = project.id;
    this.state.activeThreadByProject[project.id] = record.threadId;
    this.state.pendingNew = false;
    return acceptTask(record, result);
  },

  async handlePlainMessage(text, meta) {
    const { chars } = describeText(text);
    if (chars > MAX_MESSAGE_LENGTH) throw new Error(`消息内容须为 1 至 ${MAX_MESSAGE_LENGTH} 字。`);
    let project = null;
    if (this.state.activeProjectId) project = await this.getProjectById(this.state.activeProjectId);
    if (!project) {
      const leading = parseLeadingPath(text);
      if (leading) {
        const resolved = resolve(leading.path);
        const info = await stat(resolved).catch(() => null);
        if (!info?.isDirectory()) throw new Error(`目录不存在：${resolved}`);
        project = await this.ensureRegisteredProject(resolved);
        await this.setActiveProject(project);
        if (!leading.rest) {
          await this.save();
          return `当前项目：${project.title}（${project.workspaceRoot}）\n发送任务内容开始新会话。`;
        }
        return await this.launchThread(project, leading.rest, meta);
      }
      const projects = await this.t3.projectList();
      if (projects.length === 1) {
        project = projects[0];
        await this.setActiveProject(project);
        return await this.launchThread(project, text, meta);
      }
      return await this.noProjectPrompt();
    }
    if (this.state.pendingNew) return await this.launchThread(project, text, meta);
    const record = this.currentRecord();
    if (!record) return await this.launchThread(project, text, meta);
    return await this.sendToThread(record, text, meta);
  },

  async sendToThread(record, text, meta) {
    const fresh = await this.t3.readThread({ threadId: record.threadId, view: "activity", limit: 10, maxCharsPerItem: 2000 });
    const thread = fresh.thread;
    if (!thread) throw new Error("T3 未返回线程状态。");
    const pendingCount = thread.pendingRequestCount ?? 0;
    if (pendingCount > 0 || thread.status === "waiting") {
      const pending = await this.t3.pendingList(record.threadId);
      if ((pending.requestIds ?? []).length) {
        return await this.answerPendingRequests(record, pending.requestIds, text);
      }
      const approvals = await this.pendingApprovals(record, fresh.items ?? []);
      const detail = approvals.length ? `（${approvals.map(item => item.description).join("；")}）` : "";
      throw new Error(`会话 ${record.code} 正在等待审批${detail}。请先发送 /approve 或 /reject 处理。`);
    }
    const root = await this.workspaceRootFor(record).catch(() => "");
    const baselineChanges = await this.captureBaseline(root);
    const args = {
      threadId: record.threadId, message: text, mode: "auto",
      clientRequestId: `wx-${meta.id}`,
    };
    return await this.runPlan("send", [{ kind: "send", args }], {
      baselineChanges, link: thread.link,
      previousRunId: thread.latestRunId ?? record.latestRunId,
    });
  },

  completeSend(plan) {
    const { result, context } = plan;
    const { threadId } = plan.operations[0].args;
    const record = this.state.threads[threadId];
    record.baselineChanges = context.baselineChanges;
    record.link = result.link ?? context.link ?? record.link;
    record.updatedAt = this.now();
    record.progressNotified = false;
    record.runStartedAt = record.updatedAt;
    const previousRunId = context.previousRunId ?? record.latestRunId;
    return acceptTask(record, result, previousRunId);
  },

  async answerPendingRequests(record, requestIds, text) {
    const requests = [];
    for (const requestId of requestIds) {
      const data = await this.t3.pendingRead(record.threadId, requestId);
      requests.push({ requestId, questions: data.questions ?? [] });
    }
    const allQuestions = requests.flatMap(request => request.questions);
    if (!allQuestions.length) throw new Error("待回答的问题没有内容。");
    const answers = buildQuestionAnswers(allQuestions, text);
    const operations = requests.map(request => {
      const subset = {};
      for (const question of request.questions) subset[question.id] = answers[question.id];
      return {
        kind: "answer",
        args: {
          threadId: record.threadId,
          requestId: request.requestId,
          answers: subset,
        },
      };
    });
    return await this.runPlan("reply", operations, { reply: null });
  },
};
