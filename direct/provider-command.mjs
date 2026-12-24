import { enabledProviders } from "./project-commands.mjs";
import {
  splitFirstToken,
} from "./policy.mjs";

export const providerCommand = {
  async cmdProvider(arg) {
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
    if (!matches.length) matches = providers.filter(provider => String(provider.providerInstanceId).toLowerCase().startsWith(query));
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
    this.state.selection.modelSelection = selection;
    this.state.providerModels[provider.providerInstanceId] = modelId;
    await this.save();
    const label = `${provider.displayName ?? provider.providerInstanceId}（${provider.providerInstanceId}）· ${modelId}`;
    const record = this.currentRecord();
    if (record && (record.providerInstanceId !== selection.instanceId || record.model !== selection.model)) {
      return `当前 Provider：${label}（用于新会话）\n当前会话 ${record.code} 继续使用 ${record.providerInstanceId} / ${record.model}。`;
    }
    return `当前 Provider：${label}`;
  },
};
