/**
 * 設定畫面的國字清單：查內建的注音表、解析「字=注音」指定讀音、套用讀音開關。
 * 純邏輯模組：不碰 DOM，可以直接用 node:test 測試。
 */
import { READINGS_TABLE } from './data/readings.js';
import { analyzeZhuyin, isFirstToneMark, isLetter, isToneMark, mapChars, moeStyle } from './zhuyin.js';

let table = null;

/** 第一次查的時候才把注音表（「字<tab>讀音 讀音…」）轉成 Map。 */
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

const IDEOGRAPH_RE = /^(?=\p{Script=Han})\p{Ideographic}$/u;

/** 是不是一個中日韓表意文字（國字）。 */
export function isIdeograph(ch) {
  return IDEOGRAPH_RE.test(ch);
}

/** 康熙部首（U+2F00–U+2FDF）與部首補充（U+2E80–U+2EFF）：從 PDF 複製文字時常拿到，看起來和國字一模一樣。 */
const RADICAL_RE = /^[\u2E80-\u2EFF\u2F00-\u2FDF]$/u;

/**
 * 這個字元當成哪個國字：相容區的字換成一般的字（U+F900 → 豈），部首符號換成一樣的國字（⼈ U+2F08 → 人），
 * 都和注音表一致；不是國字（或沒有對應國字的部首，例如 ⺠）回傳 null。
 */
function hanziOf(ch) {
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

/** 國字「一」（或部首 ⼀）：在注音裡當成 ㄧ。 */
const isOne = (ch) => hanziOf(ch) === '\u4E00';

const EQUALS = new Set(['=', '\uFF1D']); // = ＝
const ALT_RE = /[/\uFF0F]/u; // / ／
const INLINE_SPACE_RE = /^[^\S\r\n]$/u;
/** 指定讀音的注音到這些字元（或下一個國字）為止。 */
const STOP_RE = /^[\r\n,\uFF0C\u3001;\uFF1B\u3002.\uFF0E!\uFF01?\uFF1F:\uFF1A\u300C\u300D\u300E\u300F()\uFF08\uFF09[\]\uFF3B\uFF3D{}\uFF5B\uFF5D\u3008\u3009\u300A\u300B"\u201C\u201D'\u2018\u2019\u2026\uFE50\uFE51\uFE54\uFF64]$/u;

/** 注音部分的結尾：分隔符號、句子的標點或下一個國字（國字「一」在注音裡當成 ㄧ，不算）。 */
function zhuyinEnd(cps, start) {
  let i = start;
  while (i < cps.length && !STOP_RE.test(cps[i]) && (isOne(cps[i]) || !hanziOf(cps[i]))) i += 1;
  return i;
}

const hasLetter = (ch) => !isOne(ch) && isLetter(mapChars(ch));
/** 注音字母、聲調或長得像的符號（國字「一」不算）。 */
const isZhuyinish = (ch) => {
  if (isOne(ch)) return false;
  const m = mapChars(ch);
  return isLetter(m) || isToneMark(m) || isFirstToneMark(ch);
};

/**
 * 解析設定畫面的國字清單。
 * 每個不同的國字是一個方塊，照第一次出現的順序；空白、標點、英文字母都略過。
 * 「字=注音」只接受指定的讀音（好幾個讀音用 / 或 ／ 分開，例如 行=ㄒㄧㄥˊ/ㄏㄤˊ）；
 * 「詞=注音 注音」N 個字配 N 個音節，一個字一個（例如 銀行=ㄧㄣˊ ㄏㄤˊ 讓 行 只接受 ㄏㄤˊ）。
 * 同一個字指定好幾次時，讀音合在一起。
 * 回傳 { entries, errors, warnings }；errors 不為空時不能開始遊戲。
 * entry：{ index, char, table（注音表的讀音或 null）, override（指定的讀音或 null）, readings, source: 'table'|'override'|'missing' }。
 */
export function parseHanziText(text, { lookup = lookupReadings } = {}) {
  const cps = Array.from(String(text ?? ''));
  const order = [];
  const seen = new Set();
  const overrides = new Map();
  const attempted = new Set();
  const firstPos = new Map();
  const errors = [];
  const warnings = [];
  const note = (list, pos, message, extra = {}) => list.push({ pos, message, ...extra });

  const addChar = (c, pos) => {
    if (!seen.has(c)) {
      seen.add(c);
      order.push(c);
      firstPos.set(c, pos);
    }
    return c;
  };

  function applyOverride(word, zhuyin, raw, pos) {
    for (const c of word) attempted.add(c);
    const fail = (reason) => note(errors, pos, `「${raw}」：${reason}`, { raw });
    const alts = zhuyin.split(ALT_RE).map((s) => s.trim()).filter(Boolean);
    if (!alts.length) {
      fail('「=」後面沒有注音');
      return;
    }
    const perChar = word.map(() => []);
    const altWarnings = [];
    for (const alt of alts) {
      const a = analyzeZhuyin(alt);
      if (a.error) {
        fail(a.error);
        return;
      }
      const m = a.syllables.length;
      if (m !== word.length) {
        const shown = a.syllables.map(moeStyle).join(' ');
        const tail = word.slice(-m).join('');
        let reason = word.length === 1
          ? `一個字只能配一個音節，「${shown}」是 ${m} 個音節；同一個字有好幾個讀音時請用「/」分開`
          : `「${word.join('')}」有 ${word.length} 個字，注音「${shown}」卻是 ${m} 個音節`;
        if (m < word.length) reason += `；只要指定「${tail}」的話，請在「${tail}」前面加逗號（${word.slice(0, -m).join('')}，${tail}=…）`;
        if (alt.includes('\u4E00')) reason += '（注音裡的國字「一」會當成 ㄧ；注音後面要接國字「一」時，請先用逗號分開）';
        fail(reason);
        return;
      }
      altWarnings.push(...a.warnings);
      a.syllables.forEach((syl, i) => perChar[i].push(moeStyle(syl)));
    }
    for (const w of altWarnings) note(warnings, pos, `「${raw}」：${w}`, { raw });
    word.forEach((c, i) => {
      const list = overrides.get(c) ?? [];
      for (const r of perChar[i]) if (!list.includes(r)) list.push(r);
      overrides.set(c, list);
    });
  }

  const radicals = new Set();
  let i = 0;
  while (i < cps.length) {
    const ch = cps[i];
    if (hanziOf(ch)) {
      let j = i;
      const word = [];
      while (j < cps.length && hanziOf(cps[j])) {
        word.push(addChar(hanziOf(cps[j]), j));
        j += 1;
      }
      let k = j;
      while (k < cps.length && INLINE_SPACE_RE.test(cps[k])) k += 1;
      if (k < cps.length && EQUALS.has(cps[k])) {
        const end = zhuyinEnd(cps, k + 1);
        applyOverride(word, cps.slice(k + 1, end).join(''), cps.slice(i, end).join('').trim(), i);
        i = end;
      } else {
        i = j;
      }
      continue;
    }
    if (EQUALS.has(ch)) {
      const end = zhuyinEnd(cps, i + 1);
      const raw = cps.slice(i, end).join('').trim();
      note(warnings, i, `「${raw}」：「${ch}」前面沒有國字，這段不會用到`, { raw });
      i = end;
      continue;
    }
    if (RADICAL_RE.test(ch)) {
      // 沒有對應國字的部首符號（例如 ⺠）：提醒，不然字會不見
      if (!radicals.has(ch)) note(warnings, i, `「${ch}」是部首符號，不是一般的國字，會略過；請改打一般的國字`, { raw: ch });
      radicals.add(ch);
      i += 1;
      continue;
    }
    if (hasLetter(ch)) {
      // 沒有寫成「字=注音」的注音：提醒會被略過。
      let j = i;
      while (j < cps.length && (INLINE_SPACE_RE.test(cps[j]) || isZhuyinish(cps[j]))) j += 1;
      const raw = cps.slice(i, j).join('').trim();
      note(warnings, i, `「${raw}」前面沒有「字=」，這段注音不會用到（要指定讀音請寫成「字=注音」）`, { raw });
      i = j;
      continue;
    }
    i += 1;
  }

  const entries = order.map((char, idx) => {
    const found = lookup(char);
    const tableReadings = found && found.length ? [...found] : null;
    const override = overrides.get(char) ?? null;
    if (override && tableReadings) {
      const extra = override.filter((r) => !tableReadings.includes(r));
      if (extra.length) {
        note(warnings, firstPos.get(char), `「${char}」的注音表沒有「${extra.join('」「')}」（表上是 ${tableReadings.join(' ')}），還是會照你指定的比對`, { char });
      }
    }
    if (!override && !tableReadings && !attempted.has(char)) {
      note(errors, firstPos.get(char), `查不到「${char}」的注音，請用 ${char}=注音 指定`, { char });
    }
    return {
      index: idx + 1,
      char,
      table: tableReadings,
      override,
      readings: override ?? tableReadings ?? [],
      source: override ? 'override' : tableReadings ? 'table' : 'missing',
    };
  });

  const finish = (list) => list.sort((a, b) => a.pos - b.pos).map(({ pos, ...rest }) => rest);
  return { entries, errors: finish(errors), warnings: finish(warnings) };
}

/**
 * 整理存起來的讀音開關：只留注音表上真的有的讀音；一個字的讀音全部關掉（舊資料或壞資料）時整個拿掉，
 * 畫面上就是全部打開、而且點得動。
 */
export function pruneDisabled(disabled, lookup = lookupReadings) {
  const out = {};
  for (const [ch, list] of Object.entries(disabled ?? {})) {
    const readings = lookup(ch);
    if (!readings || readings.length < 2 || !Array.isArray(list)) continue;
    const off = readings.filter((r) => list.includes(r));
    if (off.length && off.length < readings.length) out[ch] = off;
  }
  return out;
}

/** 套用讀音開關之後可以接受的讀音（只對注音表的讀音有效；至少留一個）。 */
export function enabledReadings(entry, disabled = {}) {
  if (entry.source !== 'table') return entry.readings.slice();
  const off = new Set(Array.isArray(disabled?.[entry.char]) ? disabled[entry.char] : []);
  const on = entry.readings.filter((r) => !off.has(r));
  return on.length ? on : entry.readings.slice();
}

/** 給 createGame 的方塊資料：[{ char, readings }]，readings 的第一個是預設讀音（注音提示用）。 */
export function gameEntries(entries, disabled = {}) {
  return entries
    .filter((e) => e.readings.length > 0)
    .map((e) => ({ char: e.char, readings: enabledReadings(e, disabled) }));
}
