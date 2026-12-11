/**
 * 注音符號表、大千鍵盤配置、正規化、詞語清單解析與比對工具。
 * 純邏輯模組：不碰 DOM，可以直接用 node:test 測試。
 */

export const INITIALS = Object.freeze(Array.from('ㄅㄆㄇㄈㄉㄊㄋㄌㄍㄎㄏㄐㄑㄒㄓㄔㄕㄖㄗㄘㄙ'));
export const MEDIALS = Object.freeze(Array.from('ㄧㄨㄩ'));
export const FINALS = Object.freeze(Array.from('ㄚㄛㄜㄝㄞㄟㄠㄡㄢㄣㄤㄥㄦ'));

export const TONE2 = '\u02CA'; // ˊ
export const TONE3 = '\u02C7'; // ˇ
export const TONE4 = '\u02CB'; // ˋ
export const NEUTRAL_TONE = '\u02D9'; // ˙
export const FIRST_TONE = '\u02C9'; // ˉ（一聲，比對時忽略）
export const TONE_MARKS = Object.freeze([TONE2, TONE3, TONE4, NEUTRAL_TONE]);

/** 聲調鍵的中文名稱（畫面鍵盤與無障礙標籤用）。 */
export const TONE_NAMES = Object.freeze({
  [FIRST_TONE]: '一聲',
  [TONE2]: '二聲',
  [TONE3]: '三聲',
  [TONE4]: '四聲',
  [NEUTRAL_TONE]: '輕聲',
});

const TONE_SET = new Set(TONE_MARKS);
const TONE_RE = /[\u02CA\u02C7\u02CB\u02D9]/gu;
const RANK = new Map([
  ...INITIALS.map((c) => [c, 0]),
  ...MEDIALS.map((c) => [c, 1]),
  ...FINALS.map((c) => [c, 2]),
]);
/** 可以單獨成為一個音的聲母（空韻）。 */
const BARE_INITIALS = new Set(Array.from('ㄓㄔㄕㄖㄗㄘㄙ'));
const PALATALS = new Set(Array.from('ㄐㄑㄒ'));
const FRONT_MEDIALS = new Set(['ㄧ', 'ㄩ']);

/** 注音字母（U+3105–U+3129，不含聲調）。 */
export function isLetter(ch) {
  return RANK.has(ch);
}

export function isToneMark(ch) {
  return TONE_SET.has(ch);
}

// ---------------------------------------------------------------------------
// 大千鍵盤

export const DAQIAN_ROWS = Object.freeze(
  [
    `ㄅㄉ${TONE3}${TONE4}ㄓ${TONE2}${NEUTRAL_TONE}ㄚㄞㄢㄦ`,
    'ㄆㄊㄍㄐㄔㄗㄧㄛㄟㄣ',
    'ㄇㄋㄎㄑㄕㄘㄨㄜㄠㄤ',
    'ㄈㄌㄏㄒㄖㄙㄩㄝㄡㄥ',
  ].map((row) => Object.freeze(Array.from(row))),
);

/** 與 DAQIAN_ROWS 位置對應的實體鍵（美式鍵盤上的字）。 */
export const DAQIAN_KEY_ROWS = Object.freeze(
  ['1234567890-', 'qwertyuiop', 'asdfghjkl;', 'zxcvbnm,./'].map((row) => Object.freeze(Array.from(row))),
);

const PUNCT_CODES = { '-': 'Minus', ';': 'Semicolon', ',': 'Comma', '.': 'Period', '/': 'Slash' };

function codeForKey(k) {
  if (/^[a-z]$/.test(k)) return `Key${k.toUpperCase()}`;
  if (/^[0-9]$/.test(k)) return `Digit${k}`;
  return PUNCT_CODES[k];
}

const pairs = DAQIAN_KEY_ROWS.flatMap((row, r) => row.map((k, i) => [k, DAQIAN_ROWS[r][i]]));

/** KeyboardEvent.code → 注音符號。 */
export const DAQIAN_BY_CODE = Object.freeze(Object.fromEntries(pairs.map(([k, s]) => [codeForKey(k), s])));
/** KeyboardEvent.key（小寫）→ 注音符號，在拿不到 code 時備用。 */
export const DAQIAN_BY_KEY = Object.freeze(Object.fromEntries(pairs));
/** 注音符號 → 實體鍵標示（畫面鍵盤角落的小字）。 */
export const KEY_LABEL_FOR_SYMBOL = Object.freeze(Object.fromEntries(pairs.map(([k, s]) => [s, k])));
/** 注音符號 → KeyboardEvent.code。 */
export const CODE_FOR_SYMBOL = Object.freeze(Object.fromEntries(pairs.map(([k, s]) => [s, codeForKey(k)])));

/**
 * 把實體鍵盤事件轉成遊戲動作。
 * 以 event.code（實體位置）為主，所以不受作業系統輸入法影響；組字中的事件一律忽略。
 * 回傳 null 或 { type: 'symbol' | 'backspace' | 'confirm' | 'clear' | 'pause', symbol?, code, repeat }。
 */
export function keyAction(ev) {
  if (!ev || ev.isComposing || ev.keyCode === 229) return null;
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return null;
  const code = typeof ev.code === 'string' ? ev.code : '';
  const key = typeof ev.key === 'string' ? ev.key : '';
  const base = { code, repeat: Boolean(ev.repeat) };
  if (code === 'Escape' || key === 'Escape' || key === 'Esc') return { ...base, type: 'pause' };
  if (code === 'Backspace' || key === 'Backspace') return { ...base, type: 'backspace' };
  if (code === 'Enter' || code === 'NumpadEnter' || key === 'Enter') return { ...base, type: 'confirm' };
  if (code === 'Delete' || key === 'Delete' || key === 'Del') return { ...base, type: 'clear' };
  if (code === 'KeyP' && ev.shiftKey) return { ...base, type: 'pause' };
  if (code === 'Space' || key === ' ' || key === 'Spacebar') return { ...base, type: 'symbol', symbol: FIRST_TONE };
  if (DAQIAN_BY_CODE[code]) return { ...base, type: 'symbol', symbol: DAQIAN_BY_CODE[code] };
  if (!code || code === 'Unidentified') {
    const byKey = DAQIAN_BY_KEY[key.toLowerCase()];
    if (byKey) return { ...base, type: 'symbol', symbol: byKey };
  }
  // 有些虛擬鍵盤或輸入法直接送出注音字元。
  // 有實體位置（code）的鍵只接受真正的注音符號；長得像的字（` ´ 一…）只在拿不到 code 時才轉換，
  // 否則 1 左邊的 ` 鍵會變成 ˋ，教出不是大千的打法。
  if (code && code !== 'Unidentified') {
    if (key === FIRST_TONE) return { ...base, type: 'symbol', symbol: FIRST_TONE };
    if (isLetter(key) || isToneMark(key)) return { ...base, type: 'symbol', symbol: key };
    return null;
  }
  if (isFirstToneMark(key)) return { ...base, type: 'symbol', symbol: FIRST_TONE };
  const mapped = mapChars(key);
  if (mapped.length === 1 && (isLetter(mapped) || isToneMark(mapped))) return { ...base, type: 'symbol', symbol: mapped };
  return null;
}

// ---------------------------------------------------------------------------
// 正規化

const LOOKALIKES = new Map([
  ['\u4E00', 'ㄧ'], // 國字「一」→ 注音 ㄧ
  ['\u00B4', TONE2], // ´
  ['\u0301', TONE2], // 組合用尖音符
  ['\u02B9', TONE2], // ʹ
  ['\u2032', TONE2], // ′
  ['\u0060', TONE4], // `
  ['\uFF40', TONE4], // ｀
  ['\u0300', TONE4], // 組合用抑音符
  ['\u030C', TONE3], // 組合用抑揚符
  ['\u00B7', NEUTRAL_TONE], // ·
  ['\u30FB', NEUTRAL_TONE], // ・
  ['\u2022', NEUTRAL_TONE], // •
  ['\uFF65', NEUTRAL_TONE], // ･
  ['\u2027', NEUTRAL_TONE], // ‧
  ['\u2219', NEUTRAL_TONE], // ∙
  ['\u22C5', NEUTRAL_TONE], // ⋅
  ['\u0307', NEUTRAL_TONE], // 組合用上點
]);
/** 一聲符號（ˉ ¯ 組合長音符 ￣）：比對時直接拿掉。 */
const FIRST_TONE_LIKE = new Set([FIRST_TONE, '\u00AF', '\u0304', '\uFFE3']);
/** 一聲符號與看不見的字元：直接拿掉。 */
const DROPPED = new Set([...FIRST_TONE_LIKE, '\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF']);

/** 是不是一聲符號（或長得像的符號）。 */
export function isFirstToneMark(ch) {
  return FIRST_TONE_LIKE.has(ch);
}
const SPACE_RE = /\s/u;

/**
 * 逐字替換相似字元（一→ㄧ、各種聲調替代符號），拿掉一聲符號，
 * 所有空白（含全形空白）變成單一半形空格並去頭尾。不改變字的順序。
 * firstToneBreaks 為 true 時，一聲符號換成空格（音節分界）而不是直接拿掉：
 * 一聲符號一定是一個音節的結尾，後面的 ˙ 只能屬於下一個音節。
 */
export function mapChars(str, { firstToneBreaks = false } = {}) {
  let out = '';
  for (const ch of String(str ?? '')) {
    if (firstToneBreaks && FIRST_TONE_LIKE.has(ch)) {
      out += ' ';
      continue;
    }
    if (DROPPED.has(ch)) continue;
    if (SPACE_RE.test(ch)) {
      out += ' ';
      continue;
    }
    out += LOOKALIKES.get(ch) ?? ch;
  }
  return out.replace(/ {2,}/g, ' ').trim();
}

export function stripTones(str) {
  return String(str ?? '').replace(TONE_RE, '');
}

/**
 * 把已替換過的字串切成音節：[聲母]?[介音]?[韻母]?[聲調]?。
 * 空格一定是音節分界；沒有空格時用「聲母 < 介音 < 韻母」的順序貪婪切分。
 * 輕聲 ˙ 可以寫在音節前或後：出現在字串開頭、空格後或已有聲調的音節後時，視為下一個音節的前置輕聲；
 * 緊接在沒有聲調的音節後面時，視為該音節的輕聲——除非後面沒有空格、緊接著另一個沒有聲調的音節
 * （例如 ㄇㄚ˙ㄇㄚ）：這時照課本的寫法（˙ 寫在音節前面）算後面那個音節的輕聲（ㄇㄚ ㄇㄚ˙）。
 * 每個音節會記下分界是不是猜的（guessed：沒有空格也沒有聲調，只因為順序切開）、
 * ˙ 是不是從前一個音節移過來的（movedNeutral），讓 chunkIssues() 提醒。
 */
function segment(mapped) {
  const out = [];
  let cur = null;
  let pre = false;
  const close = () => {
    if (cur) out.push(cur);
    cur = null;
  };
  for (const chunk of mapped.split(' ')) {
    const chunkStart = out.length;
    for (const ch of chunk) {
      if (RANK.has(ch)) {
        const rank = RANK.get(ch);
        const untoned = Boolean(cur && !cur.other && cur.body && cur.tones.length === 0);
        if (untoned && rank > cur.rank) {
          cur.body += ch;
          cur.rank = rank;
        } else {
          close();
          cur = { pre, body: ch, rank, tones: [], other: false, guessed: untoned };
          pre = false;
        }
      } else if (TONE_SET.has(ch)) {
        if (ch === NEUTRAL_TONE) {
          if (cur && !cur.other && cur.body && cur.tones.length === 0 && !cur.pre) {
            cur.tones.push(ch);
            cur.postNeutral = true;
          } else {
            close();
            if (pre) out.push({ pre: true, body: '', rank: -1, tones: [], other: false });
            pre = true;
          }
        } else if (cur && !cur.other && cur.body) {
          cur.tones.push(ch); // 第二個聲調也收進來，之後由 syllableIssues() 警告
        } else {
          close();
          out.push({ pre, body: '', rank: -1, tones: [ch], other: false });
          pre = false;
        }
      } else {
        close();
        out.push({ pre: false, body: ch, rank: -1, tones: [], other: true });
      }
    }
    close();
    // 同一段（沒有空格）裡「沒有聲調的音節 ˙ 沒有聲調的音節」：˙ 移到後面那個音節。
    for (let i = chunkStart; i < out.length - 1; i += 1) {
      const a = out[i];
      const b = out[i + 1];
      if (a.postNeutral && a.tones.length === 1 && !b.other && b.body && b.tones.length === 0 && !b.pre) {
        a.tones = [];
        a.postNeutral = false;
        b.pre = true;
        b.movedNeutral = true;
      }
    }
  }
  if (pre) out.push({ pre: true, body: '', rank: -1, tones: [], other: false });
  return out;
}

/** 音節的標準寫法：輕聲一律放在音節後面。 */
function canonical(s) {
  return s.body + s.tones.join('') + (s.pre ? NEUTRAL_TONE : '');
}

/** 切音節用的替換：一聲符號當成音節分界。 */
const mapForSegment = (str) => mapChars(str, { firstToneBreaks: true });

/** 切成標準音節字串陣列，例如 '˙ㄉㄜ' → ['ㄉㄜ˙']、'ㄏㄨㄛˇㄔㄜ' → ['ㄏㄨㄛˇ', 'ㄔㄜ']、'ㄇㄚˉ˙ㄇㄚ' → ['ㄇㄚ', 'ㄇㄚ˙']。 */
export function splitSyllables(str) {
  return segment(mapForSegment(str)).map(canonical);
}

/**
 * 正規化注音：替換相似字元、拿掉一聲、輕聲移到音節後。
 * 預設回傳比對用字串（沒有空格）；keepSpaces 為 true 時以空格分隔音節（顯示用）。
 */
export function normalize(str, { keepSpaces = false } = {}) {
  return splitSyllables(str).join(keepSpaces ? ' ' : '');
}

function syllableIssues(s) {
  const text = canonical(s);
  if (s.other) return [];
  if (!s.body) return [`「${text}」前面沒有注音`];
  const issues = [];
  if (s.tones.length + (s.pre ? 1 : 0) > 1) issues.push(`「${text}」有兩個聲調`);
  const letters = Array.from(s.body);
  const [first, second] = letters;
  if (letters.length === 1 && RANK.get(first) === 0 && !BARE_INITIALS.has(first)) {
    issues.push(`「${first}」通常不會單獨成為一個音`);
  }
  if (letters.length > 1 && PALATALS.has(first) && !FRONT_MEDIALS.has(second)) {
    issues.push(`「${s.body}」：「${first}」後面通常要接「ㄧ」或「ㄩ」`);
  }
  if (letters.length > 1 && BARE_INITIALS.has(first) && FRONT_MEDIALS.has(second)) {
    issues.push(`「${s.body}」：「${first}」後面不會接「${second}」`);
  }
  if (letters.length > 1 && letters.includes('ㄦ')) issues.push(`「${s.body}」：「ㄦ」通常單獨成為一個音`);
  return issues;
}

/**
 * 沒有空格時切音節要用猜的，猜錯的機會大的地方給提醒：
 * - 沒有聲調的音節後面接著沒有聲母的音節（ㄍㄚㄨ → ㄍㄚ ㄨ），常常是介音和韻母寫反了（ㄍㄨㄚ）；
 *   後面單獨的 ㄦ（兒化，ㄏㄨㄚㄦ）不算。
 * - ˙ 夾在兩個沒有聲調的音節中間（ㄇㄚ˙ㄇㄚ），不確定屬於哪一個。
 */
function chunkIssues(segs) {
  const issues = [];
  segs.forEach((b, i) => {
    const a = segs[i - 1];
    if (!a) return;
    const pair = `${canonical(a)} ${canonical(b)}`;
    if (b.guessed && RANK.get(b.body[0]) > 0 && b.body !== 'ㄦ') {
      issues.push(`「${canonical(a)}${canonical(b)}」會分成「${pair}」兩個音節；如果是一個音，請檢查符號的順序，如果是兩個音節，請用空格分開`);
    }
    if (b.movedNeutral) {
      const written = `${a.body}${NEUTRAL_TONE}${b.body}`;
      issues.push(`「${written}」的「${NEUTRAL_TONE}」可能屬於前面或後面的音節，現在當成「${pair}」；如果是「${a.body}${NEUTRAL_TONE} ${b.body}」，請用空格分開音節`);
    }
  });
  return issues;
}

function segmentIssues(segs) {
  return [...segs.flatMap(syllableIssues), ...chunkIssues(segs)];
}

/**
 * 音節合理性檢查（不會擋住開始，只給黃色提醒）。
 * 傳入一段注音，回傳每個看起來怪怪的地方的說明；空陣列表示沒問題。
 */
export function checkSyllables(str) {
  return segmentIssues(segment(mapForSegment(str)));
}

// ---------------------------------------------------------------------------
// 詞語清單

const SEPARATOR_RE = /[,\uFF0C\u3001;\uFF1B\r\n\uFE50\uFE51\uFE54\uFF64]+/u; // , ， 、 ; ； 換行 ﹐ ﹑ ﹔ ､
const EQUALS_RE = /[=\uFF1D]/u; // = ＝
const HAN_RE = /\p{Script=Han}/u;
const ALL_HAN_RE = /^\p{Script=Han}+$/u;
const VISIBLE_RE = /[\p{L}\p{N}\p{P}\p{S}]/u;
const LONG_LABEL = 8;
/** 沒有標籤時，超過這麼多音節就提醒字會變小。 */
const LONG_ZHUYIN = 6;

function showChar(ch) {
  return VISIBLE_RE.test(ch) ? ch : `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
}

/**
 * 解析詞語清單。
 * 詞語之間用 , ， 、 ; ； 或換行分隔；每個詞語是「注音」或「標籤=注音」（也接受全形 ＝）。
 * 回傳 { entries, errors, warnings }；errors 不為空時不能開始遊戲。
 */
export function parseWordList(text) {
  const items = String(text ?? '')
    .split(SEPARATOR_RE)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const entries = [];
  const errors = [];
  const warnings = [];
  const seen = new Map();

  items.forEach((raw, i) => {
    const index = i + 1;
    const fail = (reason) => errors.push({ index, raw, reason, message: `第 ${index} 個「${raw}」：${reason}` });
    const eq = raw.search(EQUALS_RE);
    const label = eq >= 0 ? raw.slice(0, eq).trim().replace(/\s+/gu, ' ') : '';
    const zhuyinPart = eq >= 0 ? raw.slice(eq + 1) : raw;
    const mapped = mapForSegment(zhuyinPart);

    const bad = [...new Set(Array.from(mapped).filter((ch) => ch !== ' ' && !RANK.has(ch) && !TONE_SET.has(ch)))];
    if (bad.length) {
      let reason = `有不是注音的字元：${bad.map((ch) => `「${showChar(ch)}」`).join('')}`;
      if (!label && eq < 0 && bad.some((ch) => HAN_RE.test(ch))) {
        reason += '。要在方塊上顯示國字，請寫成「國字=注音」，例如「蘋果=ㄆㄧㄥˊ ㄍㄨㄛˇ」';
      }
      fail(reason);
      return;
    }
    const compact = mapped.replace(/ /g, '');
    if (!compact) {
      fail('沒有注音');
      return;
    }
    if (!Array.from(compact).some((ch) => RANK.has(ch))) {
      fail('只有聲調符號，沒有注音');
      return;
    }

    const segs = segment(mapped);
    const syllables = segs.map(canonical);
    const key = syllables.join('');
    const structure = chunkIssues(segs);
    const entryWarnings = [...segs.flatMap(syllableIssues), ...structure];
    // 標籤全是國字時，一個字一個音節；數目不一樣通常是注音寫錯了（猜錯分界的已經提醒過，不重複）。
    const han = label.replace(/\s+/gu, '');
    if (!structure.length && ALL_HAN_RE.test(han) && Array.from(han).length !== syllables.length) {
      entryWarnings.push(`「${label}」有 ${Array.from(han).length} 個字，注音卻是 ${syllables.length} 個音節「${syllables.join(' ')}」，請檢查注音`);
    }
    if (eq >= 0 && !label) entryWarnings.push(`「${raw[eq]}」前面沒有標籤，方塊上會顯示注音`);
    if (Array.from(label).length > LONG_LABEL) entryWarnings.push('標籤比較長，方塊上的字會變小');
    if (!label && syllables.length > LONG_ZHUYIN) entryWarnings.push('注音比較長，方塊上的字會變小');
    const dupKey = `${label}\u0000${key}`;
    if (seen.has(dupKey)) entryWarnings.push(`和第 ${seen.get(dupKey)} 個重複`);
    else seen.set(dupKey, index);

    for (const reason of entryWarnings) warnings.push({ index, raw, reason, message: `第 ${index} 個「${raw}」：${reason}` });
    entries.push({ index, raw, label, zhuyin: syllables.join(' '), syllables, key, warnings: entryWarnings });
  });

  return { entries, errors, warnings };
}

// ---------------------------------------------------------------------------
// 比對

/** 正規化玩家輸入：替換相似字元、拿掉空白與一聲；不需要聲調時拿掉所有聲調。不調整輕聲位置（打字途中無法判斷）。 */
export function normalizeTyped(raw, requireTones = true) {
  const s = mapChars(raw).replace(/ /g, '');
  return requireTones ? s : stripTones(s);
}

const MAX_NEUTRAL_VARIANTS = 6;
const isMovableNeutral = (syl) => syl.length > 1 && syl.endsWith(NEUTRAL_TONE) && RANK.has(syl[0]);

/**
 * 一個答案所有可以接受的打法。
 * 輕聲音節可以先打 ˙ 再打音節，也可以最後打 ˙；不需要聲調時只有一種（拿掉所有聲調）。
 */
export function answerVariants(syllables, requireTones = true) {
  const list = Array.isArray(syllables) ? syllables : splitSyllables(syllables);
  if (!requireTones) return [stripTones(list.join(''))];
  const movable = list.filter(isMovableNeutral).length;
  let variants = [''];
  for (const syl of list) {
    const forms = [syl];
    if (movable <= MAX_NEUTRAL_VARIANTS && isMovableNeutral(syl)) forms.push(NEUTRAL_TONE + syl.slice(0, -1));
    variants = variants.flatMap((v) => forms.map((f) => v + f));
  }
  return [...new Set(variants)];
}

/**
 * 比較正規化後的輸入與答案：
 * 'exact' 完全相同、'prefix' 輸入是答案嚴格的開頭、'none' 都不是。
 */
export function compareToAnswer(typed, variants) {
  if (!typed) return 'none';
  let prefix = false;
  for (const v of variants) {
    if (v === typed) return 'exact';
    if (v.length > typed.length && v.startsWith(typed)) prefix = true;
  }
  return prefix ? 'prefix' : 'none';
}
