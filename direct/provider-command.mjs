import { enabledProviders } from "./project-commands.mjs";
import { modelKey, withEffort } from "./settings-commands.mjs";
import {
  isTerminal,
  splitFirstToken,
} from "./policy.mjs";

export const providerCommand = {
  async cmdProvider(arg, strict = false) {
    strict = strict === true;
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
      const current = this.state.selection.modelSelection;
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
    let appliedToRecord = !record;
    if (record) {
      let updated;
      try {
        updated = await this.t3.configureThread(record.threadId, withEffort(selection, this.state.efforts[modelKey(selection)]));
      } catch (error) {
        if (!isTerminal(record.status)) throw error;
      }
      appliedToRecord = updated?.modelSelection?.instanceId === selection.instanceId &&
        updated?.modelSelection?.model === modelId;
      if (appliedToRecord) {
        record.providerInstanceId = selection.instanceId;
        record.model = modelId;
        record.runtimeMode = updated.runtimeMode ?? record.runtimeMode;
      } else if (!isTerminal(record.status)) {
        throw new Error("T3 尚未确认模型切换，请重新查看当前模型。");
      }
    }
    this.state.selection.modelSelection = selection;
    this.state.providerModels[provider.providerInstanceId] = modelId;
    await this.save();
    const label = `${provider.displayName ?? provider.providerInstanceId}（${provider.providerInstanceId}）· ${modelId}`;
    if (!record || appliedToRecord) {
      return record
        ? `会话 ${record.code} 已切换至 ${label}。新会话也将使用此模型。`
        : `当前 Provider：${label}`;
    }
    return `新会话将使用 ${label}。当前会话 ${record.code} 未切换模型，发送 /new 可创建新会话。`;
  },
};

