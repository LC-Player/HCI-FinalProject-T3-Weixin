import { stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import {
  MAX_MESSAGE_LENGTH,
  approvalKindMatches,
  basenameOfPath,
  buildQuestionAnswers,
  changedSinceBaseline,
  collectCommandAndToolItems,
  describeApproval,
  describeRequestKind,
  describeText,
  findProjectByRoot,
  findProjectsByAlias,
  formatChangeLine,
  formatDuration,
  formatQuestions,
  inboundMessageId,
  isAbsolutePath,
  isTerminal,
  parseApprovalArg,
  parseCommand,
  parseLeadingPath,
  phaseOf,
  previewLine,
  splitFirstToken,
  splitMessage,
  statusLabel,
  stripQuotes,
  textOfWeixin,
  threadCode,
  titleFromText,
  truncateMiddle,
} from "./policy.mjs";

import { spokenControl } from "./voice.mjs";

const MENU = "可以直接说或发文字\n① 选择项目，或说“新建项目”登记目录\n② 设置模型（先选服务商）\n③ 新建会话，然后说出任务\n④ 收到审批后说“批准第一项”或“拒绝第一项”，核对后再确认。\n⑤ 设置工具调用权限\n⑥ 终止当前会话（保留历史）\n⑦ 设置思考量，或说“设置思考量为高”";

const EFFORT_LABELS = new Map(Object.entries({
  auto: "自动", low: "低", medium: "中", high: "高", xhigh: "超高",
  max: "最大", ultra: "极高", persistent: "持续", ultrathink: "深度思考",
}));

function modelKey(selection) {
  return JSON.stringify([selection.instanceId, selection.model]);
}

function withEffort(selection, setting) {
  if (!setting) return selection;
  return { ...selection, options: { ...selection.options, [setting.id]: setting.value } };
}

const MODES = [
  { id: "approval-required", label: "需要审批" },
  { id: "auto-accept-edits", label: "自动接受编辑" },
  { id: "auto", label: "自动模式" },
  { id: "full-access", label: "完全访问" },
];

// The provider may support more modes than the MCP caller can message.
function allowedModes(capabilities, instanceId) {
  const provider = enabledProviders(capabilities).find(p => p.providerInstanceId === instanceId);
  if (!provider) return [];
  const limit = capabilities.runtimeMode ?? "approval-required";
  return MODES.filter(({ id }) =>
    (limit === "full-access" || id === "approval-required" || id === limit) &&
    (!provider.runtimeModes?.length || provider.runtimeModes.includes(id)));
}

function modeFor(state, key) {
  return MODES.find(mode => mode.id === state.permissions[key]) ?? MODES[0];
}

export const HELP_TEXT = [
  MENU,
  "直接发送消息：续聊当前会话；当前项目没有会话时创建新会话。",
  "/create：手动输入已有目录的绝对路径，登记并切换项目。",
  "/project [名称或路径]：查看或选择项目；提供本机目录路径时会自动登记到 T3。",
  "/new [任务]：在当前项目开始新会话；不带任务时等待下一条消息作为任务。",
  "/threads：列出当前项目的会话。",
  "/use <序号或编号>：切换当前会话。",
  "/provider [名称] [模型]：查看或选择 Provider 与模型。",
  "/status：查看当前会话状态与 T3 入口。",
  "/approve [序号|all]：批准当前会话的等待审批项。",
  "/reject [序号] [原因]：拒绝当前会话的等待审批项。",
  "/effort [档位]：查看或设置模型思考量，例如 /effort high。",
  "/permissions：设置当前会话和新会话的权限。",
  "/stop：停止当前会话的运行中任务。",
  "/changes：查看项目工作区的文件改动。",
  "/diff <序号或路径> [页码]：查看文件改动内容。",
  "/help：查看命令说明。",
].join("\n");

const PROGRESS_NOTICE_DELAY_MS = 30_000;

function sleep(ms) {
  return new Promise(resolveSleep => setTimeout(resolveSleep, ms));
}

function enabledProviders(capabilities) {
  return (capabilities?.providers ?? []).filter(provider =>
    (provider.models?.length ?? 0) > 0 &&
    !(provider.constraints ?? []).some(constraint => /disabled/i.test(String(constraint))));
}

export function createEmptyState() {
  return {
    cursor: "",
    seen: [],
    contextToken: "",
    activeProjectId: null,
    activeThreadByProject: {},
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
}

function createThreadRecord() {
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
  state.seen = Array.isArray(raw.seen) ? raw.seen.map(String) : [];
  state.contextToken = typeof raw.contextToken === "string" ? raw.contextToken : "";
  state.activeProjectId = raw.activeProjectId ?? null;
  state.activeThreadByProject = raw.activeThreadByProject && typeof raw.activeThreadByProject === "object" ? raw.activeThreadByProject : {};
  state.selection = { modelSelection: raw.selection?.modelSelection ?? null };
  if (raw.efforts && typeof raw.efforts === "object") state.efforts = { ...raw.efforts };
  if (raw.permissions && typeof raw.permissions === "object") state.permissions = { ...raw.permissions };
  state.providerModels = raw.providerModels && typeof raw.providerModels === "object" ? raw.providerModels : {};
  state.pendingNew = Boolean(raw.pendingNew);
  state.lastThreadList = raw.lastThreadList && typeof raw.lastThreadList === "object"
    ? { projectId: raw.lastThreadList.projectId ?? null, threadIds: Array.isArray(raw.lastThreadList.threadIds) ? raw.lastThreadList.threadIds : [] }
    : { projectId: null, threadIds: [] };
  state.lastChanges = raw.lastChanges && typeof raw.lastChanges === "object" ? raw.lastChanges : null;
  state.threadCodes = raw.threadCodes && typeof raw.threadCodes === "object" ? raw.threadCodes : {};
  for (const [key, value] of Object.entries(raw.threads ?? {})) {
    if (!value || value.threadId !== key) continue;
    state.threads[key] = { ...createThreadRecord(), ...value };
  }
  return state;
}

export class Bridge {
  constructor({ t3, workspace, state, save, send, ownerId, log = console, now = () => Date.now() }) {
    this.t3 = t3;
    this.workspace = workspace;
    this.state = state;
    this.save = save;
    this.send = send;
    this.ownerId = ownerId;
    this.log = log;
    this.now = now;
    this.seen = new Set(state.seen ?? []);
  }

  async handleMessage(message) {
    const id = inboundMessageId(message, this.ownerId, this.seen);
    if (!id) return false;
    this.seen.add(id);
    this.state.seen = [...this.seen].slice(-10_000);
    if (message.context_token) this.state.contextToken = message.context_token;
    await this.save();
    const text = textOfWeixin(message);
    let reply;
    if (!text) {
      reply = "未收到可用文字。请用微信键盘语音输入，发送“菜单”查看说法。";
    } else {
      try {
        reply = await this.routeText(text, { id, sender: message.from_user_id, voice: message.item_list?.some(item => item.type === 3) });
      } catch (error) {
        reply = /above this caller.s .* limit/i.test(error.message)
          ? "当前会话权限超过微信端的授权上限。请说“设置工具调用权限”，选“需要审批”后重发消息。如需保留完全访问，请在 T3 桌面端操作。"
          : `操作失败：${error.message}`;
      }
    }
    if (reply) await this.sendReply(reply);
    return true;
  }

  async sendReply(text) {
    try {
      await this.send(text);
    } catch (error) {
      this.log.error?.(`发送微信消息失败：${error.message}`);
    }
  }

  async routeText(text, meta) {
    const previous = this.dialog;
    this.dialog = null;
    const control = spokenControl(text);
    if (control) return this.handleControl(control, previous, meta);
    const command = parseCommand(text);
    if (previous?.action === "create" && !command?.known) {
      if (previous.until <= this.now()) return "输入已超时，请重新说“新建项目”。";
      this.dialog = previous;
      if (meta?.voice) return "路径不能使用语音，请手动输入或粘贴完整路径，或说“取消”。";
      const path = stripQuotes(text);
      if (!isAbsolute(path) || !isAbsolutePath(path)) return "请发送电脑上已有目录的绝对路径，或说“取消”。";
      const reply = await this.cmdProject(path);
      this.dialog = null;
      return reply;
    }
    if (meta?.voice && command) return "语音请使用中文说法，发送“菜单”查看。";
    if (!command && previous?.action === "effort" && previous.until > this.now()) {
      const value = text.normalize("NFKC").replace(/[\s,。.!！?？]+/g, "");
      return this.cmdEffort(value, previous);
    }
    if (!command && previous?.until > this.now()) {
      this.dialog = previous;
      return previous.choices ? "请说“选第一个”等，或说“取消”。" : "请说“确认" + previous.decision + "”，或说“取消”。";
    }
    if (!command) return await this.handlePlainMessage(text, meta);
    if (!command.known) return `未知命令 /${command.name}。\n${HELP_TEXT}`;
    switch (command.name) {
      case "help": return HELP_TEXT;
      case "create": return this.promptCreate();
      case "project": return await this.cmdProject(command.arg);
      case "new": return await this.cmdNew(command.arg, meta);
      case "threads": return await this.cmdThreads();
      case "use": return await this.cmdUse(command.arg);
      case "provider": return await this.cmdProvider(command.arg);
      case "status": return await this.cmdStatus();
      case "approve": return await this.cmdApprove(command.arg);
      case "reject": return await this.cmdReject(command.arg);
      case "effort": return this.cmdEffort(command.arg);
      case "permissions": return this.offerPermissions();
      case "stop": return await this.cmdStop(meta);
      case "changes": return await this.cmdChanges(command.arg);
      case "diff": return await this.cmdDiff(command.arg);
      default: return HELP_TEXT;
    }
  }

  promptCreate() {
    this.dialog = { action: "create", until: this.now() + 120_000 };
    return "新建项目 · 请在两分钟内手动输入或粘贴电脑上已有目录的绝对路径。\n例如 /Users/you/projects/demo 或 D:\\projects\\demo\n将登记并切换到该项目。说“取消”退出。";
  }

  offer(action, title, choices, extra = {}) {
    if (!choices.length) return "暂无可选项，请检查 T3 配置。";
    this.dialog = { action, choices, ...extra, until: this.now() + 120_000 };
    return [title, ...choices.map((item, i) => (i + 1) + ". " + item.label),
      "两分钟内说“选第一个”等，或说“取消”。"].join("\n");
  }

  async cmdEffort(arg = "", dialog = null) {
    const record = this.currentRecord();
    const threadId = record?.threadId ?? null;
    let selection = record ? (await this.t3.configureThread(threadId)).modelSelection : this.state.selection.modelSelection;
    if (!selection && this.state.activeProjectId) {
      selection = await this.resolveDefaultModel(await this.getProjectById(this.state.activeProjectId));
    }
    if (!selection) return "请先说“设置模型”，再设置思考量。";
    const key = modelKey(selection);
    const provider = enabledProviders(await this.t3.capabilities()).find(p => p.providerInstanceId === selection.instanceId);
    const model = provider?.models.find(m => m.id === selection.model);
    const option = model?.options?.find(o => ["reasoningEffort", "effort", "thought_level"].includes(o.id));
    if (!option?.values?.length) return `${selection.model} 当前没有可配置的思考量档位。`;
    if (dialog && (dialog.threadId !== threadId || dialog.key !== key || dialog.optionId !== option.id)) {
      return "会话或模型已变化，请重新设置思考量。";
    }
    const choices = option.values.map(id => ({ id, label: EFFORT_LABELS.has(id) ? `${EFFORT_LABELS.get(id)}（${id}）` : id }));
    const scope = `${record ? "会话 " + record.code : "新会话"} · ${selection.model}`;
    const current = (record ? selection : withEffort(selection, this.state.efforts[key])).options?.[option.id] ?? option.default;
    const input = arg.trim().toLowerCase();
    const value = ["默认", "default"].includes(input) ? option.default : input === "中等" ? "中" : input;
    const choice = choices.find(c => c.id === value || (value && EFFORT_LABELS.get(c.id) === value));
    if (!choice && dialog) {
      this.dialog = dialog;
      return "请选择列表中的档位，或说“取消”。";
    }
    if (!choice) {
      const title = `${scope} · 当前思考量：${choices.find(c => c.id === current)?.label ?? "模型默认"}`;
      return this.offer("effort", (input ? "该模型不支持此档位。\n" : "") + title + "\n可直接回复档位名称。", choices, { key, threadId, optionId: option.id });
    }
    const setting = { id: option.id, value: choice.id };
    if (record) {
      const updated = await this.t3.configureThread(threadId, withEffort(selection, setting));
      const actual = updated.modelSelection;
      if (!actual || modelKey(actual) !== key || (actual.options?.[option.id] ?? option.default) !== choice.id) {
        throw new Error("T3 尚未确认思考量，请重新查看。");
      }
    }
    this.state.efforts[key] = setting;
    await this.save();
    return `${scope} · 思考量已设为${choice.label}。使用该服务商和模型的新会话也会沿用。`;
  }

  async offerPermissions() {
    if (!this.state.activeProjectId) return "请先说“选择项目”，选好后再说“设置工具调用权限”。";
    const project = await this.getProjectById(this.state.activeProjectId);
    const record = this.currentRecord();
    const live = record ? await this.t3.configureThread(record.threadId) : null;
    const selection = live?.modelSelection ?? this.state.selection.modelSelection ?? await this.resolveDefaultModel(project);
    const capabilities = await this.t3.capabilities();
    const choices = allowedModes(capabilities, selection.instanceId);
    if (!choices.length) return "当前服务商没有微信可用的权限，请先说“设置模型”。";
    const key = JSON.stringify([project.id, selection.instanceId]);
    const threadId = record?.threadId ?? null;
    const scope = [project.title, selection.instanceId, record ? "会话 " + record.code : "新会话"].join(" · ");
    const hint = capabilities.runtimeMode === "approval-required" ? "微信端仅支持需要审批。完全访问请在 T3 桌面端使用。" : "请选择：";
    const current = live ? MODES.find(m => m.id === live.runtimeMode)?.label ?? live.runtimeMode : modeFor(this.state, key).label;
    return this.offer("permissions", `${scope} · 当前权限：${current}\n${hint}`, choices, { key, scope, threadId });
  }

  async savePermission({ key, scope, threadId }, mode) {
    const record = this.currentRecord();
    const [projectId, instanceId] = JSON.parse(key);
    const allowed = allowedModes(await this.t3.capabilities(), instanceId);
    if (projectId !== this.state.activeProjectId || !allowed.some(item => item.id === mode.id)) {
      throw new Error("当前项目或微信授权已变化，请重新设置权限。");
    }
    if ((record?.threadId ?? null) !== threadId) throw new Error("会话已切换，请重新设置权限。");
    if (record) {
      const live = await this.t3.configureThread(threadId);
      if (JSON.stringify([record.projectId, live.modelSelection.instanceId]) !== key) {
        throw new Error("服务商已切换，请重新设置权限。");
      }
      if (live.runtimeMode !== mode.id) {
        await this.t3.setRuntimeMode(threadId, mode.id);
        const updated = await this.t3.configureThread(threadId);
        if (updated.runtimeMode !== mode.id) throw new Error("T3 尚未确认新权限，请重新查看权限。");
      }
      record.runtimeMode = mode.id;
    }
    this.state.permissions[key] = mode.id;
    await this.save();
    return `${scope} · 已设置“${mode.label}”。已保存为该项目和服务商的新会话默认权限。`;
  }

  async handleControl(control, previous, meta) {
    const { action, index } = control;
    const dialog = previous?.until > this.now() ? previous : null;
    if (action === "stop") return this.cmdStop(meta);
    if (action === "effort") return this.cmdEffort(control.value);
    if (action === "permissions") return this.offerPermissions();
    if (action === "confirmMode") {
      if (dialog?.action !== "confirmMode" || dialog.mode.label !== control.label) return "确认无效或已过期，请重新设置工具调用权限。";
      return this.savePermission(dialog, dialog.mode);
    }
    if (action === "create") return this.promptCreate();
    if (action === "menu") return MENU;
    if (action === "cancel") {
      this.state.pendingNew = false;
      await this.save();
      return "已退出选择或确认。正在运行的任务不受影响。";
    }
    if (action === "project" || (action === "new" && !this.state.activeProjectId)) {
      const projects = await this.t3.projectList();
      if (!projects.length) return this.noProjectPrompt();
      return this.offer("project", "选择项目", projects.map(p => ({
        id: p.id, label: p.title + " · " + p.workspaceRoot,
      })), { start: action === "new", task: control.task });
    }
    if (action === "new") return this.cmdNew(control.task, meta);
    if (action === "provider") {
      const providers = enabledProviders(await this.t3.capabilities());
      return this.offer("provider", "选择服务商", providers.map(p => ({
        id: p.providerInstanceId, label: (p.displayName ?? "") + " · " + p.providerInstanceId,
        models: p.models.map(m => ({ id: m.id, label: m.id })),
      })));
    }
    if (action === "choose") {
      if (!dialog?.choices) return "没有有效列表，请说“选择项目”或“设置模型”。";
      const choice = dialog.choices[index - 1];
      if (!choice) {
        this.dialog = dialog;
        return "请说“选第一个”等，编号范围为 1 到 " + dialog.choices.length + "。";
      }
      if (dialog.action === "effort") return this.cmdEffort(choice.id, dialog);
      if (dialog.action === "permissions") {
        if (choice.id === "approval-required") return this.savePermission(dialog, choice);
        this.dialog = { action: "confirmMode", mode: choice, decision: choice.label,
          key: dialog.key, scope: dialog.scope, threadId: dialog.threadId, until: this.now() + 60_000 };
        const risk = choice.id === "auto-accept-edits" ? "文件编辑可能无需审批。" : "可能无需审批就能修改文件或执行命令。";
        return `${dialog.scope} · ${choice.label}\n${risk}${dialog.threadId ? "将立即修改当前会话，并保存为新会话默认权限。" : "将保存为新会话默认权限。"}\n一分钟内说“确认${choice.label}”，或说“取消”。`;
      }
      if (dialog.action === "provider") return this.offer("model", choice.label + " · 选择模型", choice.models, { provider: choice.id });
      if (dialog.action === "model") return this.cmdProvider(dialog.provider + " " + choice.id, true);
      const project = await this.getProjectById(choice.id);
      this.setActiveProject(project);
      await this.save();
      if (dialog.start) return this.cmdNew(dialog.task, meta);
      return "当前项目：" + project.title + "。说“设置模型”或“新建会话”。";
    }
    if (action === "confirm") {
      if (dialog?.action !== "approval" || dialog.decision !== control.decision ||
          dialog.threadId !== this.currentRecord()?.threadId) return "确认无效或已过期，请重新选择审批项。";
      return dialog.decision === "批准" ? this.cmdApprove("", dialog.id) : this.cmdReject("", dialog.id);
    }
    const record = this.requireCurrentThread();
    const approvals = await this.pendingApprovals(record);
    if (!approvals.length) return "当前会话没有待审批项。";
    const target = approvals[(index ?? (approvals.length === 1 ? 1 : 0)) - 1];
    if (!target) return "请指定编号，例如“批准第一项”。\n" + approvals.map((a,i) => (i+1) + ". " + a.description).join("\n");
    if (!target.requestId) return "无法识别审批编号，请稍后重试。";
    this.dialog = { action: "approval", decision: action, threadId: record.threadId, id: target.requestId, until: this.now() + 60_000 };
    return `会话 ${record.code} · 待${action}\n${target.description}\n一分钟内说“确认${action}”，或说“取消”。`;
  }

  currentRecord() {
    if (!this.state.activeProjectId) return null;
    const threadId = this.state.activeThreadByProject[this.state.activeProjectId];
    if (!threadId) return null;
    return this.state.threads[threadId] ?? null;
  }

  requireCurrentThread() {
    const record = this.currentRecord();
    if (!record) throw new Error("当前没有会话。发送 /project 选择项目，或直接发送任务。");
    return record;
  }

  async getProjectById(projectId) {
    const projects = await this.t3.projectList();
    const project = projects.find(item => item.id === projectId);
    if (!project) throw new Error(`T3 中未找到项目 ${projectId}`);
    return project;
  }

  setActiveProject(project) {
    this.state.activeProjectId = project.id;
    this.state.pendingNew = false;
  }

  async ensureRegisteredProject(workspaceRoot) {
    const projects = await this.t3.projectList();
    const existing = findProjectByRoot(projects, workspaceRoot);
    if (existing) return existing;
    const title = basenameOfPath(workspaceRoot) || workspaceRoot;
    const added = await this.t3.addProject(workspaceRoot, title);
    const refreshed = await this.t3.projectList();
    const project = findProjectByRoot(refreshed, workspaceRoot) ?? (added.projectId ? await this.t3.projectRead(added.projectId) : null);
    if (!project) throw new Error(`T3 未能登记项目：${added.output}`);
    return project;
  }

  async resolveProjectInput(input) {
    const raw = stripQuotes(input);
    if (isAbsolutePath(raw)) {
      const resolved = resolve(raw);
      const info = await stat(resolved).catch(() => null);
      if (!info?.isDirectory()) throw new Error(`目录不存在：${resolved}`);
      return await this.ensureRegisteredProject(resolved);
    }
    const projects = await this.t3.projectList();
    const matches = findProjectsByAlias(projects, raw);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(`项目 ${raw} 匹配多个项目：\n${matches.map(project => `${project.title}（${project.workspaceRoot}）`).join("\n")}`);
    }
    const available = projects.map(project => project.title).join("、") || "无";
    throw new Error(`未找到项目 ${raw}。T3 已有项目：${available}。发送 /project <本机目录路径> 可登记并选择项目。`);
  }

  async noProjectPrompt() {
    const projects = await this.t3.projectList();
    if (!projects.length) return "T3 中还没有项目。说“新建项目”或发送 /project <本机目录路径> 登记并选择项目。";
    const lines = ["请先选择项目：可直接说“选择项目”，再按编号选。"];
    for (const project of projects.slice(0, 12)) lines.push(`- ${project.title}（${project.workspaceRoot}）`);
    if (projects.length > 12) lines.push(`…共 ${projects.length} 个项目`);
    lines.push("发送 /project <名称或路径>，或在消息开头写明本机项目路径。");
    return lines.join("\n");
  }

  async cmdProject(arg) {
    if (!arg) {
      const projects = await this.t3.projectList();
      if (!projects.length) return "T3 中还没有项目。说“新建项目”或发送 /project <本机目录路径> 登记并选择项目。";
      const lines = [`T3 项目（${projects.length}）：`];
      for (const project of projects.slice(0, 12)) {
        lines.push(`${project.id === this.state.activeProjectId ? "*" : "-"} ${project.title} — ${project.workspaceRoot}`);
      }
      if (projects.length > 12) lines.push(`…共 ${projects.length} 个项目`);
      lines.push("发送 /project <名称或路径> 切换项目。");
      return lines.join("\n");
    }
    const project = await this.resolveProjectInput(arg);
    this.setActiveProject(project);
    await this.save();
    const record = this.currentRecord();
    if (record) {
      return `当前项目：${project.title}（${project.workspaceRoot}）\n当前会话：${record.code} · ${statusLabel(record.status)} · ${record.title ?? ""}`;
    }
    return `当前项目：${project.title}（${project.workspaceRoot}）\n当前没有会话，发送任务内容或 /new <任务> 开始。`;
  }

  async cmdNew(arg, meta) {
    if (!arg) {
      if (!this.state.activeProjectId) return await this.noProjectPrompt();
      const project = await this.getProjectById(this.state.activeProjectId);
      this.state.pendingNew = true;
      await this.save();
      return `当前项目：${project.title}（${project.workspaceRoot}）\n发送任务内容将开始新会话。`;
    }
    let project = null;
    let task = arg;
    const leading = parseLeadingPath(arg);
    if (leading) {
      const resolved = resolve(leading.path);
      const info = await stat(resolved).catch(() => null);
      if (info?.isDirectory()) {
        project = await this.ensureRegisteredProject(resolved);
        task = leading.rest;
      } else if (!this.state.activeProjectId && leading.rest) {
        throw new Error(`目录不存在：${resolved}`);
      }
    }
    if (!project && this.state.activeProjectId) {
      project = await this.getProjectById(this.state.activeProjectId);
    } else if (!project) {
      const projects = await this.t3.projectList();
      const { token, rest } = splitFirstToken(arg);
      const matches = findProjectsByAlias(projects, token);
      if (matches.length === 1 && rest) {
        project = matches[0];
        task = rest;
      } else if (projects.length === 1) {
        project = projects[0];
        task = arg;
      } else if (matches.length === 1 && !rest) {
        project = matches[0];
        task = "";
      }
    }
    if (!project) return await this.noProjectPrompt();
    this.setActiveProject(project);
    if (!task.trim()) {
      this.state.pendingNew = true;
      await this.save();
      return `当前项目：${project.title}（${project.workspaceRoot}）\n发送任务内容将开始新会话。`;
    }
    return await this.launchThread(project, task, meta);
  }

  async resolveDefaultModel(project) {
    const detail = await this.t3.projectRead(project.id).catch(() => project);
    const saved = detail?.defaultModelSelection ?? project?.defaultModelSelection;
    if (saved?.model) return { instanceId: saved.instanceId ?? saved.provider ?? "default", model: saved.model };
    const capabilities = await this.t3.capabilities();
    const provider = enabledProviders(capabilities)[0];
    if (!provider) throw new Error("T3 没有可用的 Provider。");
    return { instanceId: provider.providerInstanceId, model: provider.models[0].id };
  }

  async captureBaseline(root) {
    if (!root) return null;
    try {
      return await this.workspace.snapshot(root);
    } catch {
      return null;
    }
  }

  async workspaceRootFor(record) {
    if (record.projectPath) return record.projectPath;
    const project = await this.getProjectById(record.projectId);
    return project.workspaceRoot;
  }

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
    const result = await this.t3.launchThread({
      projectId: project.id,
      title: titleFromText(task),
      message: task,
      modelSelection: withEffort(selection, this.state.efforts[modelKey(selection)]),
      runtimeMode: mode.id,
      clientRequestId: `wx-${meta.id}`,
    });
    if (!result.threadId) throw new Error("T3 未返回线程 ID。");
    const code = threadCode(result.threadId);
    const now = this.now();
    const record = {
      ...createThreadRecord(),
      threadId: result.threadId,
      code,
      projectId: project.id,
      projectTitle: project.title,
      projectPath: project.workspaceRoot ?? "",
      title: titleFromText(task),
      link: result.link ?? "",
      runtimeMode: mode.id,
      providerInstanceId: result.modelSelection?.instanceId ?? selection.instanceId,
      model: result.modelSelection?.model ?? selection.model,
      status: result.status ?? "preparing",
      latestRunId: result.runId ?? "",
      baselineChanges,
      progressNotified: false,
      runStartedAt: now,
      recipient: this.ownerId,
      createdAt: now,
      updatedAt: now,
    };
    this.state.threads[record.threadId] = record;
    this.state.threadCodes[code] = record.threadId;
    this.state.activeProjectId = project.id;
    this.state.activeThreadByProject[project.id] = record.threadId;
    this.state.pendingNew = false;
    await this.save();
    return null;
  }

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
        this.setActiveProject(project);
        if (!leading.rest) {
          await this.save();
          return `当前项目：${project.title}（${project.workspaceRoot}）\n发送任务内容开始新会话。`;
        }
        return await this.launchThread(project, leading.rest, meta);
      }
      const projects = await this.t3.projectList();
      if (projects.length === 1) {
        project = projects[0];
        this.setActiveProject(project);
        return await this.launchThread(project, text, meta);
      }
      return await this.noProjectPrompt();
    }
    if (this.state.pendingNew) return await this.launchThread(project, text, meta);
    const record = this.currentRecord();
    if (!record) return await this.launchThread(project, text, meta);
    return await this.sendToThread(record, text, meta);
  }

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
    record.baselineChanges = await this.captureBaseline(await this.workspaceRootFor(record).catch(() => ""));
    const result = await this.t3.sendThread({ threadId: record.threadId, message: text, mode: "auto", clientRequestId: `wx-${meta.id}` });
    record.status = isTerminal(result.status) ? "starting" : (result.status ?? "starting");
    record.latestRunId = result.runId ?? record.latestRunId;
    record.link = result.link ?? thread.link ?? record.link;
    record.updatedAt = this.now();
    record.notifiedTerminal = record.latestRunId ? null : record.notifiedTerminal;
    record.progressNotified = false;
    record.runStartedAt = record.updatedAt;
    await this.save();
    return null;
  }

  async answerPendingRequests(record, requestIds, text) {
    const requests = [];
    for (const requestId of requestIds) {
      const data = await this.t3.pendingRead(record.threadId, requestId);
      requests.push({ requestId, questions: data.questions ?? [] });
    }
    const allQuestions = requests.flatMap(request => request.questions);
    if (!allQuestions.length) throw new Error("待回答的问题没有内容。");
    const answers = buildQuestionAnswers(allQuestions, text);
    for (const request of requests) {
      const subset = {};
      for (const question of request.questions) subset[question.id] = answers[question.id];
      await this.t3.pendingRespond(record.threadId, request.requestId, subset);
    }
    return null;
  }

  async findWaitingApprovals(threadId, items) {
    const fromItems = (items ?? []).filter(item => item.type === "approval_request" && item.status === "waiting");
    if (fromItems.length) return fromItems;
    const latest = await this.t3.readThread({ threadId, view: "activity", limit: 50, maxCharsPerItem: 4000 });
    return (latest.items ?? []).filter(item => item.type === "approval_request" && item.status === "waiting");
  }

  async pendingApprovals(record, items) {
    const [runtimeRequests, waitingItems] = await Promise.all([
      this.t3.pendingRuntimeRequests(record.threadId).catch(() => []),
      this.findWaitingApprovals(record.threadId, items),
    ]);
    const requests = runtimeRequests.filter(request => request.kind !== "user_input");
    if (requests.length) {
      const used = new Set();
      return requests.map(request => {
        let item = waitingItems.find(candidate => !used.has(candidate.itemId) && approvalKindMatches(candidate.title, request.kind));
        item = item ?? waitingItems.find(candidate => !used.has(candidate.itemId));
        if (item) used.add(item.itemId);
        return {
          requestId: request.id,
          kind: request.kind,
          description: item ? describeApproval(item) : describeRequestKind(request.kind),
        };
      });
    }
    return waitingItems.map(item => ({
      requestId: null,
      kind: item.title,
      description: describeApproval(item),
    }));
  }

  async inspectPending(record, incrementalItems) {
    const list = await this.t3.pendingList(record.threadId);
    const requestIds = list.requestIds ?? [];
    if (requestIds.length) {
      const questions = [];
      for (const requestId of requestIds) {
        const data = await this.t3.pendingRead(record.threadId, requestId);
        for (const question of data.questions ?? []) questions.push(question);
      }
      const key = `q:${requestIds.join("|")}`;
      const lines = [`会话 ${record.code} 等待你的回答：`, formatQuestions(questions)];
      if (questions.length > 1) lines.push(`请按顺序分 ${questions.length} 行回复，或打开 T3：${record.link}`);
      return { key, text: lines.join("\n") };
    }
    const approvals = await this.pendingApprovals(record, incrementalItems);
    if (approvals.length) {
      const lines = [`会话 ${record.code} 等待审批：`];
      approvals.forEach((item, index) => lines.push(`${index + 1}. ${item.description}`));
      lines.push("可说“批准第一项”或“拒绝第一项”，核对后再确认。");
      lines.push(approvals.length > 1
        ? "回复 /approve <序号> 或 /reject <序号> [原因]；/approve all 批准全部。"
        : "回复 /approve 批准，或 /reject [原因] 拒绝。");
      return { key: `a:${approvals.map(item => item.requestId ?? item.description).join("|")}`, text: lines.join("\n") };
    }
    return { key: `w:${record.threadId}`, text: `会话 ${record.code} 等待你处理。\nT3：${record.link}` };
  }

  async cmdProvider(arg, strict = false) {
    const capabilities = await this.t3.capabilities();
    const providers = enabledProviders(capabilities);
    if (!providers.length) return "T3 当前没有可用的 Provider。";
    if (!arg) {
      const lines = ["可用 Provider："];
      for (const provider of providers) {
        const ids = provider.models.map(model => model.id);
        const shown = ids.slice(0, 6).join("、") + (ids.length > 6 ? ` 等 ${ids.length} 个` : "");
        lines.push(`- ${provider.displayName ?? provider.providerInstanceId}（${provider.providerInstanceId}）：${shown}`);
      }
      const record = this.currentRecord();
      const current = record ? (await this.t3.configureThread(record.threadId)).modelSelection : this.state.selection.modelSelection;
      lines.push(current ? `当前选择：${current.instanceId} / ${current.model}` : "当前未选择；新会话使用项目默认模型，没有项目默认时使用首个可用模型。");
      return lines.join("\n");
    }
    const { token, rest } = splitFirstToken(arg);
    const query = token.toLowerCase();
    let matches = providers.filter(provider =>
      String(provider.providerInstanceId).toLowerCase() === query || String(provider.displayName ?? "").toLowerCase() === query);
    if (strict) matches = providers.filter(p => p.providerInstanceId === token);
    if (!strict && !matches.length) matches = providers.filter(provider => String(provider.providerInstanceId).toLowerCase().startsWith(query));
    if (matches.length !== 1) {
      if (matches.length > 1) throw new Error(`Provider ${token} 匹配多个：${matches.map(provider => provider.providerInstanceId).join("、")}`);
      throw new Error(`未找到 Provider ${token}。可选：${providers.map(provider => `${provider.displayName ?? provider.providerInstanceId}（${provider.providerInstanceId}）`).join("、")}`);
    }
    const provider = matches[0];
    const models = provider.models ?? [];
    let modelId;
    if (rest) {
      const wanted = rest.trim().toLowerCase();
      const exact = models.find(model => model.id.toLowerCase() === wanted);
      if (exact) {
        modelId = exact.id;
      } else {
        if (strict) throw new Error("模型列表已变化，请重新设置模型。");
        const candidates = models.filter(model => model.id.toLowerCase().includes(wanted));
        if (candidates.length === 1) modelId = candidates[0].id;
        else if (candidates.length > 1) throw new Error(`模型 ${rest} 匹配多个：${candidates.map(model => model.id).join("、")}`);
        else throw new Error(`Provider ${provider.displayName} 没有模型 ${rest}。可选：${models.map(model => model.id).join("、")}`);
      }
    } else {
      const remembered = this.state.providerModels[provider.providerInstanceId];
      modelId = models.find(model => model.id === remembered)?.id ?? models[0]?.id;
    }
    if (!modelId) throw new Error(`Provider ${provider.displayName} 没有可用模型。`);
    const selection = { instanceId: provider.providerInstanceId, model: modelId };
    const record = this.currentRecord();
    if (record) {
      const updated = await this.t3.configureThread(record.threadId, withEffort(selection, this.state.efforts[modelKey(selection)]));
      if (updated.modelSelection?.instanceId !== selection.instanceId || updated.modelSelection?.model !== modelId) {
        throw new Error("T3 尚未确认模型切换，请重新查看当前模型。");
      }
      record.providerInstanceId = selection.instanceId;
      record.model = modelId;
      record.runtimeMode = updated.runtimeMode ?? record.runtimeMode;
    }
    this.state.selection.modelSelection = selection;
    this.state.providerModels[provider.providerInstanceId] = modelId;
    await this.save();
    const label = `${provider.displayName ?? provider.providerInstanceId}（${provider.providerInstanceId}）· ${modelId}`;
    if (record) return `会话 ${record.code} 已切换至 ${label}。新会话也将使用此模型。`;
    return `当前 Provider：${label}`;
  }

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
  }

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
    await this.save();
    const lines = [
      `已切换到会话 ${code}（项目 ${project.title}）`,
      `状态：${statusLabel(status)} · 模型：${[record.providerInstanceId, record.model].filter(Boolean).join(" / ") || "未知"}`,
      `标题：${thread.title ?? ""}`,
    ];
    if (record.link) lines.push(`T3：${record.link}`);
    return lines.join("\n");
  }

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
  }

  async cmdApprove(arg, requestId) {
    const record = this.requireCurrentThread();
    const pending = await this.t3.pendingList(record.threadId).catch(() => ({ requestIds: [] }));
    if ((pending.requestIds ?? []).length) throw new Error("当前等待你回答问题，请直接回复答案。");
    const approvals = await this.pendingApprovals(record);
    if (!approvals.length) return `会话 ${record.code} 当前没有等待审批的请求。`;
    const value = String(arg ?? "").trim();
    let targets;
    if (requestId) {
      targets = approvals.filter(item => item.requestId === requestId);
      if (targets.length !== 1) return "审批已变化，请重新核对。";
    } else if (value.toLowerCase() === "all") {
      targets = approvals;
    } else {
      const { index } = parseApprovalArg(value, approvals.length);
      targets = [approvals[index - 1]];
    }
    if (targets.some(target => !target.requestId)) throw new Error("未能读取审批请求编号，请稍后重试。");
    const completed = [];
    for (const target of targets) {
      try {
        await this.t3.respondApproval({ threadId: record.threadId, requestId: target.requestId, decision: "accept" });
        completed.push(target);
      } catch (error) {
        throw new Error(`审批「${target.description}」失败：${error.message}`);
      }
    }
    if (completed.length === 1) return `已批准会话 ${record.code} 的审批：${completed[0].description}`;
    return `已批准会话 ${record.code} 的 ${completed.length} 项审批。`;
  }

  async cmdReject(arg, requestId) {
    const record = this.requireCurrentThread();
    const approvals = await this.pendingApprovals(record);
    if (!approvals.length) return `会话 ${record.code} 当前没有等待审批的请求。`;
    const value = String(arg ?? "").trim();
    let targets;
    let feedback = "";
    if (requestId) {
      targets = approvals.filter(item => item.requestId === requestId);
      if (targets.length !== 1) return "审批已变化，请重新核对。";
    } else if (value.toLowerCase() === "all") {
      targets = approvals;
    } else {
      const parsed = parseApprovalArg(value, approvals.length);
      targets = [approvals[parsed.index - 1]];
      feedback = parsed.feedback;
    }
    if (targets.some(target => !target.requestId)) throw new Error("未能读取审批请求编号，请稍后重试。");
    const completed = [];
    for (const target of targets) {
      try {
        await this.t3.respondApproval({ threadId: record.threadId, requestId: target.requestId, decision: "decline", ...(feedback ? { feedback } : {}) });
        completed.push(target);
      } catch (error) {
        throw new Error(`拒绝「${target.description}」失败：${error.message}`);
      }
    }
    if (completed.length === 1) {
      return `已拒绝会话 ${record.code} 的审批：${completed[0].description}${feedback ? `（原因：${feedback}）` : ""}`;
    }
    return `已拒绝会话 ${record.code} 的 ${completed.length} 项审批。`;
  }

  async cmdStop(meta) {
    const record = this.requireCurrentThread();
    const initial = await this.t3.readThread({ threadId: record.threadId, view: "activity", limit: 1, maxCharsPerItem: 1000 });
    const initialStatus = initial.thread?.status;
    if (isTerminal(initialStatus) || initialStatus === "idle") {
      return `会话 ${record.code} 当前未在运行（状态：${statusLabel(initialStatus)}）。`;
    }
    record.stopPending = true;
    await this.save();
    let interruptError = null;
    try {
      await this.t3.interruptThread({ threadId: record.threadId, stop: true, reason: "微信请求停止", clientRequestId: `wx-stop-${meta.id}` });
    } catch (error) {
      interruptError = error;
    }
    let finalStatus = initialStatus;
    let latestRunId = record.latestRunId;
    if (!interruptError) {
      for (let attempt = 0; attempt < 12; attempt++) {
        await sleep(500);
        const read = await this.t3.readThread({ threadId: record.threadId, view: "activity", limit: 1, maxCharsPerItem: 1000 });
        finalStatus = read.thread?.status ?? finalStatus;
        latestRunId = read.thread?.latestRunId ?? latestRunId;
        if (isTerminal(finalStatus)) break;
      }
    }
    record.stopPending = false;
    if (interruptError) {
      await this.save();
      throw new Error(`停止请求失败：${interruptError.message}`);
    }
    record.status = finalStatus;
    record.latestRunId = latestRunId ?? record.latestRunId;
    if (isTerminal(finalStatus)) {
      record.notifiedRunId = record.latestRunId;
      record.notifiedPhase = finalStatus;
      record.notifiedTerminal = `${record.latestRunId}:${finalStatus}`;
      record.pendingKey = null;
      record.lastPendingCount = 0;
      await this.save();
      const label = ["interrupted", "cancelled"].includes(finalStatus) ? "已停止" : "已结束";
      return `会话 ${record.code} ${label}（状态：${statusLabel(finalStatus)}，T3: ${finalStatus}）。`;
    }
    await this.save();
    return `已请求停止会话 ${record.code}；当前状态：${statusLabel(finalStatus)}。最终状态到达后会通知。`;
  }

  async workspaceTarget() {
    const record = this.currentRecord();
    if (record) {
      if (record.projectPath) return { project: { id: record.projectId, title: record.projectTitle, workspaceRoot: record.projectPath }, root: record.projectPath };
      const project = await this.getProjectById(record.projectId);
      return { project, root: project.workspaceRoot };
    }
    if (this.state.activeProjectId) {
      const project = await this.getProjectById(this.state.activeProjectId);
      return { project, root: project.workspaceRoot };
    }
    throw new Error("当前没有会话或已选项目。");
  }

  async cmdChanges(arg) {
    const { project, root } = await this.workspaceTarget();
    let result;
    try {
      result = await this.workspace.changes(root);
    } catch (error) {
      return `无法读取工作区改动：${error.message}`;
    }
    const files = result.files;
    const record = this.currentRecord();
    const showAll = String(arg ?? "").trim().toLowerCase() === "all" || !Array.isArray(record?.baselineChanges);
    if (showAll) {
      this.state.lastChanges = { projectId: project.id, root, files: files.map(file => file.path) };
      await this.save();
      if (!files.length) return `项目 ${project.title} 工作区没有未提交改动。`;
      const lines = [`项目 ${project.title} 工作区改动（${files.length} 个文件）：`];
      files.slice(0, 20).forEach((file, index) => lines.push(`${index + 1}. ${formatChangeLine(file, result.stats[file.path])}`));
      if (files.length > 20) lines.push(`…另有 ${files.length - 20} 个文件`);
      lines.push("发送 /diff <序号或路径> 查看差异。");
      return lines.join("\n");
    }
    const byPath = new Map(files.map(file => [file.path, file]));
    const changedPaths = changedSinceBaseline(record.baselineChanges, files);
    const listed = changedPaths.map(path => byPath.get(path)).filter(Boolean);
    this.state.lastChanges = { projectId: project.id, root, files: changedPaths };
    await this.save();
    const lines = [];
    if (changedPaths.length) {
      lines.push(`本次任务改动（${changedPaths.length} 个文件）：`);
      let index = 0;
      for (const path of changedPaths) {
        index += 1;
        const file = byPath.get(path);
        lines.push(`${index}. ${file ? formatChangeLine(file, result.stats[path]) : `= ${path}（已恢复为干净）`}`);
      }
      lines.push("发送 /diff <序号或路径> 查看差异。");
    } else {
      lines.push("本次任务改动：无。");
    }
    const others = files.length - listed.length;
    if (others > 0) lines.push(`工作区另有 ${others} 个任务前已有改动，发送 /changes all 查看。`);
    return lines.join("\n");
  }

  async cmdDiff(arg) {
    const last = this.state.lastChanges;
    if (!arg) {
      if (!last?.files?.length) throw new Error("请先发送 /changes，或使用 /diff <序号或路径>。");
      if (last.files.length !== 1) {
        const options = last.files.slice(0, 10).map((file, index) => `${index + 1}=${file}`).join("、");
        throw new Error(`请选择文件：/diff <序号或路径>。可选：${options}`);
      }
      return await this.renderDiff(last.root, last.files[0], "1", 1);
    }
    const tokens = arg.split(/\s+/);
    let index = null;
    let path = null;
    let page = 1;
    let ref = arg;
    if (/^\d+$/.test(tokens[0])) {
      index = Number(tokens[0]);
      ref = tokens[0];
      if (tokens[1]) page = Number(tokens[1]);
    } else {
      const tail = tokens.at(-1);
      if (tokens.length > 1 && /^\d+$/.test(tail) && !(last?.files ?? []).includes(arg)) {
        page = Number(tail);
        path = tokens.slice(0, -1).join(" ");
        ref = path;
      } else {
        path = arg;
      }
    }
    if (!Number.isInteger(page) || page < 1) throw new Error("页码须为正整数。");
    if (index !== null) {
      if (!last?.files?.length) throw new Error("请先发送 /changes 获取文件列表。");
      if (index < 1 || index > last.files.length) throw new Error(`序号超出范围：1 至 ${last.files.length}`);
      return await this.renderDiff(last.root, last.files[index - 1], ref, page);
    }
    const { root } = await this.workspaceTarget();
    if (isAbsolutePath(path)) {
      const rel = relative(root, path);
      if (rel.startsWith("..") || isAbsolutePath(rel)) throw new Error("只能查看项目工作区内的文件。");
      path = rel;
    }
    const target = path.replace(/\\/g, "/").replace(/^\.\//, "");
    return await this.renderDiff(root, target, ref, page);
  }

  async renderDiff(root, target, ref, page) {
    let diff;
    try {
      diff = await this.workspace.diff(root, target);
    } catch (error) {
      return `无法读取差异：${error.message}`;
    }
    if (!diff.trim()) return `文件没有差异：${target}`;
    const pages = splitMessage(diff.replace(/\s+$/, ""), 1_100);
    if (page > pages.length) return `差异 ${target} 共 ${pages.length} 页，页码 ${page} 超出范围。`;
    const footer = page < pages.length ? `\n下一页：/diff ${ref} ${page + 1}` : "";
    return `差异 ${target}（第 ${page}/${pages.length} 页）\n${pages[page - 1]}${footer}`;
  }

  async collectLatestRunItems(threadId, runId) {
    let read = await this.t3.readThread({ threadId, view: "activity", limit: 100, maxCharsPerItem: 20_000 });
    let all = [...(read.items ?? [])];
    let guard = 0;
    while (read.earlierPosition !== null && read.earlierPosition !== undefined && read.earlierPosition > 0 && guard++ < 10) {
      const oldest = all[0];
      if (oldest?.runId && oldest.runId !== runId) break;
      read = await this.t3.readThread({ threadId, view: "activity", beforePosition: read.earlierPosition, limit: 100, maxCharsPerItem: 20_000 });
      const batch = read.items ?? [];
      if (!batch.length) break;
      all = [...batch, ...all];
    }
    return all.filter(item => item.runId === runId);
  }

  failureText(thread, items) {
    const explicit = thread?.error?.message ?? (typeof thread?.error === "string" ? thread.error : null) ?? thread?.failure?.message ?? thread?.lastError ?? null;
    if (explicit) return truncateMiddle(String(explicit), 400);
    const failed = [...items].reverse().find(item => item.status === "failed" || item.type === "error");
    if (failed) return truncateMiddle([failed.title, failed.text].filter(Boolean).join("："), 400);
    return "";
  }

  async buildTerminalNotice(record, thread, incrementalItems) {
    const status = thread.status;
    const latestRunId = thread.latestRunId ?? record.latestRunId ?? null;
    let runItems = [];
    if (latestRunId) {
      try {
        runItems = await this.collectLatestRunItems(record.threadId, latestRunId);
      } catch {
        runItems = incrementalItems ?? [];
      }
    } else {
      runItems = incrementalItems ?? [];
    }
    const runInfo = (thread.recentRuns ?? []).find(run => run.runId === latestRunId) ?? (thread.recentRuns ?? [])[0];
    let duration = "";
    if (runInfo) {
      const start = Date.parse(runInfo.startedAt ?? runInfo.requestedAt ?? "");
      const end = Date.parse(runInfo.completedAt ?? "");
      if (Number.isFinite(start) && Number.isFinite(end)) duration = formatDuration(end - start);
    }
    const records = collectCommandAndToolItems(runItems);
    const commands = records.filter(item => item.kind === "command");
    const failed = commands.filter(item => item.status === "failed");
    const replies = runItems.filter(item => item.type === "assistant_message" && (!latestRunId || item.runId === latestRunId))
      .map(item => String(item.text ?? "").trim()).filter(Boolean);
    const finalAnswer = replies.at(-1);
    let baseline = Array.isArray(record.baselineChanges) ? record.baselineChanges : null;
    let files = [];
    let stats = {};
    let changedPaths = [];
    if (baseline) {
      try {
        const root = await this.workspaceRootFor(record);
        const result = await this.workspace.changes(root);
        files = result.files;
        stats = result.stats;
        changedPaths = changedSinceBaseline(baseline, files);
      } catch {
        baseline = null;
      }
    }
    if (status === "completed" && commands.length === 0 && changedPaths.length === 0 && finalAnswer) {
      const current = this.currentRecord();
      return current?.threadId === record.threadId ? finalAnswer : `会话 ${record.code}：\n${finalAnswer}`;
    }
    const lines = [`会话 ${record.code} ${statusLabel(status)}${duration ? `（用时 ${duration}）` : ""}`];
    if (status === "failed") {
      const reason = this.failureText(thread, runItems);
      if (reason) lines.push(`原因：${reason}`);
    }
    if (commands.length) {
      if (failed.length) {
        const failedLabels = failed.map(item => previewLine(item.label, 40)).slice(0, 3);
        const more = failed.length > 3 ? ` 等 ${failed.length} 条` : "";
        lines.push(`命令执行：${commands.length} 条（${failed.length} 条失败：${failedLabels.join("、")}${more}）`);
      } else {
        const recent = commands.slice(-3).map(item => previewLine(item.label, 30));
        const prefix = commands.length > 3 ? "…" : "";
        lines.push(`命令执行：${commands.length} 条（全部成功：${prefix}${recent.join("、")}）`);
      }
    } else if (status !== "completed") {
      lines.push("命令执行：无记录");
    }
    if (baseline) {
      if (!changedPaths.length) {
        lines.push("本次改动：无");
      } else {
        const byPath = new Map(files.map(file => [file.path, file]));
        lines.push(`本次改动：${changedPaths.length} 个文件`);
        for (const path of changedPaths.slice(0, 5)) {
          const file = byPath.get(path);
          lines.push(`  ${file ? formatChangeLine(file, stats[path]) : `= ${path}（已恢复为干净）`}`);
        }
        if (changedPaths.length > 5) lines.push(`  …另有 ${changedPaths.length - 5} 个文件，发送 /changes 查看`);
      }
    }
    if (status === "completed") {
      lines.push("", "回复：", finalAnswer ?? "（无文本回复）");
    } else if (status === "failed") {
      if (finalAnswer) lines.push("", "回复：", finalAnswer);
      lines.push("", "可直接发送新消息重试。");
    }
    return lines.join("\n");
  }

  async pollThreads() {
    const now = this.now();
    const active = Object.values(this.state.threads).filter(record =>
      record.recipient && !isTerminal(record.status) && record.status !== "idle" && (!record.nextPollAt || record.nextPollAt <= now));
    for (const record of active) {
      try {
        await this.pollThread(record);
      } catch (error) {
        await this.handlePollError(record, error);
      }
    }
  }

  async pollThread(record) {
    const previousPosition = Number.isInteger(record.lastPosition) ? record.lastPosition : -1;
    const read = await this.t3.readThread({ threadId: record.threadId, view: "activity", afterPosition: previousPosition, limit: 100, maxCharsPerItem: 6_000 });
    const thread = read.thread;
    if (!thread) throw new Error("T3 未返回线程状态。");
    const items = read.items ?? [];
    let maxPosition = previousPosition;
    for (const item of items) if (Number.isInteger(item.position) && item.position > maxPosition) maxPosition = item.position;
    record.lastPosition = maxPosition;
    record.link = thread.link ?? record.link;
    record.title = thread.title ?? record.title;
    if (thread.providerInstanceId) record.providerInstanceId = thread.providerInstanceId;
    if (thread.model) record.model = thread.model;
    record.pollErrors = 0;
    record.pollErrorNotified = false;
    record.nextPollAt = 0;
    if (record.stopPending) {
      await this.save();
      return;
    }
    const status = thread.status ?? record.status;
    record.status = status;
    const latestRunId = thread.latestRunId ?? record.latestRunId ?? "";
    if (latestRunId) record.latestRunId = latestRunId;
    const pendingCount = thread.pendingRequestCount ?? 0;
    const runKey = latestRunId || thread.activeRunId || "";
    await this.save();
    if (isTerminal(status)) {
      const terminalKey = `${runKey}:${status}`;
      if (record.notifiedTerminal !== terminalKey) {
        const text = await this.buildTerminalNotice(record, thread, items);
        await this.send(text);
        record.notifiedTerminal = terminalKey;
        record.notifiedRunId = runKey;
        record.notifiedPhase = status;
        record.pendingKey = null;
        record.lastPendingCount = 0;
        record.progressNotified = true;
        await this.save();
      }
      return;
    }
    if (pendingCount > 0 || status === "waiting") {
      const newWaiting = items.filter(item => ["approval_request", "user_input_request"].includes(item.type) && item.status === "waiting");
      const needInspect = !record.pendingKey || record.lastPendingCount !== pendingCount || newWaiting.length > 0;
      if (needInspect) {
        const pending = await this.inspectPending(record, items);
        if (pending && record.pendingKey !== pending.key) {
          await this.send(pending.text);
          record.pendingKey = pending.key;
          record.notifiedRunId = runKey;
          record.notifiedPhase = "waiting";
          record.progressNotified = true;
        } else if (pending && !record.pendingKey) {
          record.pendingKey = pending.key;
        }
        record.lastPendingCount = pendingCount;
        await this.save();
      }
      return;
    }
    let pendingCleared = false;
    if (record.pendingKey) {
      record.pendingKey = null;
      record.lastPendingCount = 0;
      pendingCleared = true;
    }
    record.lastPendingCount = 0;
    if (pendingCleared) {
      record.progressNotified = false;
      record.runStartedAt = this.now();
      await this.save();
    }
    if (!record.runStartedAt) record.runStartedAt = record.createdAt || this.now();
    const phase = phaseOf(status, pendingCount);
    if (["queued", "running"].includes(phase) && !record.progressNotified && this.now() - record.runStartedAt >= PROGRESS_NOTICE_DELAY_MS) {
      await this.send(`会话 ${record.code} ${status === "running" ? "执行中" : "处理中"}（项目 ${record.projectTitle}）`);
      record.progressNotified = true;
      await this.save();
    }
  }

  async handlePollError(record, error) {
    record.pollErrors = (record.pollErrors ?? 0) + 1;
    const delay = Math.min(30_000, 1_500 * 2 ** Math.min(record.pollErrors - 1, 5));
    record.nextPollAt = this.now() + delay;
    this.log.error?.(`查询线程 ${record.code} 失败：${error.message}`);
    if (record.pollErrors >= 3 && !record.pollErrorNotified) {
      try {
        await this.send(`会话 ${record.code} 状态查询失败：${error.message}\n将自动重试。`);
        record.pollErrorNotified = true;
      } catch { /* 发送失败时下次轮询继续重试 */ }
    }
    await this.save();
  }
}
