import { enabledProviders } from "./project-commands.mjs";

export const MENU = [
  "可以直接说或发文字",
  "① 选择项目，或说“新建项目”登记目录",
  "② 设置模型（先选服务商）",
  "③ 新建会话，然后说出任务",
  "④ 收到审批后说“批准第一项”或“拒绝第一项”，核对后再确认。",
  "⑤ 设置工具调用权限",
  "⑥ 终止当前会话（保留历史）",
  "⑦ 设置思考量，或说“设置思考量为高”",
].join("\n");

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
  const options = { ...selection.options, [setting.id]: setting.value };
  return { ...selection, options };
}

function supportsMode(provider, id) {
  return !provider.runtimeModes?.length || provider.runtimeModes.includes(id);
}

export function allowedModes(capabilities, instanceId) {
  const provider = enabledProviders(capabilities)
    .find(p => p.providerInstanceId === instanceId);
  if (!provider) return [];
  const limit = capabilities.runtimeMode ?? "approval-required";
  return MODES.filter(({ id }) =>
    limit === "full-access" || id === "approval-required" || id === limit
  ).filter(({ id }) => supportsMode(provider, id));
}

export function modeFor(state, key) {
  return MODES.find(mode => mode.id === state.permissions[key]) ?? MODES[0];
}

async function selectedModel(bridge, record) {
  if (record) {
    const live = await bridge.t3.configureThread(record.threadId);
    return live.modelSelection;
  }
  const { selection, activeProjectId } = bridge.state;
  if (selection.modelSelection) return selection.modelSelection;
  return projectModel(bridge, activeProjectId);
}

async function projectModel(bridge, id) {
  if (!id) return null;
  return bridge.resolveDefaultModel(await bridge.getProjectById(id));
}

function effortOption(caps, selection) {
  const provider = enabledProviders(caps)
    .find(p => p.providerInstanceId === selection.instanceId);
  const model = provider?.models.find(m => m.id === selection.model);
  const names = ["reasoningEffort", "effort", "thought_level"];
  return model?.options?.find(o => names.includes(o.id));
}

function matchesDialog(dialog, { key, threadId, option }) {
  return dialog.threadId === threadId &&
    dialog.key === key && dialog.optionId === option.id;
}

function effortChoice(id) {
  const label = EFFORT_LABELS.get(id);
  return { id, label: label ? `${label}（${id}）` : id };
}

function effortValue(input, option) {
  if (["默认", "default"].includes(input)) return option.default;
  return input === "中等" ? "中" : input;
}

function effortScope(record, selection) {
  return `${record ? "会话 " + record.code : "新会话"} · ${selection.model}`;
}

function currentEffort(selection, option) {
  return selection.options?.[option.id] ?? option.default;
}

function offerEffort(bridge, context, choices, input) {
  const { key, threadId, option, scope, selection } = context;
  const model = threadId
    ? selection : withEffort(selection, bridge.state.efforts[key]);
  const current = currentEffort(model, option);
  const label = choices.find(c => c.id === current)?.label ?? "模型默认";
  const hint = input ? "该模型不支持此档位。\n" : "";
  const title = `${hint}${scope} · 当前思考量：${label}\n可直接回复档位名称。`;
  return bridge.offer("effort", title, choices, {
    key, threadId, optionId: option.id,
  });
}

function matchesModel(model, key) {
  return model && modelKey(model) === key;
}

async function applyEffort(bridge, context, setting) {
  const { selection, threadId, option, key } = context;
  const model = withEffort(selection, setting);
  const updated = await bridge.t3.configureThread(threadId, model);
  const actual = updated.modelSelection;
  if (!matchesModel(actual, key) ||
      currentEffort(actual, option) !== setting.value) {
    throw new Error("T3 尚未确认思考量，请重新查看。");
  }
}

async function saveEffort(bridge, context, choice) {
  const { key, option, threadId, scope } = context;
  const setting = { id: option.id, value: choice.id };
  if (threadId) await applyEffort(bridge, context, setting);
  bridge.state.efforts[key] = setting;
  return `${scope} · 思考量已设为${choice.label}。使用该服务商和模型的新会话也会沿用。`;
}

function setEffort(bridge, context, input, dialog) {
  const choices = context.option.values.map(effortChoice);
  const value = effortValue(input, context.option);
  const choice = choices.find(c =>
    c.id === value || (value && EFFORT_LABELS.get(c.id) === value));
  if (choice) return saveEffort(bridge, context, choice);
  if (!dialog) return offerEffort(bridge, context, choices, input);
  bridge.dialog = dialog;
  return "请选择列表中的档位，或说“取消”。";
}

function validateEffort(bridge, context, arg, previous) {
  const dialog = previous?.action === "effort" ? previous : null;
  return resolveEffort(bridge, context, arg, dialog);
}

function resolveEffort(bridge, context, arg, dialog) {
  if (dialog && !matchesDialog(dialog, context)) {
    return "会话或模型已变化，请重新设置思考量。";
  }
  return setEffort(bridge, context, arg.trim().toLowerCase(), dialog);
}

function modeLabel(id) {
  return MODES.find(m => m.id === id)?.label ?? id;
}

function liveThread(bridge, record) {
  if (record) return bridge.t3.configureThread(record.threadId);
}

function permissionModel(bridge, live, project) {
  return live?.modelSelection ?? bridge.state.selection.modelSelection
    ?? bridge.resolveDefaultModel(project);
}

function permissionHint(capabilities) {
  return capabilities.runtimeMode === "approval-required"
    ? "微信端仅支持需要审批。完全访问请在 T3 桌面端使用。" : "请选择：";
}

function permissionMenu(bridge, context, choices, capabilities) {
  const { project, record, live, instanceId } = context;
  const key = JSON.stringify([project.id, instanceId]);
  const threadId = record?.threadId ?? null;
  const target = record ? "会话 " + record.code : "新会话";
  const scope = [project.title, instanceId, target].join(" · ");
  const hint = permissionHint(capabilities);
  const current = live
    ? modeLabel(live.runtimeMode) : modeFor(bridge.state, key).label;
  const title = `${scope} · 当前权限：${current}\n${hint}`;
  return bridge.offer("permissions", title, choices, { key, scope, threadId });
}

async function applyPermission(t3, record, key, mode) {
  const { threadId, projectId } = record;
  const live = await t3.configureThread(threadId);
  if (JSON.stringify([projectId, live.modelSelection.instanceId]) !== key) {
    throw new Error("服务商已切换，请重新设置权限。");
  }
  if (live.runtimeMode !== mode.id) {
    await t3.setRuntimeMode(threadId, mode.id);
    await checkPermission(t3, threadId, mode);
  }
  record.runtimeMode = mode.id;
}

async function checkPermission(t3, threadId, mode) {
  const updated = await t3.configureThread(threadId);
  if (updated.runtimeMode !== mode.id) {
    throw new Error("T3 尚未确认新权限，请重新查看权限。");
  }
}

async function validatePermission(bridge, key, mode) {
  const [projectId, instanceId] = JSON.parse(key);
  const allowed = allowedModes(await bridge.t3.capabilities(), instanceId);
  if (projectId !== bridge.state.activeProjectId ||
      !allowed.some(item => item.id === mode.id)) {
    throw new Error("当前项目或微信授权已变化，请重新设置权限。");
  }
}

export const settingsCommands = {
  promptCreate() {
    this.dialog = { action: "create", until: this.now() + 120_000 };
    return "新建项目 · 请在两分钟内手动输入或粘贴电脑上已有目录的绝对路径。\n" +
      "例如 /Users/you/projects/demo 或 D:\\projects\\demo\n" +
      "将登记并切换到该项目。说“取消”退出。";
  },

  offer(action, title, choices, extra = {}) {
    if (!choices.length) return "暂无可选项，请检查 T3 配置。";
    this.dialog = { action, choices, ...extra, until: this.now() + 120_000 };
    return [title, ...choices.map((item, i) => (i + 1) + ". " + item.label),
      "两分钟内说“选第一个”等，或说“取消”。"].join("\n");
  },

  async cmdEffort(arg = "", dialog = null) {
    const record = this.currentRecord();
    const threadId = record?.threadId ?? null;
    const selection = await selectedModel(this, record);
    if (!selection) return "请先说“设置模型”，再设置思考量。";
    const key = modelKey(selection);
    const option = effortOption(await this.t3.capabilities(), selection);
    if (!option?.values?.length) return `${selection.model} 当前没有可配置的思考量档位。`;
    const scope = effortScope(record, selection);
    const context = { record, threadId, selection, key, option, scope };
    return validateEffort(this, context, arg, dialog);
  },

  async offerPermissions() {
    if (!this.state.activeProjectId) return "请先说“选择项目”，选好后再说“设置工具调用权限”。";
    const project = await this.getProjectById(this.state.activeProjectId);
    const record = this.currentRecord();
    const live = await liveThread(this, record);
    const selection = await permissionModel(this, live, project);
    const { instanceId } = selection;
    const capabilities = await this.t3.capabilities();
    const choices = allowedModes(capabilities, instanceId);
    if (!choices.length) return "当前服务商没有微信可用的权限，请先说“设置模型”。";
    const context = { project, record, live, instanceId };
    return permissionMenu(this, context, choices, capabilities);
  },

  async savePermission({ key, scope, threadId }, mode) {
    const record = this.currentRecord();
    await validatePermission(this, key, mode);
    if ((record?.threadId ?? null) !== threadId) {
      throw new Error("会话已切换，请重新设置权限。");
    }
    if (record) await applyPermission(this.t3, record, key, mode);
    this.state.permissions[key] = mode.id;
    return `${scope} · 已设置“${mode.label}”。已保存为该项目和服务商的新会话默认权限。`;
  },
};
