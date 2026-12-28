import { focus } from "./interaction.mjs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { createThreadRecord } from "./state.mjs";
import { acceptTask } from "./task-feedback.mjs";
import {
  questionKey, readQuestions, requireReplyThread,
} from "./pending-requests.mjs";
import {
  allowedModes, modeFor, modelKey, withEffort,
} from "./settings-commands.mjs";
import {
  MAX_MESSAGE_LENGTH,
  buildQuestionAnswers,
  describeText,
  parseLeadingPath,
  phaseOf,
  threadCode,
  titleFromText,
} from "./policy.mjs";

function validateQuestions(questions) {
  if (!questions.length) throw new Error("待回答的问题没有内容。");
  const ids = questions.map(q => q.id);
  if (new Set(ids).size !== ids.length) {
    throw new Error("同一请求内的问题编号重复，请在 T3 处理。");
  }
}

function answerOperations(threadId, requests, text) {
  const questions = requests.flatMap(request => request.questions);
  const numbered = questions.map((question, id) => ({ ...question, id }));
  const answers = buildQuestionAnswers(numbered, text);
  let offset = 0;
  return requests.map(({ requestId, questions }) => {
    const pairs = questions.map(q => [q.id, answers[offset++]]);
    return {
      kind: "answer",
      args: { threadId, requestId, answers: Object.fromEntries(pairs) },
    };
  });
}

function checkLength(text, label) {
  if (describeText(text).chars > MAX_MESSAGE_LENGTH) {
    throw new Error(`${label}内容须为 1 至 ${MAX_MESSAGE_LENGTH} 字。`);
  }
}

async function launchMode(bridge, project, selection) {
  const key = JSON.stringify([project.id, selection.instanceId]);
  const mode = modeFor(bridge.state, key);
  if (mode.id === "approval-required") return mode.id;
  const caps = await bridge.t3.capabilities();
  const allowed = allowedModes(caps, selection.instanceId);
  if (!allowed.some(item => item.id === mode.id)) {
    throw new Error("已保存的权限超过微信授权，请说“设置工具调用权限”改为需要审批后重试。");
  }
  return mode.id;
}

function verifyReplyContext(bridge) {
  const current = bridge.state.interaction;
  if (current.kind === "new") return;
  requireReplyThread(bridge);
  if (current.kind === "question") verifyQuestionThread(bridge, current);
}

function verifyQuestionThread(bridge, current) {
  const record = bridge.currentRecord();
  if (!record || record.threadId !== current.threadId) {
    throw new Error("原问题已失效，请发送 /status 核对后再继续。");
  }
}

function canAnswer(state, record, key) {
  if (key !== record.questionKey || key !== record.deliveredQuestionKey) {
    return false;
  }
  return focusedQuestion(state, record, key);
}

function focusedQuestion(state, record, key) {
  const current = state.interaction;
  return current.kind === "question" &&
    current.threadId === record.threadId && current.key === key;
}

function selectLaunch(bridge, record, context) {
  const { state } = bridge;
  const { projectId, threadId } = record;
  if (context.version !== state.interaction.version) return;
  if (state.activeProjectId !== projectId) return;
  bridge.selectWebThread(threadId, -1);
  state.activeThreadByProject[projectId] = threadId;
  focus(state);
}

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
    checkLength(task, "任务");
    if (!task.trim()) throw new Error("任务内容不能为空。");
    if (!this.state.selection.modelSelection) {
      const model = await this.resolveDefaultModel(project);
      this.state.selection.modelSelection = model;
      await this.save();
    }
    const selection = this.state.selection.modelSelection;
    const runtimeMode = await launchMode(this, project, selection);
    const effort = this.state.efforts[modelKey(selection)];
    const baselineChanges = await this.captureBaseline(project.workspaceRoot);
    const args = {
      projectId: project.id,
      title: titleFromText(task),
      message: task,
      modelSelection: withEffort(selection, effort),
      runtimeMode,
      clientRequestId: `wx-${meta.id}`,
    };
    return await this.runPlan("launch", [{ kind: "launch", args }], {
      project, baselineChanges, version: this.state.interaction.version,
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
      providerInstanceId: result.modelSelection?.instanceId
        ?? selection.instanceId,
      model: result.modelSelection?.model ?? selection.model,
      baselineChanges,
      progressNotified: false,
      runStartedAt: now,
      recipient: this.ownerId,
      createdAt: now,
      updatedAt: now,
    };
    this.state.threads[record.threadId] = record;
    this.state.threadCodes[code] = record.threadId;
    selectLaunch(this, record, plan.context);
    return acceptTask(record, result);
  },

  async handlePlainMessage(text, meta) {
    verifyReplyContext(this);
    checkLength(text, "消息");
    const id = this.state.activeProjectId;
    if (!id) return this.firstMessage(text, meta);
    const project = await this.getProjectById(id);
    return this.routeProjectMessage(project, text, meta);
  },

  async routeProjectMessage(project, text, meta) {
    const record = this.currentRecord();
    if (this.state.interaction.kind === "new" || !record) {
      return this.launchThread(project, text, meta);
    }
    return this.sendToThread(record, text, meta);
  },

  async firstMessage(text, meta) {
    const leading = parseLeadingPath(text);
    if (leading) return this.startFromPath(leading, meta);
    const projects = await this.t3.projectList();
    if (projects.length !== 1) return this.noProjectPrompt();
    await this.setActiveProject(projects[0]);
    return this.launchThread(projects[0], text, meta);
  },

  async startFromPath(leading, meta) {
    const resolved = resolve(leading.path);
    const info = await stat(resolved).catch(() => null);
    if (!info?.isDirectory()) throw new Error(`目录不存在：${resolved}`);
    const project = await this.ensureRegisteredProject(resolved);
    await this.setActiveProject(project);
    if (leading.rest) return this.launchThread(project, leading.rest, meta);
    await this.save();
    return `当前项目：${project.title}（${project.workspaceRoot}）\n发送任务内容开始新会话。`;
  },

  async sendToThread(record, text, meta) {
    const fresh = await this.t3.readThread({
      threadId: record.threadId, view: "activity",
      limit: 10, maxCharsPerItem: 2000,
    });
    const thread = fresh.thread;
    if (!thread) throw new Error("T3 未返回线程状态。");
    if (phaseOf(thread.status, thread.pendingRequestCount) === "waiting") {
      return this.replyToWaiting(record, fresh.items, text);
    }
    return this.continueThread(record, thread, text, meta);
  },

  async replyToWaiting(record, items, text) {
    const pending = await this.t3.pendingList(record.threadId);
    const ids = pending.requestIds ?? [];
    if (ids.length) return this.answerPendingRequests(record, ids, text);
    const approvals = await this.pendingApprovals(record, items);
    const names = approvals.map(item => item.description).join("；");
    const detail = names ? `（${names}）` : "";
    throw new Error(`会话 ${record.code} 正在等待审批${detail}。` +
      "请先发送 /approve 或 /reject 处理。");
  },

  async continueThread(record, thread, text, meta) {
    if (record.questionKey || this.state.interaction.kind === "question") {
      throw new Error("原问题已失效，请发送 /status 核对后再继续。");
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
    const requests = await readQuestions(this.t3, record.threadId, requestIds);
    requests.forEach(request => validateQuestions(request.questions));
    const key = questionKey(requests);
    if (!canAnswer(this.state, record, key)) {
      throw new Error("问题已变化或尚未送达，请发送 /status 核对后再回答。");
    }
    const operations = answerOperations(record.threadId, requests, text);
    focus(this.state);
    record.questionKey = null;
    record.deliveredQuestionKey = null;
    return await this.runPlan("reply", operations, { reply: null });
  },
};
