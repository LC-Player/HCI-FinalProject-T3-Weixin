import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let pinyin = null;
try {
  ({ pinyin } = require("pinyin-pro"));
} catch {
  // 未安装拼音依赖时退化为精确匹配，避免整个网关无法加载。
  pinyin = null;
}

// Keep syllable boundaries (西安 != 先) and literal non-Chinese tokens.
function soundKey(text) {
  if (!pinyin) return JSON.stringify([String(text)]);
  return JSON.stringify(pinyin(text, { type: "array", toneType: "none" }));
}

// Compile a closed vocabulary once. Never guess between different actions.
export function createPhoneticMatcher(vocabulary) {
  const exact = new Map();
  const sounds = new Map();
  const lengths = new Set();
  for (const [action, phrases] of Object.entries(vocabulary)) {
    for (const phrase of phrases) {
      const key = soundKey(phrase);
      lengths.add(phrase.length);
      exact.set(phrase, action);
      if (!sounds.has(key)) sounds.set(key, action);
      else if (sounds.get(key) !== action) sounds.set(key, null);
    }
  }
  return text => {
    if (!lengths.has(text.length)) return null;
    return exact.get(text) ?? sounds.get(soundKey(text)) ?? null;
  };
}
