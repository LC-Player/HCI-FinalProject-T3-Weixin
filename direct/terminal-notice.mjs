import {
  changedSinceBaseline,
  collectCommandAndToolItems,
  formatChangeLine,
  formatDuration,
  previewLine,
  statusLabel,
  truncateMiddle,
} from "./policy.mjs";

export const terminalNotice = {
  async collectLatestRunItems(threadId, runId) {
    let read = await this.t3.readThread({ threadId, view: "activity", limit: 100, maxCharsPerItem: 20_000 });
    let all = [...(read.items ?? [])];
    let guard = 0;
    while (read.earlierPosition !== null && read.earlierPosition !== undefined && read.earlierPosition > 0 && guard++ < 10) {
      const oldest = all[0];
      if (oldest?.runId && oldest.runId !== runId) break;
      read = await this.t3.readThread({ threadId, view: "activity", beforePosition: read.earlierPosition, limit: 100, maxCharsPerItem: 20_000 });
      const batch = read.items ?? [];
      if (!batch.length) break;
      all = [...batch, ...all];
    }
    return all.filter(item => item.runId === runId);
  },

  failureText(thread, items) {
    const explicit = thread?.error?.message ?? (typeof thread?.error === "string" ? thread.error : null) ?? thread?.failure?.message ?? thread?.lastError ?? null;
    if (explicit) return truncateMiddle(String(explicit), 400);
    const failed = [...items].reverse().find(item => item.status === "failed" || item.type === "error");
    if (failed) return truncateMiddle([failed.title, failed.text].filter(Boolean).join("："), 400);
    return "";
  },

  async buildTerminalNotice(record, thread, incrementalItems) {
    const status = thread.status;
    const latestRunId = thread.latestRunId ?? record.latestRunId ?? null;
    let runItems = [];
    if (latestRunId) {
      try {
        runItems = await this.collectLatestRunItems(record.threadId, latestRunId);
      } catch {
        runItems = incrementalItems ?? [];
      }
    } else {
      runItems = incrementalItems ?? [];
    }
    const runInfo = (thread.recentRuns ?? []).find(run => run.runId === latestRunId) ?? (thread.recentRuns ?? [])[0];
    let duration = "";
    if (runInfo) {
      const start = Date.parse(runInfo.startedAt ?? runInfo.requestedAt ?? "");
      const end = Date.parse(runInfo.completedAt ?? "");
      if (Number.isFinite(start) && Number.isFinite(end)) duration = formatDuration(end - start);
    }
    const records = collectCommandAndToolItems(runItems);
    const commands = records.filter(item => item.kind === "command");
    const failed = commands.filter(item => item.status === "failed");
    const replies = runItems.filter(item => item.type === "assistant_message" && (!latestRunId || item.runId === latestRunId))
      .map(item => String(item.text ?? "").trim()).filter(Boolean);
    const finalAnswer = replies.at(-1);
    let baseline = Array.isArray(record.baselineChanges) ? record.baselineChanges : null;
    let files = [];
    let stats = {};
    let changedPaths = [];
    if (baseline) {
      try {
        const root = await this.workspaceRootFor(record);
        const result = await this.workspace.changes(root);
        files = result.files;
        stats = result.stats;
        changedPaths = changedSinceBaseline(baseline, files);
      } catch {
        baseline = null;
      }
    }
    if (status === "completed" && commands.length === 0 && changedPaths.length === 0 && finalAnswer) {
      const current = this.currentRecord();
      return current?.threadId === record.threadId ? finalAnswer : `会话 ${record.code}：\n${finalAnswer}`;
    }
    const lines = [`会话 ${record.code} ${statusLabel(status)}${duration ? `（用时 ${duration}）` : ""}`];
    if (status === "failed") {
      const reason = this.failureText(thread, runItems);
      if (reason) lines.push(`原因：${reason}`);
    }
    if (commands.length) {
      if (failed.length) {
        const failedLabels = failed.map(item => previewLine(item.label, 40)).slice(0, 3);
        const more = failed.length > 3 ? ` 等 ${failed.length} 条` : "";
        lines.push(`命令执行：${commands.length} 条（${failed.length} 条失败：${failedLabels.join("、")}${more}）`);
      } else {
        const recent = commands.slice(-3).map(item => previewLine(item.label, 30));
        const prefix = commands.length > 3 ? "…" : "";
        lines.push(`命令执行：${commands.length} 条（全部成功：${prefix}${recent.join("、")}）`);
      }
    } else if (status !== "completed") {
      lines.push("命令执行：无记录");
    }
    if (baseline) {
      if (!changedPaths.length) {
        lines.push("本次改动：无");
      } else {
        const byPath = new Map(files.map(file => [file.path, file]));
        lines.push(`本次改动：${changedPaths.length} 个文件`);
        for (const path of changedPaths.slice(0, 5)) {
          const file = byPath.get(path);
          lines.push(`  ${file ? formatChangeLine(file, stats[path]) : `= ${path}（已恢复为干净）`}`);
        }
        if (changedPaths.length > 5) lines.push(`  …另有 ${changedPaths.length - 5} 个文件，发送 /changes 查看`);
      }
    }
    if (status === "completed") {
      lines.push("", "回复：", finalAnswer ?? "（无文本回复）");
    } else if (status === "failed") {
      if (finalAnswer) lines.push("", "回复：", finalAnswer);
      lines.push("", "可直接发送新消息重试。");
    }
    return lines.join("\n");
  },
};
