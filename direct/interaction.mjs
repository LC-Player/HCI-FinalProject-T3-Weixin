import { randomUUID } from "node:crypto";

function selection(state) {
  const projectId = state.activeProjectId;
  const threadId = state.activeThreadByProject[projectId] ?? null;
  return { projectId, threadId };
}

function install(state, interaction) {
  state.interaction = interaction;
  state.pendingNew = interaction.kind === "new";
  return interaction;
}

export function focus(state, kind = "normal", extra = {}) {
  state.replyConflict = null;
  const version = (state.interaction?.version ?? -1) + 1;
  return install(state, {
    ...selection(state), key: null, dialog: null, ...extra, kind, version,
  });
}

export function getDialog(state) {
  const current = state.interaction;
  return current.kind === "dialog" ? current.dialog : null;
}

export function retainGuards(state, version) {
  state.outbox.forEach(({ review }) => {
    if (review?.conflict && review.version === version) {
      review.version = state.interaction.version;
    }
  });
}

function dialogFocus(state, kind, extra) {
  const { replyConflict, interaction } = state;
  focus(state, kind, extra);
  state.replyConflict = replyConflict;
  retainGuards(state, interaction.version);
}

export function clearDialog(state) {
  if (!getDialog(state)) return;
  const { previous } = state.interaction;
  dialogFocus(state, previous?.kind, previous);
}

export function setDialog(state, dialog) {
  if (!dialog) return clearDialog(state);
  const previous = state.interaction.previous ?? state.interaction;
  dialogFocus(state, "dialog", { dialog, previous });
}

function delivered(record) {
  const { questionKey, approvalKey } = record;
  if (questionKey && questionKey === record.deliveredQuestionKey) {
    return { kind: "question", key: questionKey };
  }
  return deliveredApproval(record, approvalKey);
}

function deliveredApproval(record, key) {
  if (key && key === record.deliveredApprovalKey) {
    return { kind: "approval", key };
  }
  return {};
}

function legacyRequest(state) {
  const { threadId, projectId } = selection(state);
  const record = state.threads[threadId];
  if (!record || record.projectId !== projectId) return {};
  return delivered(record);
}

function legacyFocus(state, raw) {
  if (state.pendingNew) return { kind: "new" };
  if (raw.dialog) return { kind: "expired" };
  return legacyRequest(state);
}

function notifyUpgrade(state) {
  if (!state.contextToken && !state.seen.length) return;
  state.outbox.push({
    id: randomUUID(),
    text: "网关已升级。旧版菜单和确认无法恢复，如需继续请重新打开。",
  });
}

export function initInteraction(state, raw) {
  state.replyConflict = raw.replyConflict ?? null;
  if (raw.interaction) return install(state, raw.interaction);
  const migrated = legacyFocus(state, raw);
  notifyUpgrade(state);
  return install(state, {
    ...selection(state), version: 0, kind: "normal", key: null,
    dialog: null, ...migrated,
  });
}
