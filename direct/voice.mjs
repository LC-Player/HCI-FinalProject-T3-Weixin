import { createPhoneticMatcher } from "./phonetic.mjs";

function combinations(...groups) {
  return groups.reduce((prefixes, words) => prefixes.flatMap(prefix => words.map(word => prefix + word)), [""]);
}

const matchCommand = createPhoneticMatcher({
  menu: ["菜单", "帮助", "语音菜单"],
  create: ["新建项目"],
  project: combinations(["选择", "切换", "查看"], ["项目"]),
  provider: combinations(["设置", "选择", "切换"], ["模型", "服务商", "provider"]),
  effort: combinations(["", "设置", "配置", "调整"], ["", "模型"], ["思考量", "思考强度"]),
  permissions: ["设置工具调用权限"],
  stop: combinations(["终止", "停止"], ["", "当前", "这个"], ["会话"]),
  cancel: ["取消"],
});

const openings = combinations(["新建", "创建", "开启"], ["", "一个"], ["", "新"], ["会话"]);
const matchOpening = createPhoneticMatcher({ new: openings });
const openingLengths = [...new Set(openings.map(s => s.length))].sort((a, b) => b - a);
const matchChoice = createPhoneticMatcher({ choose: ["选", "选择"] });

function newSession(text) {
  // Only inspect the command prefix. Keep the original task, including names and punctuation.
  for (const length of openingLengths) {
    const prefix = text.slice(0, length);
    if (prefix.length !== length) continue;
    const rest = text.slice(length);
    if (!openings.includes(prefix) && !/^(?:$|帮我|请|[\s，,。:：！？!?])/.test(rest)) continue;
    if (matchOpening(prefix)) return { action: "new", task: rest.replace(/^[\s，,。:：！？!?]+/, "").trim() };
  }
  return null;
}

function ordinal(value) {
  if (/^\d+$/.test(value)) return Number(value);
  const digit = s => "零一二三四五六七八九".indexOf(s);
  if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(value)) {
    const [a,b] = value.split("十");
    return (a ? digit(a) : 1) * 10 + digit(b);
  }
  return value.length === 1 ? digit(value) : -1;
}

export function spokenControl(text) {
  const phrase = text.normalize("NFKC").replace(/[\s,。.!！?？]+/g, "");
  const action = matchCommand(phrase.toLowerCase());
  if (action) return { action };
  const effort = /^(?:设置|配置|调整|将|把)?(?:模型)?思考(?:量|强度)(?:设置为|调到|调为|设为|为|到|:)?([a-z]+|自动|低|中等?|高|超高|最大|极高|持续|深度思考|默认)$/i.exec(phrase);
  if (effort) return { action: "effort", value: effort[1] };
  const start = newSession(text);
  if (start) return start;
  // Approval decisions and privilege changes require exact wording.
  if (/^确认(自动接受编辑|自动模式|完全访问)$/.test(phrase)) return { action: "confirmMode", label: phrase.slice(2) };
  const match = /^(批准|拒绝|[\p{Script=Han}]{1,2}?)(?:第?([零一二三四五六七八九十\d]+)(?:个|项|号)?)?$/u.exec(phrase);
  if (match) {
    const verb = match[1];
    const index = match[2] ? ordinal(match[2]) : null;
    if (verb === "批准" || verb === "拒绝") return { action: verb, index };
    if (verb === "选" || verb === "选择" || (match[2] && matchChoice(verb))) return { action: "choose", index };
  }
  if (/^确认(批准|拒绝)$/.test(phrase)) return { action: "confirm", decision: phrase.slice(2) };
  return null;
}
