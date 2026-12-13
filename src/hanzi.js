/**
 * 內建注音表的查詢，以及國字的整理（相容區的字、康熙部首換成一般的國字）。
 * 純邏輯模組：不碰 DOM，可以直接用 node:test 測試。
 */
import { READINGS_TABLE } from './data/readings.js';
import { isLetter, normalize } from './zhuyin.js';

let table = null;
let bySyllable = null;
let byLetters = null;

/** 第一次查的時候才把注音表（「字<tab>讀音 讀音…」）轉成 Map；順序和表一樣（4808 常用字在前）。 */
function readingsMap() {
  if (!table) {
    table = new Map();
    for (const line of READINGS_TABLE.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab <= 0) continue;
      table.set(line.slice(0, tab), Object.freeze(line.slice(tab + 1).split(' ').filter(Boolean)));
    }
  }
  return table;
}

/** 查一個字的讀音（第一個是預設讀音，輕聲照教育部寫法放在前面）；查不到回傳 null。 */
export function lookupReadings(ch) {
  return readingsMap().get(String(ch ?? '')) ?? null;
}

/** 注音表裡有幾個字。 */
export function readingsCount() {
  return readingsMap().size;
}

/** 只留注音字母、去掉聲調：'ㄇㄚ˙' → 'ㄇㄚ'。 */
export function syllableLetters(syllable) {
  return Array.from(String(syllable ?? '')).filter(isLetter).join('');
}

/** 每個讀音的 key → 讀這個音的字（照表的順序，同一個字只出現一次）。 */
function indexBy(keyOf) {
  const index = new Map();
  for (const [ch, readings] of readingsMap()) {
    for (const r of readings) {
      const key = keyOf(r);
      const list = index.get(key);
      if (!list) index.set(key, [ch]);
      else if (list.at(-1) !== ch) list.push(ch);
    }
  }
  return index;
}

/**
 * 注音表裡讀這個音節的字，照表的順序（教育部 4808 常用字在前，表裡沒有字頻）；最多 limit 個。
 * 音節用標準寫法比（輕聲位置、一聲符號都先整理過）。
 * anyTone：注音字母一樣、不管聲調的字都算（詞裡的輕聲用，例如 ˙ㄇㄚ 也舉 媽、馬）。
 */
export function charsForSyllable(syllable, limit = Infinity, { anyTone = false } = {}) {
  if (anyTone) {
    byLetters ??= indexBy(syllableLetters);
    return (byLetters.get(syllableLetters(normalize(syllable))) ?? []).slice(0, limit);
  }
  bySyllable ??= indexBy(normalize);
  return (bySyllable.get(normalize(syllable)) ?? []).slice(0, limit);
}

const IDEOGRAPH_RE = /^(?=\p{Script=Han})\p{Ideographic}$/u;

/** 是不是一個中日韓表意文字（國字）。 */
export function isIdeograph(ch) {
  return IDEOGRAPH_RE.test(ch);
}

/** 康熙部首（U+2F00–U+2FDF）與部首補充（U+2E80–U+2EFF）：從 PDF 複製文字時常拿到，看起來和國字一模一樣。 */
const RADICAL_RE = /^[\u2E80-\u2EFF\u2F00-\u2FDF]$/u;

/** 是不是部首符號。 */
export function isRadical(ch) {
  return RADICAL_RE.test(ch);
}

/**
 * 這個字元當成哪個國字：相容區的字換成一般的字（U+F900 → 豈），部首符號換成一樣的國字（⼈ U+2F08 → 人），
 * 都和注音表一致；不是國字（或沒有對應國字的部首，例如 ⺠）回傳 null。
 */
export function toHanzi(ch) {
  if (isIdeograph(ch)) {
    const n = ch.normalize('NFC');
    return Array.from(n).length === 1 && isIdeograph(n) ? n : ch;
  }
  if (RADICAL_RE.test(ch)) {
    const n = ch.normalize('NFKC');
    if (Array.from(n).length === 1 && isIdeograph(n)) return n;
  }
  return null;
}
