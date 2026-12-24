import { isAbsolute, relative, resolve } from "node:path";
import {
  changedSinceBaseline,
  formatChangeLine,
  previewLine,
  splitFirstToken,
  splitMessage,
  stripQuotes,
  truncateMiddle,
  isAbsolutePath,
} from "./policy.mjs";

export const workspaceCommands = {
  async workspaceTarget() {
    const record = this.currentRecord();
    if (record) {
      if (record.projectPath) return { project: { id: record.projectId, title: record.projectTitle, workspaceRoot: record.projectPath }, root: record.projectPath };
      const project = await this.getProjectById(record.projectId);
      return { project, root: project.workspaceRoot };
    }
    if (this.state.activeProjectId) {
      const project = await this.getProjectById(this.state.activeProjectId);
      return { project, root: project.workspaceRoot };
    }
    throw new Error("当前没有会话或已选项目。");
  },

  async cmdChanges(arg) {
    const { project, root } = await this.workspaceTarget();
    let result;
    try {
      result = await this.workspace.changes(root);
    } catch (error) {
      return `无法读取工作区改动：${error.message}`;
    }
    const files = result.files;
    const record = this.currentRecord();
    const showAll = String(arg ?? "").trim().toLowerCase() === "all" || !Array.isArray(record?.baselineChanges);
    if (showAll) {
      this.state.lastChanges = { projectId: project.id, root, files: files.map(file => file.path) };
      await this.save();
      if (!files.length) return `项目 ${project.title} 工作区没有未提交改动。`;
      const lines = [`项目 ${project.title} 工作区改动（${files.length} 个文件）：`];
      files.slice(0, 20).forEach((file, index) => lines.push(`${index + 1}. ${formatChangeLine(file, result.stats[file.path])}`));
      if (files.length > 20) lines.push(`…另有 ${files.length - 20} 个文件`);
      lines.push("发送 /diff <序号或路径> 查看差异。");
      return lines.join("\n");
    }
    const byPath = new Map(files.map(file => [file.path, file]));
    const changedPaths = changedSinceBaseline(record.baselineChanges, files);
    const listed = changedPaths.map(path => byPath.get(path)).filter(Boolean);
    this.state.lastChanges = { projectId: project.id, root, files: changedPaths };
    await this.save();
    const lines = [];
    if (changedPaths.length) {
      lines.push(`本次任务改动（${changedPaths.length} 个文件）：`);
      let index = 0;
      for (const path of changedPaths) {
        index += 1;
        const file = byPath.get(path);
        lines.push(`${index}. ${file ? formatChangeLine(file, result.stats[path]) : `= ${path}（已恢复为干净）`}`);
      }
      lines.push("发送 /diff <序号或路径> 查看差异。");
    } else {
      lines.push("本次任务改动：无。");
    }
    const others = files.length - listed.length;
    if (others > 0) lines.push(`工作区另有 ${others} 个任务前已有改动，发送 /changes all 查看。`);
    return lines.join("\n");
  },

  async cmdDiff(arg) {
    const last = this.state.lastChanges;
    if (!arg) {
      if (!last?.files?.length) throw new Error("请先发送 /changes，或使用 /diff <序号或路径>。");
      if (last.files.length !== 1) {
        const options = last.files.slice(0, 10).map((file, index) => `${index + 1}=${file}`).join("、");
        throw new Error(`请选择文件：/diff <序号或路径>。可选：${options}`);
      }
      return await this.renderDiff(last.root, last.files[0], "1", 1);
    }
    const tokens = arg.split(/\s+/);
    let index = null;
    let path = null;
    let page = 1;
    let ref = arg;
    if (/^\d+$/.test(tokens[0])) {
      index = Number(tokens[0]);
      ref = tokens[0];
      if (tokens[1]) page = Number(tokens[1]);
    } else {
      const tail = tokens.at(-1);
      if (tokens.length > 1 && /^\d+$/.test(tail) && !(last?.files ?? []).includes(arg)) {
        page = Number(tail);
        path = tokens.slice(0, -1).join(" ");
        ref = path;
      } else {
        path = arg;
      }
    }
    if (!Number.isInteger(page) || page < 1) throw new Error("页码须为正整数。");
    if (index !== null) {
      if (!last?.files?.length) throw new Error("请先发送 /changes 获取文件列表。");
      if (index < 1 || index > last.files.length) throw new Error(`序号超出范围：1 至 ${last.files.length}`);
      return await this.renderDiff(last.root, last.files[index - 1], ref, page);
    }
    const { root } = await this.workspaceTarget();
    if (isAbsolutePath(path)) {
      const rel = relative(root, path);
      if (rel.startsWith("..") || isAbsolutePath(rel)) throw new Error("只能查看项目工作区内的文件。");
      path = rel;
    }
    const target = path.replace(/\\/g, "/").replace(/^\.\//, "");
    return await this.renderDiff(root, target, ref, page);
  },

  async renderDiff(root, target, ref, page) {
    let diff;
    try {
      diff = await this.workspace.diff(root, target);
    } catch (error) {
      return `无法读取差异：${error.message}`;
    }
    if (!diff.trim()) return `文件没有差异：${target}`;
    const pages = splitMessage(diff.replace(/\s+$/, ""), 1_100);
    if (page > pages.length) return `差异 ${target} 共 ${pages.length} 页，页码 ${page} 超出范围。`;
    const footer = page < pages.length ? `\n下一页：/diff ${ref} ${page + 1}` : "";
    return `差异 ${target}（第 ${page}/${pages.length} 页）\n${pages[page - 1]}${footer}`;
  },
};
