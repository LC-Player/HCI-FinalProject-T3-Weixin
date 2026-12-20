import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalKindMatches,
  buildQuestionAnswers,
  changedSinceBaseline,
  collectCommandAndToolItems,
  describeRequestKind,
  parseApprovalArg,
  describeApproval,
  findProjectByRoot,
  findProjectsByAlias,
  formatChangeLine,
  inboundMessageId,
  newFileDiff,
  parseCommand,
  parseGitStatus,
  parseLeadingPath,
  parseNumstat,
  phaseOf,
  splitMessage,
  threadCode,
  truncateMiddle,
} from "./policy.mjs";

test("未绑定身份不能触发任务", () => {
  const seen = new Set();
  const message = { from_user_id: "unbound", message_type: 1, message_state: 2, message_id: 17 };
  assert.equal(inboundMessageId(message, "owner", seen), null);
  assert.equal(seen.size, 0);
});

test("同一微信消息重放时只接受首次", () => {
  const message = { from_user_id: "owner", message_type: 1, message_state: 2, message_id: 17 };
  const seen = new Set();
  const id = inboundMessageId(message, "owner", seen);
  assert.equal(id, "17");
  seen.add(id);
  const afterRestart = new Set([...seen]);
  assert.equal(inboundMessageId(message, "owner", afterRestart), null);
});

test("命令解析保留多行任务原文", () => {
  const parsed = parseCommand("/new 第一行\n  缩进\n第三行");
  assert.equal(parsed.name, "new");
  assert.equal(parsed.known, true);
  assert.equal(parsed.arg, "第一行\n  缩进\n第三行");
});

test("未知命令被识别为命令", () => {
  const parsed = parseCommand("/send 内容");
  assert.equal(parsed.name, "send");
  assert.equal(parsed.known, false);
});

test("消息开头的绝对路径被解析为项目目标", () => {
  assert.deepEqual(parseLeadingPath("C:\\projects\\Reya 修复登录"), { path: "C:\\projects\\Reya", rest: "修复登录" });
  assert.deepEqual(parseLeadingPath("\"C:\\My Projects\\Reya\" 修复登录"), { path: "C:\\My Projects\\Reya", rest: "修复登录" });
  assert.equal(parseLeadingPath("修复登录问题"), null);
});

test("项目别名按标题、目录名与根路径匹配", () => {
  const projects = [
    { id: "p1", title: "Reya", workspaceRoot: "C:\\projects\\Reya" },
    { id: "p2", title: "Demo App", workspaceRoot: "D:\\work\\Demo" },
  ];
  assert.equal(findProjectsByAlias(projects, "reya")[0].id, "p1");
  assert.equal(findProjectsByAlias(projects, "demo")[0].id, "p2");
  assert.equal(findProjectsByAlias(projects, "c:/projects/reya/")[0].id, "p1");
  assert.equal(findProjectByRoot(projects, "c:\\PROJECTS\\reya").id, "p1");
});

test("macOS 路径可解析并按目录名匹配项目", () => {
  assert.deepEqual(parseLeadingPath("/Users/you/projects/Reya 修复登录"), {
    path: "/Users/you/projects/Reya", rest: "修复登录",
  });
  assert.deepEqual(parseLeadingPath("\"/Users/you/My Projects/Reya\" 修复登录"), {
    path: "/Users/you/My Projects/Reya", rest: "修复登录",
  });
  const projects = [{ id: "p1", title: "Reya", workspaceRoot: "/Users/you/projects/Reya" }];
  assert.equal(findProjectsByAlias(projects, "reya")[0].id, "p1");
  assert.equal(findProjectByRoot(projects, "/Users/you/projects/Reya/").id, "p1");
});

test("单个问题直接作为答案，多个问题按行映射", () => {
  const single = [{ id: "q0", question: "颜色？" }];
  assert.deepEqual(buildQuestionAnswers(single, "蓝色"), { q0: "蓝色" });
  const multi = [{ id: "q0", question: "A？" }, { id: "q1", question: "B？" }];
  assert.deepEqual(buildQuestionAnswers(multi, "红色\n大号"), { q0: "红色", q1: "大号" });
  assert.throws(() => buildQuestionAnswers(multi, "只有一行"), /按顺序分 2 行/);
});

test("长消息分块后内容不丢失", () => {
  const text = Array.from({ length: 80 }, (_, index) => `第 ${index} 行 ${"x".repeat(40)}`).join("\n");
  const chunks = splitMessage(text, 200);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.length <= 200));
  assert.equal(chunks.join("\n"), text);
});

test("线程短编号取自 ID 尾部", () => {
  assert.equal(threadCode("mcp:launch:8a9787e902723f5c"), "8a9787");
  assert.equal(threadCode("mcp:7694ffdb-e872-493b"), "7694ff");
});

test("状态阶段把待处理请求视为等待态", () => {
  assert.equal(phaseOf("running", 1), "waiting");
  assert.equal(phaseOf("running", 0), "running");
  assert.equal(phaseOf("preparing", 0), "queued");
  assert.equal(phaseOf("completed", 1), "completed");
});

test("审批事项转换为可读说明", () => {
  assert.match(describeApproval({ title: "edit", text: "README.md" }), /编辑文件：README\.md/);
  assert.match(describeApproval({ title: "command", text: "node --version" }), /执行命令：node --version/);
});

test("命令与工具记录区分 shell 命令并过滤工作区准备项", () => {
  const items = [
    { type: "command_execution", title: "Preparing workspace", status: "completed", text: "$ Preparing workspace" },
    { type: "command_execution", title: "Workspace ready", status: "completed", text: "Workspace preparation completed." },
    { type: "command_execution", title: "npm test", status: "failed", text: "$ npm test\nfailed" },
    { type: "dynamic_tool", title: "Edit README.md", status: "completed", text: JSON.stringify({ toolName: "edit", input: { filePath: "README.md" }, output: "ok" }) },
    { type: "dynamic_tool", title: "shell", status: "completed", text: JSON.stringify({ toolName: "bash", input: { command: "node --version" }, output: "v24" }) },
  ];
  const records = collectCommandAndToolItems(items);
  assert.equal(records.filter(record => record.kind === "command").length, 2);
  assert.equal(records[0].label, "npm test");
  assert.equal(records[0].status, "failed");
  assert.equal(records[1].kind, "tool");
  assert.equal(records[2].kind, "command");
  assert.equal(records[2].label, "node --version");
  assert.equal(records[2].output, "v24");
});

test("git status 与 numstat 解析", () => {
  const files = parseGitStatus(" M README.md\n?? notes/new file.txt\nA  src/app.js\nR  old.md -> new.md\n");
  assert.deepEqual(files.map(file => [file.code, file.path, file.untracked]), [
    ["M", "README.md", false],
    ["??", "notes/new file.txt", true],
    ["A", "src/app.js", false],
    ["R", "new.md", false],
  ]);
  const stats = parseNumstat("2\t1\tREADME.md\n-\t-\timage.png\n");
  assert.deepEqual(stats["README.md"], { added: 2, deleted: 1 });
  assert.deepEqual(stats["image.png"], { added: null, deleted: null });
  assert.equal(formatChangeLine(files[0], stats["README.md"]), "M README.md（+2 -1）");
  assert.equal(formatChangeLine(files[1]), "?? notes/new file.txt（未跟踪）");
});

test("没有标题的命令执行项从首行提取命令", () => {
  const records = collectCommandAndToolItems([
    { type: "command_execution", title: null, status: "completed", text: "$ node --version\nv24.14.0", runId: "r1" },
  ]);
  assert.equal(records[0].label, "node --version");
});

test("未跟踪文件生成新增差异", () => {
  const diff = newFileDiff("notes.txt", "第一行\n第二行\n");
  assert.equal(diff, "--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1,2 @@\n+第一行\n+第二行\n");
});

test("基线对比只报告任务期间发生变化的文件", () => {
  const baseline = [
    { path: "README.md", code: "M", hash: "old" },
    { path: "keep.ts", code: "M", hash: "keep" },
    { path: "untracked.txt", code: "??", hash: "u1" },
  ];
  const current = [
    { path: "README.md", code: "M", hash: "new" },
    { path: "keep.ts", code: "M", hash: "keep" },
    { path: "untracked.txt", code: "??", hash: "u1" },
    { path: "added.ts", code: "??", hash: "a1" },
  ];
  assert.deepEqual(changedSinceBaseline(baseline, current), ["README.md", "added.ts"]);
  assert.deepEqual(changedSinceBaseline(baseline, baseline), []);
  assert.deepEqual(changedSinceBaseline(baseline, current.filter(file => file.path !== "keep.ts")), ["README.md", "added.ts", "keep.ts"]);
});

test("审批命令解析序号与拒绝原因", () => {
  assert.deepEqual(parseApprovalArg("", 1), { index: 1, feedback: "" });
  assert.deepEqual(parseApprovalArg("2 不需要", 3), { index: 2, feedback: "不需要" });
  assert.deepEqual(parseApprovalArg("这个改动不需要", 1), { index: 1, feedback: "这个改动不需要" });
  assert.throws(() => parseApprovalArg("", 2), /请指定序号/);
  assert.throws(() => parseApprovalArg("4", 2), /序号超出范围/);
  assert.equal(approvalKindMatches("edit", "file-change"), true);
  assert.equal(approvalKindMatches("command", "command"), true);
  assert.equal(approvalKindMatches("edit", "command"), false);
  assert.equal(describeRequestKind("file-change"), "编辑文件");
});

test("长输出保留头尾并标注省略字数", () => {
  const text = "A".repeat(500) + "关键错误" + "B".repeat(500);
  const result = truncateMiddle(text, 100, 0.3);
  assert.match(result, /中间省略/);
  assert.match(result, /^A+/);
  assert.match(result, /B+$/);
  assert.ok(result.length < 140);
});
