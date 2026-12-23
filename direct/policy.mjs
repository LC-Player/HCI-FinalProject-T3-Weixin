import { win32 } from "node:path";

export const MAX_MESSAGE_LENGTH = 20_000;
export const WECHAT_CHUNK_LENGTH = 1_400;
export const TERMINAL_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);
export const KNOWN_COMMANDS = new Set(["help", "create", "project", "new", "threads", "use", "provider", "status", "effort", "permissions", "stop", "changes", "diff", "approve", "reject"]);

const STATUS_LABELS = {
  idle: "空闲",
  preparing: "准备中",
  queued: "排队中",
  starting: "启动中",
  running: "执行中",
  waiting: "等待处理",
  completed: "已完成",
  failed: "失败",
  interrupted: "已停止",
  cancelled: "已取消",
  rolled_back: "已回滚",
};

export function inboundMessageId(message, ownerId, seen) {
  if (message.from_user_id !== ownerId || message.message_type !== 1 || message.message_state !== 2) return null;
  const id = String(message.message_id ?? message.client_id ?? "");
  return id && !seen.has(id) ? id : null;
}

export function textOfWeixin(message) {
  const items = message.item_list ?? [];
  const voice = items.find(item => item.type === 3);
  if (voice) return items.length === 1 ? (voice.voice_item?.text ?? "").trim() : "";
  return items.filter(item => item.type === 1).map(item => item.text_item?.text ?? "").join("\n").trim();
}

export function stripQuotes(value) {
  const text = String(value ?? "").trim();
  if (text.length >= 2 && ((text.startsWith("\"") && text.endsWith("\"")) || (text.startsWith("'") && text.endsWith("'")))) return text.slice(1, -1);
  return text;
}

export function isAbsolutePath(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value) || value.startsWith("/");
}

// 仅把「引号包裹」或「盘符/UNC 开头的单个 token」视作路径前缀，避免把普通任务文本当成路径。
export function parseLeadingPath(text) {
  const value = String(text ?? "").trimStart();
  if (value.startsWith("\"") || value.startsWith("'")) {
    const quote = value[0];
    const end = value.indexOf(quote, 1);
    if (end > 1) {
      const path = value.slice(1, end);
      if (isAbsolutePath(path)) return { path, rest: value.slice(end + 1).trimStart() };
    }
  }
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(value);
  if (!match || !isAbsolutePath(match[1])) return null;
  return { path: stripQuotes(match[1]), rest: (match[2] ?? "").trimStart() };
}

export function splitFirstToken(text) {
  const value = String(text ?? "").trim();
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(value);
  if (!match) return { token: "", rest: "" };
  return { token: match[1], rest: (match[2] ?? "").trimStart() };
}

export function parseCommand(text) {
  const value = String(text ?? "").trim();
  const match = /^\/([A-Za-z][A-Za-z0-9-]*)(?=\s|$)/.exec(value);
  if (!match) return null;
  const name = match[1].toLowerCase();
  const rest = value.slice(match[0].length);
  const arg = rest.replace(/^\s+/, "").replace(/\s+$/, "");
  return { name, arg, known: KNOWN_COMMANDS.has(name) };
}

export function normalizePath(value) {
  return String(value ?? "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "").toLowerCase();
}

export function basenameOfPath(value) {
  const normalized = String(value ?? "").replace(/[\\/]+$/, "");
  return win32.basename(normalized);
}

export function findProjectsByAlias(projects, alias) {
  const query = stripQuotes(alias).toLowerCase();
  if (!query) return [];
  return projects.filter(project => {
    const title = String(project.title ?? "").toLowerCase();
    const base = basenameOfPath(project.workspaceRoot).toLowerCase();
    return project.id === alias || title === query || base === query || normalizePath(project.workspaceRoot) === normalizePath(alias);
  });
}

export function findProjectByRoot(projects, root) {
  const target = normalizePath(root);
  return projects.find(project => normalizePath(project.workspaceRoot) === target) ?? null;
}

export function threadCode(threadId) {
  const tail = String(threadId ?? "").split(":").pop() ?? "";
  const compact = tail.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  return compact.slice(0, 6) || "thread";
}

export function describeText(text) {
  const value = String(text ?? "");
  const lines = value.split(/\r\n|\r|\n/).length;
  return { chars: [...value].length, lines };
}

export function previewLine(text, max = 120) {
  const first = String(text ?? "").split(/\r\n|\r|\n/)[0].trim();
  const chars = [...first];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : first;
}

export function titleFromText(text) {
  const first = String(text ?? "").split(/\r\n|\r|\n/).find(line => line.trim()) ?? "";
  const chars = [...first.trim()];
  return chars.length > 80 ? `${chars.slice(0, 80).join("")}…` : chars.join("");
}

export function statusLabel(status) {
  return STATUS_LABELS[status] ?? String(status ?? "未知");
}

export function isTerminal(status) {
  return TERMINAL_STATUSES.has(status);
}

// 审批和提问期间 T3 的 thread.status 仍可能是 running，pendingRequestCount 更能代表等待态。
export function phaseOf(status, pendingCount = 0) {
  if (isTerminal(status)) return status;
  if (pendingCount > 0 || status === "waiting") return "waiting";
  if (["preparing", "starting", "queued"].includes(status)) return "queued";
  if (status === "running") return "running";
  return status || "unknown";
}

export function splitMessage(text, maxChars = WECHAT_CHUNK_LENGTH) {
  const value = String(text ?? "");
  if (!value) return [];
  if (value.length <= maxChars) return [value];
  const chunks = [];
  let current = "";
  const lines = value.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] + (index < lines.length - 1 ? "\n" : "");
    if (current.length + line.length <= maxChars) {
      current += line;
      continue;
    }
    if (current) {
      chunks.push(current.replace(/\n$/, ""));
      current = "";
    }
    if (line.length <= maxChars) {
      current = line;
      continue;
    }
    let rest = line;
    while (rest.length > maxChars) {
      chunks.push(rest.slice(0, maxChars));
      rest = rest.slice(maxChars);
    }
    current = rest;
  }
  if (current) chunks.push(current.replace(/\n$/, ""));
  return chunks;
}

export function truncateMiddle(text, max = 1_500, headRatio = 0.3) {
  const value = String(text ?? "");
  if (value.length <= max) return value;
  const head = Math.floor(max * headRatio);
  const tail = max - head;
  return `${value.slice(0, head)}\n…（中间省略 ${value.length - max} 字）…\n${value.slice(-tail)}`;
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1_000) return "不足 1 秒";
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${minutes % 60} 分`;
}

export function formatQuestions(questions) {
  const lines = [];
  questions.forEach((question, index) => {
    const prefix = questions.length > 1 ? `${index + 1}. ` : "";
    const header = question.header ? `【${question.header}】` : "";
    lines.push(`${prefix}${header}${question.question ?? ""}`);
    const options = (question.options ?? []).map(option => option.label).filter(Boolean);
    if (options.length) lines.push(`选项：${options.join(" / ")}`);
  });
  return lines.join("\n");
}

// 单个问题直接作为答案；多个问题要求按顺序每行回答一个，避免把整段话误当成所有问题的答案。
export function buildQuestionAnswers(questions, text) {
  if (questions.length === 1) return { [questions[0].id]: String(text).trim() };
  const answers = String(text).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (answers.length !== questions.length) {
    throw new Error(`当前有 ${questions.length} 个问题，请按顺序分 ${questions.length} 行回答：\n${formatQuestions(questions)}`);
  }
  const result = {};
  questions.forEach((question, index) => { result[question.id] = answers[index]; });
  return result;
}

export function describeApproval(item) {
  const title = String(item.title ?? "").toLowerCase();
  const detail = truncateMiddle(String(item.text ?? "").trim(), 400, 0.6);
  if (title === "edit" || title === "write" || title === "patch") return `编辑文件：${detail}`;
  if (["command", "execute", "exec", "bash", "shell", "shell_command", "run_command"].includes(title)) return `执行命令：${detail}`;
  if (title === "read" || title === "read_file") return `读取文件：${detail}`;
  return detail ? `${item.title ?? "请求"}：${detail}` : String(item.title ?? "请求");
}

const REQUEST_KIND_LABELS = {
  command: "执行命令",
  "file-change": "编辑文件",
  "file-read": "读取文件",
  permission: "权限请求",
  "mcp-elicitation": "MCP 请求",
  "dynamic_tool_call": "工具调用",
};

export function describeRequestKind(kind) {
  return REQUEST_KIND_LABELS[kind] ?? String(kind ?? "审批请求");
}

export function approvalKindMatches(itemTitle, kind) {
  const title = String(itemTitle ?? "").toLowerCase();
  if (kind === "file-change") return ["edit", "write", "patch"].includes(title);
  if (kind === "command") return ["command", "execute", "exec", "bash", "shell", "shell_command", "run_command"].includes(title);
  if (kind === "file-read") return ["read", "read_file"].includes(title);
  return false;
}

// 返回 { index, feedback }；单条审批时允许省略序号，把文本当作拒绝原因。
export function parseApprovalArg(arg, count) {
  const value = String(arg ?? "").trim();
  if (!value) {
    if (count === 1) return { index: 1, feedback: "" };
    throw new Error(`当前有 ${count} 项等待审批，请指定序号。`);
  }
  const match = /^(\d+)(?:\s+([\s\S]*))?$/.exec(value);
  if (match) {
    const index = Number(match[1]);
    if (index < 1 || index > count) throw new Error(`序号超出范围：1 至 ${count}`);
    return { index, feedback: (match[2] ?? "").trim() };
  }
  if (count === 1) return { index: 1, feedback: value };
  throw new Error(`当前有 ${count} 项等待审批，请指定序号。`);
}

export function parseToolItem(item) {
  try {
    const parsed = JSON.parse(item.text ?? "");
    if (parsed && typeof parsed === "object") return parsed;
  } catch { /* 文本不是 JSON 时按原始输出处理 */ }
  return { raw: item.text ?? "" };
}

export function isShellTool(toolName) {
  return /^(bash|shell|sh|exec|execute|command|run|run_command|shell_command|terminal|cmd|powershell)$/i.test(String(toolName ?? ""));
}

function isWorkspacePreparation(item) {
  return ["Preparing workspace", "Workspace ready"].includes(item.title) || String(item.text ?? "").startsWith("$ Preparing workspace");
}

export function collectCommandAndToolItems(items) {
  const records = [];
  for (const item of items) {
    if (item.type === "command_execution" && !isWorkspacePreparation(item)) {
      const firstLine = String(item.text ?? "").split(/\r?\n/)[0].trim();
      const command = firstLine.startsWith("$ ") ? firstLine.slice(2).trim() : firstLine;
      records.push({ kind: "command", item, label: item.title || command || "命令", status: item.status, output: String(item.text ?? "") });
    } else if (item.type === "dynamic_tool") {
      const parsed = parseToolItem(item);
      const toolName = String(parsed.toolName ?? item.title ?? "tool");
      const input = parsed.input ?? {};
      const shell = isShellTool(toolName);
      const label = shell && typeof input.command === "string" ? input.command : item.title || toolName;
      const rawOutput = parsed.output ?? parsed.raw ?? "";
      const output = typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput, null, 2);
      records.push({ kind: shell ? "command" : "tool", item, label, status: item.status, toolName, input, output });
    }
  }
  return records;
}

export function parseGitStatus(output) {
  const files = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    if (line.length < 3) continue;
    const code = line.slice(0, 2);
    let path = line.slice(3).trim();
    if (code.includes("R") || code.includes("C")) path = path.split(" -> ").pop() ?? path;
    if (!path) continue;
    files.push({ code: code.trim(), path, untracked: code === "??" });
  }
  return files;
}

export function parseNumstat(output) {
  const stats = {};
  for (const line of String(output ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [added, deleted, ...rest] = line.split("\t");
    const path = rest.join("\t");
    if (!path) continue;
    stats[path] = { added: added === "-" ? null : Number(added), deleted: deleted === "-" ? null : Number(deleted) };
  }
  return stats;
}

export function formatChangeLine(file, stat) {
  const code = file.untracked ? "??" : file.code;
  if (file.untracked) return `${code} ${file.path}（未跟踪）`;
  if (stat) {
    if (stat.added === null || stat.deleted === null) return `${code} ${file.path}（二进制）`;
    return `${code} ${file.path}（+${stat.added} -${stat.deleted}）`;
  }
  return `${code} ${file.path}`;
}

// 任务提交前记录工作区指纹，完成时只报告发生变化的文件，任务前已有的未提交改动不计入本次改动。
export function changedSinceBaseline(baseline, currentFiles) {
  const fingerprint = file => `${file.code}:${file.hash ?? ""}`;
  const base = new Map(baseline.map(file => [file.path, fingerprint(file)]));
  const current = new Map(currentFiles.map(file => [file.path, fingerprint(file)]));
  const changed = [];
  for (const file of currentFiles) {
    if (base.get(file.path) !== current.get(file.path)) changed.push(file.path);
  }
  for (const file of baseline) {
    if (!current.has(file.path)) changed.push(file.path);
  }
  return changed;
}

export function newFileDiff(path, content) {
  const lines = String(content).replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const body = lines.map(line => `+${line}`).join("\n");
  return `--- /dev/null\n+++ b/${String(path).replace(/\\/g, "/")}\n@@ -0,0 +1,${lines.length} @@\n${body}${lines.length ? "\n" : ""}`;
}
