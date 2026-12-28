import { clearDialog, focus } from "./interaction.mjs";
import { isAbsolutePath, parseCommand, stripQuotes } from "./policy.mjs";
import { spokenControl } from "./voice.mjs";

function explicitCommand(text, dialog) {
  const command = parseCommand(text);
  // A Unix directory such as /tmp also matches the slash command syntax.
  if (dialog?.action === "create" && !command?.known) return null;
  return command;
}

function expired(bridge) {
  if (bridge.state.interaction.kind === "expired") {
    focus(bridge.state);
    return true;
  }
  if (!bridge.dialog) return false;
  return !(bridge.dialog.until > bridge.now());
}

function createProject(bridge, text, voice) {
  if (voice) return "路径不能使用语音，请手动输入或粘贴完整路径，或说“取消”。";
  const path = stripQuotes(text);
  if (!isAbsolutePath(path)) return "请发送电脑上已有目录的绝对路径，或说“取消”。";
  return bridge.cmdProject(path);
}

function dialogReply(bridge, dialog, { text, voice }) {
  if (dialog.action === "create") return createProject(bridge, text, voice);
  if (dialog.action === "effort") {
    clearDialog(bridge.state);
    const value = text.normalize("NFKC").replace(/[\s,。.!！?？]+/g, "");
    return bridge.cmdEffort(value, dialog);
  }
  return promptAgain(dialog);
}

function promptAgain(dialog) {
  if (dialog.choices) return "请说“选第一个”等，或说“取消”。";
  return `请说“确认${dialog.decision}”，或说“取消”。`;
}

function routeControl(bridge, intent) {
  const dialog = bridge.dialog;
  const control = spokenControl(intent.text);
  if (control) {
    clearDialog(bridge.state);
    return bridge.handleControl(control, dialog, intent);
  }
  if (dialog) return dialogReply(bridge, dialog, intent);
  return bridge.handlePlainMessage(intent.text, intent);
}

export const inputRouting = {
  routeIntent(intent) {
    if (!intent.text) {
      return "未收到可用文字。请用微信键盘语音输入，发送“菜单”查看说法。";
    }
    const command = explicitCommand(intent.text, this.dialog);
    if (command) return this.routeSlash(command, intent);
    return this.routeForeground(intent);
  },

  routeSlash(command, intent) {
    if (intent.voice) return "语音请使用中文说法，发送“菜单”查看。";
    clearDialog(this.state);
    if (this.state.interaction.kind === "expired") focus(this.state);
    return this.routeCommand(command, intent);
  },

  routeForeground(intent) {
    if (expired(this)) {
      clearDialog(this.state);
      return "输入已超时或已过期，没有有效列表或确认，请重新打开菜单或发起操作。";
    }
    if (this.state.interaction.kind === "question") {
      return this.handlePlainMessage(intent.text, intent);
    }
    return routeControl(this, intent);
  },
};
