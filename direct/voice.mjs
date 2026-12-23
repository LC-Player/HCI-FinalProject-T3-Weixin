// Only explicit phrases are controls. Preserve ordinary messages and task punctuation.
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
  if (/^(菜单|帮助|语音菜单)$/.test(phrase)) return { action: "menu" };
  if (phrase === "新建项目") return { action: "create" };
  if (/^(选择|切换|查看)项目$/.test(phrase)) return { action: "project" };
  if (/^(设置|选择|切换)(模型|服务商|provider)$/i.test(phrase)) return { action: "provider" };
  if (phrase === "设置工具调用权限") return { action: "permissions" };
  if (/^(终止|中止|停止)(当前|这个)?(会话|绘画|会画|汇话)$/.test(phrase)) return { action: "stop" };
  if (/^确认(自动接受编辑|自动模式|完全访问)$/.test(phrase)) return { action: "confirmMode", label: phrase.slice(2) };
  if (phrase === "取消") return { action: "cancel" };
  const start = /^(?:新建|创建|开启)(?:一个)?新?(?:会话|(?:绘画|会画|汇话)(?=$|帮我|请|[\s，,。:：！？!?]))[\s，,。:：！？!?]*(.*)$/s.exec(text);
  if (start) return { action: "new", task: start[1].trim() };
  const match = /^(选(?:择)?|批准|拒绝)(?:第?([零一二三四五六七八九十\d]+)(?:个|项|号)?)?$/.exec(phrase);
  if (match) return { action: match[1].startsWith("选") ? "choose" : match[1], index: match[2] ? ordinal(match[2]) : null };
  if (/^确认(批准|拒绝)$/.test(phrase)) return { action: "confirm", decision: phrase.slice(2) };
  return null;
}
