import { enabledProviders } from "./project-commands.mjs";

export const MENU = "可以直接说或发文字\n① 选择项目，或说“新建项目”登记目录\n② 设置模型（先选服务商）\n③ 新建会话，然后说出任务\n④ 收到审批后说“批准第一项”或“拒绝第一项”，核对后再确认。\n⑤ 设置工具调用权限\n⑥ 终止当前会话（保留历史）\n⑦ 设置思考量，或说“设置思考量为高”";

export const EFFORT_LABELS = new Map(Object.entries({
  auto: "自动", low: "低", medium: "中", high: "高", xhigh: "超高",
  max: "最大", ultra: "极高", persistent: "持续", ultrathink: "深度思考",
}));

export const MODES = [
  { id: "approval-required", label: "需要审批" },
  { id: "auto-accept-edits", label: "自动接受编辑" },
  { id: "auto", label: "自动模式" },
  { id: "full-access", label: "完全访问" },
];

export function modelKey(selection) {
  return JSON.stringify([selection.instanceId, selection.model]);
}

export function withEffort(selection, setting) {
  if (!setting) return selection;
  return { ...selection, options: { ...selection.options, [setting.id]: setting.value } };
}

// The provider may support more modes than the MCP caller can message.
export function allowedModes(capabilities, instanceId) {
  const provider = enabledProviders(capabilities).find(p => p.providerInstanceId === instanceId);
  if (!provider) return [];
  const limit = capabilities.runtimeMode ?? "approval-required";
  return MODES.filter(({ id }) =>
    (limit === "full-access" || id === "approval-required" || id === limit) &&
    (!provider.runtimeModes?.length || provider.runtimeModes.includes(id)));
}

export function modeFor(state, key) {
  return MODES.find(mode => mode.id === state.permissions[key]) ?? MODES[0];
}

export const settingsCommands = {
  promptCreate() {
    this.dialog = { action: "create", until: this.now() + 120_000 };
    return "新建项目 · 请在两分钟内手动输入或粘贴电脑上已有目录的绝对路径。\n例如 /Users/you/projects/demo 或 D:\\projects\\demo\n将登记并切换到该项目。说“取消”退出。";
  },

  offer(action, title, choices, extra = {}) {
    if (!choices.length) return "暂无可选项，请检查 T3 配置。";
    this.dialog = { action, choices, ...extra, until: this.now() + 120_000 };
    return [title, ...choices.map((item, i) => (i + 1) + ". " + item.label),
      "两分钟内说“选第一个”等，或说“取消”。"].join("\n");
  },

  async cmdEffort(arg = "", dialog = null) {
    dialog = dialog && dialog.action === "effort" ? dialog : null;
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
  },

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
  },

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
  },

  async handleControl(control, previous, meta) {
    const { action, index } = control;
    const dialog = previous?.until > this.now() ? previous : null;
    if (action === "stop") return this.cmdStop(undefined, meta);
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
      await this.setActiveProject(project);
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
  },
};
