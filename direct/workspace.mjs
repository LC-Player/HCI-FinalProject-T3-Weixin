import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { newFileDiff, parseGitStatus, parseNumstat } from "./policy.mjs";

function runGit(root, args, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.quotepath=false", "-C", root, ...args], { shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("git 命令超时")); }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", error => { clearTimeout(timer); reject(new Error(`无法执行 git：${error.message}`)); });
    child.on("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function ensureRepository(root) {
  if (!root) throw new Error("项目没有工作区路径");
  const result = await runGit(root, ["rev-parse", "--is-inside-work-tree"]);
  if (result.code !== 0 || result.stdout.trim() !== "true") throw new Error("项目目录不是 Git 仓库");
}

async function numstat(root) {
  const combined = await runGit(root, ["diff", "HEAD", "--numstat"]);
  if (combined.code === 0) return parseNumstat(combined.stdout);
  // 新仓库还没有 HEAD 时，分别汇总已暂存与未暂存的改动。
  const unstaged = await runGit(root, ["diff", "--numstat"]);
  const staged = await runGit(root, ["diff", "--cached", "--numstat"]);
  return { ...parseNumstat(unstaged.stdout), ...parseNumstat(staged.stdout) };
}

async function statusWithHashes(root) {
  const status = await runGit(root, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (status.code !== 0) throw new Error(status.stderr.trim() || "git status 失败");
  const files = parseGitStatus(status.stdout);
  await Promise.all(files.map(async file => {
    try {
      const content = await readFile(join(root, file.path));
      file.hash = createHash("sha1").update(content).digest("hex");
    } catch { file.hash = null; }
  }));
  return files;
}

export function createWorkspace() {
  return {
    async snapshot(root) {
      await ensureRepository(root);
      return await statusWithHashes(root);
    },

    async changes(root) {
      await ensureRepository(root);
      return { files: await statusWithHashes(root), stats: await numstat(root) };
    },

    async diff(root, file) {
      await ensureRepository(root);
      const status = await runGit(root, ["status", "--porcelain=v1", "--", file]);
      if (status.code !== 0) throw new Error(status.stderr.trim() || "git status 失败");
      const code = status.stdout.split(/\r?\n/).find(line => line.length >= 3)?.slice(0, 2) ?? "";
      if (code === "??") {
        const buffer = await readFile(join(root, file));
        if (buffer.includes(0)) return "二进制文件，无法显示文本差异。";
        return newFileDiff(file, buffer.toString("utf8"));
      }
      if (!code) return "";
      const result = await runGit(root, ["diff", "HEAD", "--", file]);
      if (result.code === 0) return result.stdout;
      const unstaged = await runGit(root, ["diff", "--", file]);
      const staged = await runGit(root, ["diff", "--cached", "--", file]);
      return `${staged.stdout}${unstaged.stdout}`;
    },
  };
}
