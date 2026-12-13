/**
 * 設定畫面的兩個區：掉方塊區（注音）和玩家選擇區（國字），以及哪一組注音對到哪個選項的配對規則。
 * 純邏輯模組：不碰 DOM，可以直接用 node:test 測試。
 */
import { charsForSyllable, isRadical, lookupReadings, syllableLetters, toHanzi } from './hanzi.js';
import {
  FIRST_TONE,
  NEUTRAL_TONE,
  analyzeZhuyin,
  isInvisible,
  isLetter,
  isToneMark,
  mapChars,
  moeStyle,
  normalize,
  showChar,
  splitSyllables,
} from './zhuyin.js';

/** 玩家選擇區最多幾個選項（包括「注音=國字」自動加進來的）。 */
export const MAX_OPTIONS = 40;
/** 對不到選項時，每個音節最多舉幾個注音表裡的字當例子。 */
export const MAX_SUGGESTIONS = 5;

/** 分開每一組的符號：, ， 、 ; ； 換行（也收長得像的 ﹐ ﹑ ﹔ ､）。 */
const SEPARATOR_RE = /[,，、;；\r\n﹐﹑﹔､]+/u;
const EQUALS_RE = /[=＝]/u;
const SPACE_RE = /\s/u;

/** 把一個區的文字分成一組一組（去掉頭尾空白，略過空的組；只有空白和看不見的字元也算空的）。 */
export function splitGroups(text) {
  const visible = (ch) => !isInvisible(ch) && !SPACE_RE.test(ch);
  return String(text ?? '').split(SEPARATOR_RE).map((s) => s.trim()).filter((s) => Array.from(s).some(visible));
}

/** 國字（國字「一」不算：在注音裡當成 ㄧ）。 */
const isHanziChar = (ch) => {
  const h = toHanzi(ch);
  return Boolean(h) && h !== '一';
};
const hasHanzi = (str) => Array.from(str).some(isHanziChar);
const hasZhuyinLetter = (str) => Array.from(mapChars(str)).some(isLetter);
const isZhuyinish = (ch) => {
  const m = mapChars(ch);
  return isLetter(m) || isToneMark(m);
};

/**
 * 一組國字（一個選項，或「注音=國字」的國字）：相容區的字和康熙部首換成一般的國字，看不見的字元（零寬空格之類）略過。
 * 回傳 { text, chars }；不能用時回傳 { error }（有不是國字的字元、中間有空格、沒有字）。
 * allowSpaces：中間的空格直接略過（「注音=國字」的國字一定是一個選項，空格只是排版）。
 */
export function parseHanziGroup(raw, { allowSpaces = false } = {}) {
  const chars = [];
  const bad = [];
  let space = false;
  for (const ch of String(raw ?? '').trim()) {
    if (isInvisible(ch)) continue;
    if (SPACE_RE.test(ch)) {
      space = true;
      continue;
    }
    const h = toHanzi(ch);
    if (h) chars.push(h);
    else if (!bad.includes(ch)) bad.push(ch);
  }
  if (bad.length) {
    const radicals = bad.filter(isRadical);
    let error = radicals.length === bad.length
      ? `${radicals.map((c) => `「${c}」`).join('')}是部首符號，不是一般的國字，請改打一般的國字`
      : `有不是國字的字元：${bad.map((c) => `「${showChar(c)}」`).join('')}`;
    if (bad.some(isZhuyinish)) error += '（注音請寫在「掉方塊區」）';
    return { error, kind: 'chars' };
  }
  if (space && !allowSpaces) return { error: '中間有空格；一組只能寫國字，要分成好幾組請用逗號（，）分開' };
  if (!chars.length) return { error: '沒有國字' };
  return { text: chars.join(''), chars };
}

/**
 * 詞裡的輕聲：好幾個音節的一組裡，第 2 個以後的輕聲音節（ㄇㄚ ˙ㄇㄚ 媽媽、ㄒㄧㄝˋ ˙ㄒㄧㄝ 謝謝）。
 * 注音表只收每個字自己的讀音，不收詞裡的輕聲，所以這種音節只比注音字母、不比聲調。
 * syllables 是標準寫法（輕聲在後）的音節陣列。
 */
export function isWordNeutral(syllables, i) {
  return i > 0 && String(syllables[i] ?? '').endsWith(NEUTRAL_TONE);
}

/**
 * 配對規則：注音 s1…sn 對到國字 c1…cm，若且唯若 n = m，而且每個 si 都是 ci 在注音表上的一個讀音
 * （詞裡的輕聲 isWordNeutral 只要注音字母一樣，聲調不管）。
 * 兩邊都先整理成標準寫法（輕聲放在音節後、一聲不標）再比。syllables 可以是音節陣列或一段注音，chars 可以是字陣列或字串。
 */
export function matchesOption(syllables, chars, { lookup = lookupReadings } = {}) {
  const syls = (Array.isArray(syllables) ? syllables : splitSyllables(syllables)).map((s) => normalize(s));
  const cs = Array.isArray(chars) ? chars : Array.from(String(chars ?? ''));
  if (syls.length === 0 || syls.length !== cs.length) return false;
  return syls.every((s, i) => readingMatches(s, cs[i], isWordNeutral(syls, i), lookup));
}

/** 一個（標準寫法的）音節是不是 ch 的讀音；wordNeutral：詞裡的輕聲，只比注音字母。 */
function readingMatches(syllable, ch, wordNeutral, lookup) {
  const readings = (lookup(ch) ?? []).map((r) => normalize(r));
  if (readings.includes(syllable)) return true;
  if (!wordNeutral) return false;
  const letters = syllableLetters(syllable);
  return readings.some((r) => syllableLetters(r) === letters);
}

/** 把一個音節的注音字母切成好幾段的所有切法（段數少的在前）；聲調留在最後一段：'ㄔㄨㄢˊ' → [['ㄔㄨㄢˊ'], ['ㄔ', 'ㄨㄢˊ'], ['ㄔㄨ', 'ㄢˊ'], ['ㄔ', 'ㄨ', 'ㄢˊ']]。 */
function syllableSplits(syllable) {
  const chars = Array.from(syllable);
  const n = chars.findIndex((c) => !isLetter(c));
  const body = n < 0 ? chars : chars.slice(0, n);
  const tail = n < 0 ? '' : chars.slice(n).join('');
  const out = [];
  const walk = (start, parts) => {
    if (start === body.length) {
      out.push(parts.map((p, i) => (i === parts.length - 1 ? p + tail : p)));
      return;
    }
    for (let end = start + 1; end <= body.length; end += 1) walk(end, [...parts, body.slice(start, end).join('')]);
  };
  walk(0, []);
  return out.sort((a, b) => a.length - b.length);
}

/**
 * 沒有空格時，一聲（不標聲調）的音節會和後面的音節連成一個音節：ㄔ ㄨㄢˊ（吃完）連在一起寫成 ㄔㄨㄢˊ 就是 船。
 * 找一種把 syllables 裡的音節拆開的方法（前面幾段是一聲，聲調留在最後一段），讓它照配對規則對到 chars；
 * 回傳每個音節拆成的段（例如 [['ㄔ', 'ㄨㄢˊ']]），沒有這種拆法時回傳 null。
 */
function splitToMatch(syllables, chars, lookup) {
  const memo = new Map();
  const from = (i, pos) => {
    if (i === syllables.length) return pos === chars.length ? [] : null;
    const key = `${i} ${pos}`;
    if (memo.has(key)) return memo.get(key);
    let found = null;
    for (const parts of syllableSplits(syllables[i])) {
      if (pos + parts.length > chars.length) break;
      const ok = parts.every((p, j) => readingMatches(p, chars[pos + j], pos + j > 0 && p.endsWith(NEUTRAL_TONE), lookup));
      const rest = ok ? from(i + 1, pos + parts.length) : null;
      if (rest) {
        found = [parts, ...rest];
        break;
      }
    }
    memo.set(key, found);
    return found;
  };
  return from(0, 0);
}

/**
 * 一聲的音節和後面的音節連在一起的黃字：拆開以後對得上某些選項（字比音節多）時，提醒在一聲的音節後面加空格或 ˉ。
 * 不管現在有沒有對到選項都提醒（ㄔㄨㄢˊ 也可能剛好對到 船，默默配對）。
 */
function mergedHints(group, options, lookup) {
  const byWritten = new Map();
  for (const x of options) {
    if (x.chars.length <= group.syllables.length) continue;
    const split = splitToMatch(group.syllables, x.chars, lookup);
    if (!split) continue;
    const written = split.flat().map(moeStyle).join(' ');
    if (!byWritten.has(written)) byWritten.set(written, { split, texts: [] });
    byWritten.get(written).texts.push(x.text);
  }
  return [...byWritten].map(([written, { split, texts }]) => {
    const merged = group.syllables.filter((_, i) => split[i].length > 1).map((s) => `「${moeStyle(s)}」`).join('');
    const head = group.syllables.length > 1 ? `「${group.zhuyin}」：` : '';
    return note('zhuyin', `${head}${merged}現在當成一個音節；如果是「${written}」（${texts.join('、')}），一聲的音節後面請加空格或「${FIRST_TONE}」`);
  });
}

const note = (area, message) => ({ area, message });

/**
 * 解析掉方塊區：每一組注音是一種方塊；「注音=國字」另外指定這組注音也對到那個國字。
 * 一樣的注音（整理後）只算一組，指定的國字合在一起。
 * 回傳 { groups: [{ key, syllables, zhuyin, pairs }], errors, warnings }；zhuyin 是顯示用的教育部寫法（輕聲在前、音節之間空格）。
 */
export function parseZhuyinGroups(text, { lookup = lookupReadings } = {}) {
  const groups = [];
  const byKey = new Map();
  const errors = [];
  const warnings = [];
  const warn = (message) => {
    if (!warnings.some((w) => w.message === message)) warnings.push(note('zhuyin', message));
  };
  for (const raw of splitGroups(text)) {
    const fail = (reason) => errors.push(note('zhuyin', `「${raw}」：${reason}`));
    const eq = raw.search(EQUALS_RE);
    const left = (eq >= 0 ? raw.slice(0, eq) : raw).trim();
    const right = eq >= 0 ? raw.slice(eq + 1).trim() : null;
    if (hasHanzi(left)) {
      if (right && hasZhuyinLetter(right) && !hasHanzi(right)) fail(`注音要寫在「=」前面、國字寫在後面（${right}=${left}）`);
      else fail('掉方塊區只能寫注音；國字請寫在「玩家選擇區」，要指定答案請寫成「注音=國字」');
      continue;
    }
    if (!left) {
      fail('「=」前面沒有注音');
      continue;
    }
    const a = analyzeZhuyin(left);
    if (a.error) {
      fail(a.error);
      continue;
    }
    let pair = null;
    if (right !== null) {
      if (!right) {
        fail('「=」後面沒有國字');
        continue;
      }
      pair = parseHanziGroup(right, { allowSpaces: true });
      if (pair.error) {
        fail(`「=」後面只能寫國字：${pair.error}`);
        continue;
      }
    }
    const { syllables } = a;
    const key = syllables.join(' ');
    let group = byKey.get(key);
    if (!group) {
      group = { key, syllables, zhuyin: syllables.map(moeStyle).join(' '), pairs: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    // 音節的提醒本來就以那個音節開頭；整組只有那一段時（ㄐㄚ、ㄇㄚ˙ㄇㄚ）不再重複一次。
    const whole = `「${mapChars(left)}」`;
    for (const w of a.warnings) warn(w.startsWith(whole) ? w : `「${raw}」：${w}`);
    if (!pair) continue;
    if (!group.pairs.includes(pair.text)) group.pairs.push(pair.text);
    if (pair.chars.length !== syllables.length) {
      warn(`「${raw}」：「${group.zhuyin}」是 ${syllables.length} 個音節，「${pair.text}」是 ${pair.chars.length} 個字；還是會照你指定的配對`);
    } else if (!matchesOption(syllables, pair.chars, { lookup })) {
      const missing = [...new Set(pair.chars.filter((c) => !lookup(c)))];
      warn(missing.length
        ? `「${raw}」：注音表裡沒有「${missing.join('」「')}」，照你指定的配對`
        : `「${raw}」：注音表裡「${pair.text}」不讀「${group.zhuyin}」，還是會照你指定的配對`);
    }
  }
  return { groups, errors, warnings };
}

/** 解析玩家選擇區：每一組國字是一個選項按鈕；一樣的選項只算一個。回傳 { options: [{ text, chars }], errors }。 */
export function parseOptions(text) {
  const options = [];
  const errors = [];
  const seen = new Set();
  for (const raw of splitGroups(text)) {
    const r = parseHanziGroup(raw);
    if (r.error) {
      errors.push(note('options', `「${raw}」：${r.error}${r.kind === 'chars' ? '；選項只能寫國字' : ''}`));
      continue;
    }
    if (seen.has(r.text)) continue;
    seen.add(r.text);
    options.push({ text: r.text, chars: r.chars });
  }
  return { options, errors };
}

/**
 * 對不到任何選項的注音：紅字，建議加上國字或用「注音=國字」；注音表每個音節都有字時，各舉幾個例子（表的順序，常用字在前）。
 * 詞裡的輕聲舉注音字母一樣、任何聲調的字（˙ㄇㄚ 也舉 媽），不會只舉本來就讀輕聲的字（嗎、嘛）。
 */
function noMatchMessage(group) {
  let message = `「${group.zhuyin}」沒有對應的選項：請在玩家選擇區加上它的國字，或寫成「${group.zhuyin}=國字」指定`;
  const { syllables } = group;
  const examples = syllables.map((s, i) => charsForSyllable(s, MAX_SUGGESTIONS, { anyTone: isWordNeutral(syllables, i) }));
  if (examples.every((list) => list.length > 0)) {
    const label = (s, i) => (isWordNeutral(syllables, i)
      ? `讀「${moeStyle(s)}」（輕聲，「${syllableLetters(s)}」的任何聲調都算）的字`
      : `讀「${moeStyle(s)}」的字`);
    message += `。注音表裡${syllables.map((s, i) => `${label(s, i)}：${examples[i].join('、')}`).join('；')}`;
  }
  return note('zhuyin', message);
}

/**
 * 整個設定畫面的檢查與預覽。
 * 回傳 {
 *   groups: [{ key, syllables, zhuyin, pairs, matches }]（matches：對到的選項，照選項的順序）,
 *   options: [{ text, chars, auto, paired, missing, answers, distractor }]（auto：「注音=國字」自動加進來的；
 *             missing：注音表沒有的字；answers：對到這個選項的注音；distractor：干擾選項）,
 *   errors, warnings（[{ area: 'zhuyin'|'options', message }]）, canStart }。
 */
export function analyzeSetup(zhuyinText, optionsText, { lookup = lookupReadings } = {}) {
  const z = parseZhuyinGroups(zhuyinText, { lookup });
  const o = parseOptions(optionsText);
  const errors = [...z.errors, ...o.errors];
  const warnings = [...z.warnings];
  const options = o.options.map((x) => ({ ...x, auto: false }));
  const known = new Set(options.map((x) => x.text));
  let autoCount = 0;
  for (const g of z.groups) {
    for (const p of g.pairs) {
      if (known.has(p)) continue;
      known.add(p);
      autoCount += 1;
      options.push({ text: p, chars: Array.from(p), auto: true });
      warnings.push(note('options', `「${p}」不在玩家選擇區，已經自動加進選項（${g.zhuyin}=${p}）`));
    }
  }
  if (options.length > MAX_OPTIONS) {
    errors.push(note('options', `選項最多 ${MAX_OPTIONS} 個，現在有 ${options.length} 個${autoCount ? `（包括「注音=國字」自動加進來的 ${autoCount} 個）` : ''}`));
  }
  const groups = z.groups.map((g) => ({
    ...g,
    matches: options.filter((x) => g.pairs.includes(x.text) || matchesOption(g.syllables, x.chars, { lookup })).map((x) => x.text),
  }));
  for (const g of groups) {
    if (g.matches.length === 0) errors.push(noMatchMessage(g));
    else if (g.matches.length > 1) warnings.push(note('zhuyin', `「${g.zhuyin}」對到好幾個選項：${g.matches.join('、')}；選哪一個都算對`));
    warnings.push(...mergedHints(g, options, lookup));
  }
  const paired = new Set(groups.flatMap((g) => g.pairs));
  const list = options.map((x) => {
    const answers = groups.filter((g) => g.matches.includes(x.text)).map((g) => g.zhuyin);
    return {
      text: x.text,
      chars: x.chars,
      auto: x.auto,
      paired: paired.has(x.text),
      missing: [...new Set(x.chars.filter((c) => !lookup(c)))],
      answers,
      distractor: answers.length === 0,
    };
  });
  for (const x of list) {
    if (!x.missing.length || x.paired) continue;
    const which = x.chars.length === 1 ? `「${x.text}」` : `「${x.text}」的「${x.missing.join('」「')}」`;
    warnings.push(note('options', `${which}不在注音表裡，只能用「注音=${x.text}」配對`));
  }
  return {
    groups,
    options: list,
    errors,
    warnings,
    canStart: errors.length === 0 && groups.length > 0 && list.length > 0,
  };
}

/** 給 createGame 的資料：每組注音一種方塊（accepts：選了算對的選項），以及選項（照玩家選擇區的順序，自動加進來的在最後）。 */
export function roundConfig(analysis) {
  return {
    entries: analysis.groups.map((g) => ({ zhuyin: g.zhuyin, accepts: g.matches.slice() })),
    options: analysis.options.map((x) => x.text),
  };
}
