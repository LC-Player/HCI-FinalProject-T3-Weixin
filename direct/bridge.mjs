import { Outbox } from "./outbox.mjs";
import { Recovery, RecoveryPending } from "./recovery.mjs";
import { StateStore, StateWriteError } from "./state-store.mjs";
import {
  inboundMessageId, isAbsolutePath, parseCommand, stripQuotes, textOfWeixin,
} from "./policy.mjs";
import { spokenControl } from "./voice.mjs";
import { MENU, settingsCommands } from "./settings-commands.mjs";

export { createEmptyState, normalizeState } from "./state.mjs";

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

import { controlCommands } from "./control-commands.mjs";
import { workspaceCommands } from "./workspace-commands.mjs";
import { pendingRequests } from "./pending-requests.mjs";
import { projectCommands } from "./project-commands.mjs";
import { providerCommand } from "./provider-command.mjs";
import { taskCommands } from "./task-commands.mjs";
import { terminalNotice } from "./terminal-notice.mjs";
import { threadCommands } from "./thread-commands.mjs";
import { threadMonitor } from "./thread-monitor.mjs";
import { webMessageSync } from "./web-message-sync.mjs";

const routedCommands = {
  create: "promptCreate",
  project: "cmdProject",
  new: "cmdNew",
  threads: "cmdThreads",
  use: "cmdUse",
  provider: "cmdProvider",
  status: "statusWithRecovery",
  approve: "cmdApprove",
  reject: "cmdReject",
  effort: "cmdEffort",
  permissions: "offerPermissions",
  stop: "cmdStop",
  changes: "cmdChanges",
  diff: "cmdDiff",
};

const finalizers = {
  launch: "completeLaunch",
  send: "completeSend",
  stop: "completeStop",
};

function hasExtendedIdentity(intent, t3) {
  const identity = intent.plan?.step?.identity;
  if (identity?.mode !== "extended") return false;
  return t3.canReplayMutation(identity);
}

function readyToRecover(intent, now, t3) {
  if ((intent.retryAt ?? 0) > now) return false;
  if (!intent.unknown) return true;
  return hasExtendedIdentity(intent, t3);
}

function unknownNotice(intent) {
  const { plan, id } = intent;
  const { kind, args } = plan.operations[plan.index];
  const target = args.threadId ?? args.projectId ?? args.root;
  const request = args.clientRequestId ?? args.requestId ?? `wx-${id}`;
  const suffix = target ? ` (${target})` : "";
  return `T3 ${kind} ${request}${suffix}。请在 T3 核实此操作的结果。`;
}

// 语音输入、超时或授权上限的失败需要面向手机的提示，不能只回显原始错误。
function intentErrorText(error) {
  if (/above this caller.s .* limit/i.test(error.message)) {
    return "当前会话权限超过微信端的授权上限。请说“设置工具调用权限”，选“需要审批”后重发消息。如需保留完全访问，请在 T3 桌面端操作。";
  }
  return `操作失败：${error.message}`;
}

export class Bridge {
  constructor({
    t3, workspace, state, save, send, ownerId,
    log = console, now = Date.now, independentDelivery = false,
  }) {
    Object.assign(this, { t3, workspace, state, ownerId, log, now });
    this.store = new StateStore(state, save);
    this.outbox = new Outbox(this.store, send, log, independentDelivery);
    this.recovery = new Recovery(t3, () => this.save());
    this.webPollAfter = new Map();
    this.dialog = null;
    this.independentDelivery = independentDelivery;
  }

  save() {
    return this.store.save();
  }

  async handleMessage(message) {
    const accepted = await this.store.run(() => this.acceptMessage(message));
    await this.deliverIfInline();
    return accepted;
  }

  async acceptMessage(message) {
    const id = inboundMessageId(
      message, this.ownerId, new Set(this.state.seen),
    );
    if (!id) return false;
    const key = `wx-${id}`;
    const existing = this.state.inbox[key];
    if (existing) return await this.handleRedelivery(key, existing);
    const intent = await this.saveInbound(key, id, message);
    await this.processIntent(key, intent);
    return true;
  }

  async saveInbound(key, id, message) {
    const intent = {
      id,
      text: textOfWeixin(message),
      voice: message.item_list?.some(item => item.type === 3) ?? false,
    };
    this.state.inbox[key] = intent;
    if (message.context_token) this.state.contextToken = message.context_token;
    await this.save();
    return intent;
  }

  async handleRedelivery(key, intent) {
    if (readyToRecover(intent, this.now(), this.t3)) {
      await this.processIntent(key, intent);
    }
    return false;
  }

  async advanceCursor(cursor) {
    if (!cursor) return;
    await this.store.run(async () => {
      this.state.cursor = typeof cursor === "string"
        ? cursor : JSON.stringify(cursor);
      await this.save();
    });
  }

  async processIntent(key, intent) {
    this.intent = intent;
    try {
      try {
        const reply = intent.plan
          ? await this.resumePlan(intent)
          : await this.routeIntent(intent);
        await this.finishIntent(key, intent, reply);
      } catch (error) {
        await this.handleIntentError(key, intent, error);
      }
    } finally {
      this.intent = null;
    }
  }

  async handleIntentError(key, intent, error) {
    if (error instanceof StateWriteError) throw error;
    if (error instanceof RecoveryPending) {
      await this.deferIntent(intent);
      return;
    }
    await this.finishIntent(key, intent, intentErrorText(error));
  }

  async deferIntent(intent) {
    const identity = intent.plan.step.identity;
    if (this.t3.canReplayMutation?.(identity)) {
      intent.retryAt = this.now() + 3_000;
    } else if (!intent.unknown) {
      intent.unknown = true;
      this.outbox.enqueue(unknownNotice(intent));
    }
    await this.save();
  }

  async finishIntent(key, intent, reply) {
    this.outbox.enqueue(reply);
    delete this.state.inbox[key];
    this.state.seen = [...this.state.seen, intent.id].slice(-10_000);
    await this.save();
  }

  async recoverPending() {
    await this.store.run(() => this.resumePending());
    await this.deliverIfInline();
  }

  async resumePending() {
    const now = this.now();
    for (const [key, intent] of Object.entries(this.state.inbox)) {
      if (readyToRecover(intent, now, this.t3)) {
        await this.processIntent(key, intent);
      }
    }
  }

  async statusWithRecovery() {
    const unknown = Object.values(this.state.inbox)
      .filter(intent => intent.unknown)
      .map(unknownNotice);
    if (!unknown.length) return await this.cmdStatus();
    const current = await this.currentRecoveryStatus();
    return [current, ...unknown].filter(Boolean).join("\n");
  }

  async currentRecoveryStatus() {
    if (!this.currentRecord()) return "";
    return await this.cmdStatus().catch(error => error.message);
  }

  async submitRegistration(root, title) {
    const previous = this.intent.registration;
    if (previous?.root === root) return previous.result;
    await this.recovery.submit(this.intent, {
      purpose: "register",
      operations: [{ kind: "register", args: { root, title } }],
    });
    return await this.finishRegistration(this.intent);
  }

  async finishRegistration(intent) {
    const { result, operations } = intent.plan;
    intent.registration = { root: operations[0].args.root, result };
    delete intent.plan;
    await this.save();
    return result;
  }

  async runPlan(purpose, operations, context) {
    await this.recovery.submit(this.intent, { purpose, operations, context });
    return await this.completePlan(this.intent.plan);
  }

  async resumePlan(intent) {
    await this.recovery.resume(intent);
    if (intent.plan.purpose === "register") {
      await this.finishRegistration(intent);
      return await this.routeIntent(intent);
    }
    return await this.completePlan(intent.plan);
  }

  async completePlan(plan) {
    if (plan.result?.rejected) return "T3 已拒绝此操作。";
    const finalize = finalizers[plan.purpose];
    return finalize ? await this[finalize](plan) : plan.context.reply;
  }

  async routeIntent(intent) {
    if (!intent.text) {
      return "未收到可用文字。请用微信键盘语音输入，发送“菜单”查看说法。";
    }
    return await this.routeText(intent.text, intent);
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
      if (!isAbsolutePath(path)) return "请发送电脑上已有目录的绝对路径，或说“取消”。";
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
    return await this.routeCommand(command, meta);
  }

  async routeCommand(command, meta) {
    if (!command.known) return `未知命令 /${command.name}。\n${HELP_TEXT}`;
    const handler = routedCommands[command.name];
    if (!handler) return HELP_TEXT;
    return await this[handler](command.arg, meta);
  }

  flushNotifications() {
    return this.outbox.flush();
  }

  async deliverIfInline() {
    if (!this.independentDelivery) await this.flushNotifications();
  }
}

Object.assign(
  Bridge.prototype, projectCommands, providerCommand, taskCommands,
  threadCommands, pendingRequests, controlCommands, workspaceCommands,
  settingsCommands, threadMonitor, terminalNotice, webMessageSync,
);
