import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { pinyin } = require("../weixin-runtime/node_modules/pinyin-pro");

// Keep syllable boundaries (西安 != 先) and literal non-Chinese tokens.
function soundKey(text) {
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
