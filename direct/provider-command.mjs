import { enabledProviders } from "./project-commands.mjs";
import { modelKey, withEffort } from "./settings-commands.mjs";
import { isTerminal, splitFirstToken } from "./policy.mjs";

function providerName(provider) {
  return provider.displayName ?? provider.providerInstanceId;
}

function describeProvider(provider) {
  return `${providerName(provider)}（${provider.providerInstanceId}）`;
}

function listModels(provider) {
  const ids = provider.models.map(model => model.id);
  const shown = ids.slice(0, 6).join("、");
  const more = ids.length > 6 ? ` 等 ${ids.length} 个` : "";
  return `- ${describeProvider(provider)}：${shown}${more}`;
}

function providerList(providers, current) {
  const choice = current
    ? `当前选择：${current.instanceId} / ${current.model}`
    : "当前未选择；新会话使用项目默认模型，没有项目默认时使用首个可用模型。";
  return ["可用 Provider：", ...providers.map(listModels), choice].join("\n");
}

function matchProviders(providers, token, strict) {
  if (strict) return providers.filter(p => p.providerInstanceId === token);
  const query = token.toLowerCase();
  const id = p => String(p.providerInstanceId).toLowerCase();
  const exact = providers.filter(p =>
    id(p) === query || String(providerName(p)).toLowerCase() === query);
  if (exact.length) return exact;
  return providers.filter(p => id(p).startsWith(query));
}

function resolveProvider(providers, token, strict) {
  const matches = matchProviders(providers, token, strict);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const ids = matches.map(p => p.providerInstanceId).join("、");
    throw new Error(`Provider ${token} 匹配多个：${ids}`);
  }
  const choices = providers.map(describeProvider).join("、");
  throw new Error(`未找到 Provider ${token}。可选：${choices}`);
}

function partialModel(provider, text, wanted) {
  const ids = provider.models.map(model => model.id);
  const matches = ids.filter(id => id.toLowerCase().includes(wanted));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(`模型 ${text} 匹配多个：${matches.join("、")}`);
  }
  const name = provider.displayName;
  throw new Error(`Provider ${name} 没有模型 ${text}。可选：${ids.join("、")}`);
}

function namedModel(provider, text, strict) {
  const wanted = text.trim().toLowerCase();
  const exact = provider.models.find(m => m.id.toLowerCase() === wanted);
  if (exact) return exact.id;
  if (strict) throw new Error("模型列表已变化，请重新设置模型。");
  return partialModel(provider, text, wanted);
}

function defaultModel(models, remembered) {
  return models.find(m => m.id === remembered)?.id ?? models[0].id;
}

function selectModel(provider, text, strict, state) {
  const instanceId = provider.providerInstanceId;
  const model = text
    ? namedModel(provider, text, strict)
    : defaultModel(provider.models, state.providerModels[instanceId]);
  if (!model) throw new Error(`Provider ${provider.displayName} 没有可用模型。`);
  return { instanceId, model };
}

async function terminalAfterFailure(t3, threadId) {
  // The monitor may not have seen the latest run yet.
  const { thread } = await t3.readThread({
    threadId, view: "activity", limit: 1, maxCharsPerItem: 1000,
  });
  return isTerminal(thread?.status);
}

function requireConfirmation(actual, selection) {
  if (actual?.instanceId !== selection.instanceId ||
      actual?.model !== selection.model) {
    throw new Error("T3 尚未确认模型切换，请重新查看当前模型。");
  }
}

async function configure(t3, threadId, selection) {
  try {
    const updated = await t3.configureThread(threadId, selection);
    requireConfirmation(updated?.modelSelection, selection);
    return updated;
  } catch (error) {
    const ended = await terminalAfterFailure(t3, threadId).catch(() => false);
    if (!ended) throw error;
    return null;
  }
}

function updateRecord(record, selection, updated) {
  record.providerInstanceId = selection.instanceId;
  record.model = selection.model;
  record.runtimeMode = updated.runtimeMode ?? record.runtimeMode;
}

async function applyProvider(bridge, record, selection) {
  if (!record) return false;
  const effort = bridge.state.efforts[modelKey(selection)];
  const requested = withEffort(selection, effort);
  const updated = await configure(bridge.t3, record.threadId, requested);
  if (!updated) return false;
  updateRecord(record, selection, updated);
  return true;
}

function reply(record, applied, label) {
  if (!record) return `当前 Provider：${label}`;
  if (applied) {
    return `会话 ${record.code} 已切换至 ${label}。新会话也将使用此模型。`;
  }
  return `新会话将使用 ${label}。当前会话 ${record.code} 未切换模型，` +
    "发送 /new 可创建新会话。";
}

export const providerCommand = {
  async cmdProvider(arg, strict = false) {
    strict = strict === true;
    const providers = enabledProviders(await this.t3.capabilities());
    if (!providers.length) return "T3 当前没有可用的 Provider。";
    const current = this.state.selection.modelSelection;
    if (!arg) return providerList(providers, current);

    const { token, rest } = splitFirstToken(arg);
    const provider = resolveProvider(providers, token, strict);
    const selection = selectModel(provider, rest, strict, this.state);
    const record = this.currentRecord();
    const applied = await applyProvider(this, record, selection);
    this.state.selection.modelSelection = selection;
    this.state.providerModels[selection.instanceId] = selection.model;
    await this.save();
    const label = `${describeProvider(provider)}· ${selection.model}`;
    return reply(record, applied, label);
  },
};
