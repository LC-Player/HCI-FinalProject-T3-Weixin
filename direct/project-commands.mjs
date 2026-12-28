import { focus } from "./interaction.mjs";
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
    !(provider.constraints ?? []).some(c => /disabled/i.test(String(c))));
}

const EMPTY = "T3 中还没有项目。说“新建项目”或发送 /project <本机目录路径> 登记并选择项目。";

function projectName(p) {
  return `${p.title}（${p.workspaceRoot}）`;
}

function listProjects(projects, title, format, hint) {
  if (!projects.length) return EMPTY;
  const lines = [title, ...projects.slice(0, 12).map(format)];
  if (projects.length > 12) lines.push(`…共 ${projects.length} 个项目`);
  return [...lines, hint].join("\n");
}

function projectByName(projects, raw) {
  const matches = findProjectsByAlias(projects, raw);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const list = matches.map(projectName).join("\n");
    throw new Error(`项目 ${raw} 匹配多个项目：\n${list}`);
  }
  throw missingProject(projects, raw);
}

function missingProject(projects, raw) {
  const available = projects.map(project => project.title).join("、") || "无";
  return new Error(`未找到项目 ${raw}。T3 已有项目：${available}。` +
    "发送 /project <本机目录路径> 可登记并选择项目。");
}

function registrationTitle(path) {
  return basenameOfPath(path) || path;
}

async function registeredProject(t3, workspaceRoot, added) {
  const refreshed = await t3.projectList();
  const project = findProjectByRoot(refreshed, workspaceRoot);
  if (project) return project;
  if (added.projectId) return t3.projectRead(added.projectId);
}

async function newFromPath(bridge, leading) {
  const resolved = resolve(leading.path);
  const info = await stat(resolved).catch(() => null);
  if (info?.isDirectory()) {
    const project = await bridge.ensureRegisteredProject(resolved);
    return { project, task: leading.rest };
  }
  checkMissingPath(bridge, leading, resolved);
}

function checkMissingPath(bridge, leading, resolved) {
  if (leading.rest && !bridge.state.activeProjectId) {
    throw new Error(`目录不存在：${resolved}`);
  }
}

function newFromAlias(projects, arg) {
  const { token, rest } = splitFirstToken(arg);
  const matches = findProjectsByAlias(projects, token);
  if (projects.length === 1 && !rest) {
    return { project: projects[0], task: arg };
  }
  return matchNewProject(matches, projects, rest, arg);
}

function matchNewProject(matches, projects, rest, arg) {
  if (matches.length === 1) return { project: matches[0], task: rest };
  if (projects.length === 1) return { project: projects[0], task: arg };
  return {};
}

async function newTarget(bridge, arg) {
  const leading = parseLeadingPath(arg);
  const target = leading && await newFromPath(bridge, leading);
  if (target) return target;
  return defaultTarget(bridge, arg);
}

async function defaultTarget(bridge, arg) {
  const id = bridge.state.activeProjectId;
  if (id) return { project: await bridge.getProjectById(id), task: arg };
  if (!arg) return {};
  return newFromAlias(await bridge.t3.projectList(), arg);
}

function savedModel(saved) {
  const instanceId = saved.instanceId ?? saved.provider ?? "default";
  return { instanceId, model: saved.model };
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
    focus(this.state);
  },

  async ensureRegisteredProject(workspaceRoot) {
    const projects = await this.t3.projectList();
    const existing = findProjectByRoot(projects, workspaceRoot);
    if (existing) return existing;
    const title = registrationTitle(workspaceRoot);
    const added = await this.submitRegistration(workspaceRoot, title);
    const project = await registeredProject(this.t3, workspaceRoot, added);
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
    return projectByName(await this.t3.projectList(), raw);
  },

  async noProjectPrompt() {
    return listProjects(
      await this.t3.projectList(),
      "请先选择项目：可直接说“选择项目”，再按编号选。", projectName,
      "发送 /project <名称或路径>，或在消息开头写明本机项目路径。",
    );
  },

  async showProjects() {
    const projects = await this.t3.projectList();
    const format = p => {
      const mark = p.id === this.state.activeProjectId ? "*" : "-";
      return `${mark} ${p.title} — ${p.workspaceRoot}`;
    };
    return listProjects(
      projects, `T3 项目（${projects.length}）：`, format,
      "发送 /project <名称或路径> 切换项目。",
    );
  },

  async cmdProject(arg) {
    if (!arg) return this.showProjects();
    const project = await this.resolveProjectInput(arg);
    await this.setActiveProject(project);
    const record = this.currentRecord();
    const title = `当前项目：${projectName(project)}\n`;
    if (!record) return title + "当前没有会话，发送任务内容或 /new <任务> 开始。";
    const status = statusLabel(record.status);
    return title + `当前会话：${record.code} · ${status} · ${record.title ?? ""}`;
  },

  async cmdNew(arg, meta) {
    const { project, task } = await newTarget(this, arg ?? "");
    if (!project) return this.noProjectPrompt();
    if (arg) await this.setActiveProject(project);
    return this.startOrPrompt(project, task, meta);
  },

  startOrPrompt(project, task, meta) {
    if (task.trim()) return this.launchThread(project, task, meta);
    focus(this.state, "new");
    return `当前项目：${projectName(project)}\n发送任务内容将开始新会话。`;
  },

  async resolveDefaultModel(project) {
    const detail = await this.t3.projectRead(project.id).catch(() => project);
    const saved = detail?.defaultModelSelection
      ?? project?.defaultModelSelection;
    if (saved?.model) return savedModel(saved);
    const capabilities = await this.t3.capabilities();
    const provider = enabledProviders(capabilities)[0];
    if (!provider) throw new Error("T3 没有可用的 Provider。");
    const instanceId = provider.providerInstanceId;
    return { instanceId, model: provider.models[0].id };
  },
};
