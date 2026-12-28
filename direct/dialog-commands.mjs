import {
  approvalKey, requirePromptDelivery, requireReplyThread,
} from "./pending-requests.mjs";
import { enabledProviders } from "./project-commands.mjs";
import { focus } from "./interaction.mjs";
import { MENU } from "./settings-commands.mjs";

function cancel(bridge, dialog) {
  if (!dialog && bridge.state.interaction.kind === "new") {
    focus(bridge.state);
  }
  return "已退出选择或确认。正在运行的任务不受影响。";
}

async function offerProject(bridge, { action, task }) {
  const projects = await bridge.t3.projectList();
  if (!projects.length) return bridge.noProjectPrompt();
  const choices = projects.map(p => ({
    id: p.id, label: p.title + " · " + p.workspaceRoot,
  }));
  return bridge.offer("project", "选择项目", choices, {
    start: action === "new", task,
  });
}

async function offerProvider(bridge) {
  const providers = enabledProviders(await bridge.t3.capabilities());
  const choices = providers.map(p => ({
    id: p.providerInstanceId,
    label: (p.displayName ?? "") + " · " + p.providerInstanceId,
    models: p.models.map(m => ({ id: m.id, label: m.id })),
  }));
  return bridge.offer("provider", "选择服务商", choices);
}

function choosePermission(bridge, choice, dialog) {
  if (choice.id === "approval-required") {
    return bridge.savePermission(dialog, choice);
  }
  const { key, scope, threadId } = dialog;
  bridge.dialog = {
    action: "confirmMode", mode: choice, decision: choice.label,
    key, scope, threadId, until: bridge.now() + 60_000,
  };
  const prompt = permissionPrompt(choice, scope, threadId);
  return bridge.outbox.enqueuePrompt(prompt);
}

function permissionPrompt(choice, scope, threadId) {
  const risk = choice.id === "auto-accept-edits"
    ? "文件编辑可能无需审批。" : "可能无需审批就能修改文件或执行命令。";
  const effect = threadId
    ? "将立即修改当前会话，并保存为新会话默认权限。" : "将保存为新会话默认权限。";
  return `${scope} · ${choice.label}\n${risk}${effect}\n` +
    `一分钟内说“确认${choice.label}”，或说“取消”。`;
}

function confirmMode(bridge, { label }, dialog) {
  if (dialog?.action !== "confirmMode" || dialog.mode.label !== label) {
    return "确认无效或已过期，请重新设置工具调用权限。";
  }
  requirePromptDelivery(bridge, dialog);
  return bridge.savePermission(dialog, dialog.mode);
}

async function chooseProject(bridge, choice, dialog, meta) {
  const project = await bridge.getProjectById(choice.id);
  await bridge.setActiveProject(project);
  if (dialog.start) return bridge.cmdNew(dialog.task, meta);
  return "当前项目：" + project.title + "。说“设置模型”或“新建会话”。";
}

const choices = {
  permissions: choosePermission,
  project: chooseProject,
  effort: (b, choice, dialog) => b.cmdEffort(choice.id, dialog),
  provider: (b, choice) => b.offer(
    "model", choice.label + " · 选择模型", choice.models,
    { provider: choice.id },
  ),
  model: (b, choice, dialog) => b.cmdProvider(
    dialog.provider + " " + choice.id, true,
  ),
};

function choose(bridge, { index }, dialog, meta) {
  if (!dialog?.choices) return "没有有效列表，请说“选择项目”或“设置模型”。";
  const choice = dialog.choices[index - 1];
  if (!choice) {
    bridge.dialog = dialog;
    return "请说“选第一个”等，编号范围为 1 到 " + dialog.choices.length + "。";
  }
  return choices[dialog.action](bridge, choice, dialog, meta);
}

function sameDecision(dialog, decision) {
  return dialog?.action === "approval" && dialog.decision === decision;
}

function confirm(bridge, { decision }, dialog) {
  if (!sameDecision(dialog, decision) ||
      dialog.threadId !== bridge.currentRecord()?.threadId) {
    return "确认无效或已过期，请重新选择审批项。";
  }
  return submitDecision(bridge, dialog);
}

function submitDecision(bridge, dialog) {
  return dialog.decision === "批准"
    ? bridge.cmdApprove("", dialog) : bridge.cmdReject("", dialog);
}

function selectApproval(approvals, index) {
  const number = index ?? (approvals.length === 1 ? 1 : 0);
  return approvals[number - 1];
}

async function offerApproval(bridge, { action, index }) {
  requireReplyThread(bridge);
  const record = bridge.requireCurrentThread();
  return findApproval(bridge, record, action, index);
}

async function findApproval(bridge, record, action, index) {
  const approvals = await bridge.pendingApprovals(record);
  if (!approvals.length) return "当前会话没有待审批项。";
  const target = selectApproval(approvals, index);
  if (!target) {
    const list = approvals.map((a, i) => (i + 1) + ". " + a.description);
    return "请指定编号，例如“批准第一项”。\n" + list.join("\n");
  }
  return reviewApproval(bridge, record, target, action);
}

function reviewApproval(bridge, record, target, decision) {
  if (!target.requestId) return "无法识别审批编号，请稍后重试。";
  bridge.dialog = {
    action: "approval", decision, threadId: record.threadId,
    id: target.requestId, key: approvalKey([target]),
    until: bridge.now() + 60_000,
  };
  const prompt = `会话 ${record.code} · 待${decision}\n${target.description}\n` +
    `一分钟内说“确认${decision}”，或说“取消”。`;
  return bridge.outbox.enqueuePrompt(prompt);
}

const controls = {
  choose, confirm, confirmMode,
  cancel: (b, _, dialog) => cancel(b, dialog),
  menu: () => MENU,
  stop: (b, _control, _dialog, meta) => b.cmdStop(undefined, meta),
  effort: (b, control) => b.cmdEffort(control.value),
  permissions: b => b.offerPermissions(),
  create: b => b.promptCreate(),
  project: offerProject,
  provider: offerProvider,
  new: (b, control, _, meta) => b.state.activeProjectId
    ? b.cmdNew(control.task, meta) : offerProject(b, control),
  批准: offerApproval,
  拒绝: offerApproval,
};

export const dialogCommands = {
  handleControl(control, dialog, meta) {
    if (this.state.interaction.kind === "new" &&
        ["批准", "拒绝"].includes(control.action)) {
      return "正在等待新任务。请先用 /use 切换会话，再用 /status 核对。";
    }
    return controls[control.action](this, control, dialog, meta);
  },
};
