import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  basenameOfPath,
  findProjectByRoot,
  findProjectsByAlias,
  isAbsolutePath,
  parseLeadingPath,
  splitFirstToken,
  statusLabel,
  stripQuotes,
} from "./policy.mjs";

export function enabledProviders(capabilities) {
  return (capabilities?.providers ?? []).filter(provider =>
    (provider.models?.length ?? 0) > 0 &&
    !(provider.constraints ?? []).some(constraint => /disabled/i.test(String(constraint))));
}

export const projectCommands = {
  async getProjectById(projectId) {
    const projects = await this.t3.projectList();
    const project = projects.find(item => item.id === projectId);
    if (!project) throw new Error(`T3 中未找到项目 ${projectId}`);
    return project;
  },

  async setActiveProject(project) {
    const threadId = this.state.activeThreadByProject[project.id];
    await this.checkpointWebThread(threadId);
    this.state.activeProjectId = project.id;
    this.state.pendingNew = false;
  },

  async ensureRegisteredProject(workspaceRoot) {
    const projects = await this.t3.projectList();
    const existing = findProjectByRoot(projects, workspaceRoot);
    if (existing) return existing;
    const title = basenameOfPath(workspaceRoot) || workspaceRoot;
    const added = await this.submitRegistration(workspaceRoot, title);
    const refreshed = await this.t3.projectList();
    const project = findProjectByRoot(refreshed, workspaceRoot) ?? (added.projectId ? await this.t3.projectRead(added.projectId) : null);
    if (!project) throw new Error(`T3 未能登记项目：${added.output}`);
    return project;
  },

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
  },

  async noProjectPrompt() {
    const projects = await this.t3.projectList();
    if (!projects.length) return "T3 中还没有项目。说“新建项目”或发送 /project <本机目录路径> 登记并选择项目。";
    const lines = ["请先选择项目：可直接说“选择项目”，再按编号选。"];
    for (const project of projects.slice(0, 12)) lines.push(`- ${project.title}（${project.workspaceRoot}）`);
    if (projects.length > 12) lines.push(`…共 ${projects.length} 个项目`);
    lines.push("发送 /project <名称或路径>，或在消息开头写明本机项目路径。");
    return lines.join("\n");
  },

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
    await this.setActiveProject(project);
    await this.save();
    const record = this.currentRecord();
    if (record) {
      return `当前项目：${project.title}（${project.workspaceRoot}）\n当前会话：${record.code} · ${statusLabel(record.status)} · ${record.title ?? ""}`;
    }
    return `当前项目：${project.title}（${project.workspaceRoot}）\n当前没有会话，发送任务内容或 /new <任务> 开始。`;
  },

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
    await this.setActiveProject(project);
    if (!task.trim()) {
      this.state.pendingNew = true;
      await this.save();
      return `当前项目：${project.title}（${project.workspaceRoot}）\n发送任务内容将开始新会话。`;
    }
    return await this.launchThread(project, task, meta);
  },

  async resolveDefaultModel(project) {
    const detail = await this.t3.projectRead(project.id).catch(() => project);
    const saved = detail?.defaultModelSelection ?? project?.defaultModelSelection;
    if (saved?.model) return { instanceId: saved.instanceId ?? saved.provider ?? "default", model: saved.model };
    const capabilities = await this.t3.capabilities();
    const provider = enabledProviders(capabilities)[0];
    if (!provider) throw new Error("T3 没有可用的 Provider。");
    return { instanceId: provider.providerInstanceId, model: provider.models[0].id };
  },
};
