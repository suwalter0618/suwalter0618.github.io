/**
 * 國字、讀音開關與設定存在 localStorage 的 "zhuyinDrop.v2"。讀寫失敗（例如無痕模式）時安靜地用預設值。
 * 第一次用 v2 時，從舊的 "zhuyinDrop.v1"（詞語版）搬設定；舊詞語裡有國字的才搬過來（見 migrateLegacyWords）。
 */
import { MAX_TOTAL, MIN_TOTAL } from './game.js';
import { isIdeograph, lookupReadings, parseHanziText } from './hanzi.js';

export const STORAGE_KEY = 'zhuyinDrop.v2';
export const LEGACY_STORAGE_KEY = 'zhuyinDrop.v1';
export const DEFAULT_CHARS = '你我他大小山水火人口日月';
export const SPEED_IDS = Object.freeze(['slow', 'medium', 'fast']);
export const DEFAULT_SETTINGS = Object.freeze({
  speed: 'slow',
  totalBlocks: null, // null = 自動：max(10, 字數 × 2)
  requireTones: true,
  showHint: false,
  sound: true,
});
/** 讀音開關最多記這麼多個字（每個字最多 MAX_DISABLED_PER_CHAR 個關掉的讀音）。 */
const MAX_DISABLED_CHARS = 5000;
const MAX_DISABLED_PER_CHAR = 16;
const MAX_TEXT = 20000;

const IDEOGRAPH_RE = /(?=\p{Script=Han})\p{Ideographic}/u;

export function clampTotal(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return null;
  return Math.min(MAX_TOTAL, Math.max(MIN_TOTAL, n));
}

export function sanitizeSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const bool = (v, d) => (typeof v === 'boolean' ? v : d);
  return {
    speed: SPEED_IDS.includes(s.speed) ? s.speed : DEFAULT_SETTINGS.speed,
    totalBlocks: s.totalBlocks === null || s.totalBlocks === undefined ? null : clampTotal(s.totalBlocks),
    requireTones: bool(s.requireTones, DEFAULT_SETTINGS.requireTones),
    showHint: bool(s.showHint, DEFAULT_SETTINGS.showHint),
    sound: bool(s.sound, DEFAULT_SETTINGS.sound),
  };
}

/** 讀音開關：{ 字: [關掉的讀音, …] }，只留合理的資料。 */
export function sanitizeDisabled(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let n = 0;
  for (const [ch, list] of Object.entries(raw)) {
    if (n >= MAX_DISABLED_CHARS) break;
    if (Array.from(ch).length !== 1 || !IDEOGRAPH_RE.test(ch) || !Array.isArray(list)) continue;
    const readings = [...new Set(list.filter((r) => typeof r === 'string' && r.length > 0 && r.length <= 8))].slice(0, MAX_DISABLED_PER_CHAR);
    if (readings.length) {
      out[ch] = readings;
      n += 1;
    }
  }
  return out;
}

/**
 * 舊版（v1）的詞語清單裡有國字的項目，換成 v2 的寫法；沒有就是 null。
 * v1 的標籤可以是任何文字（字數和音節數不一樣也只是提醒），所以只有在 v2 也完全沒問題時才照搬「詞=注音」：
 * 標籤全是國字、一個字配一個音節、沒有紅字也沒有黃字（讀音都在注音表上）。例如「蘋果=ㄆㄧㄥˊ ㄍㄨㄛˇ」。
 * 其他的只留標籤裡的國字，用注音表的讀音（「雅=ㄧˇㄚ」→「雅」、「小狗 汪汪=ㄒㄧㄠˇ ㄍㄡˇ」→「小狗汪汪」）；
 * 注音表查不到的字略過（舊的讀音不能用，搬過來會是紅字，一打開就不能開始）。
 */
export function migrateLegacyWords(words, { lookup = lookupReadings } = {}) {
  if (typeof words !== 'string') return null;
  const out = [];
  for (const raw of words.split(/[,，、;；\r\n﹐﹑﹔､]+/u)) {
    const item = raw.trim();
    if (!IDEOGRAPH_RE.test(item)) continue;
    const eq = item.search(/[=\uFF1D]/u);
    const label = (eq >= 0 ? item.slice(0, eq) : item).trim();
    if (eq >= 0 && label && Array.from(label).every(isIdeograph)) {
      const r = parseHanziText(item, { lookup });
      if (r.errors.length === 0 && r.warnings.length === 0 && r.entries.every((e) => e.source === 'override')) {
        out.push(item);
        continue;
      }
    }
    const chars = parseHanziText(label, { lookup }).entries.filter((e) => e.source === 'table').map((e) => e.char).join('');
    if (chars) out.push(chars);
  }
  return out.length ? out.join('，') : null;
}

function readJson(storage, key) {
  const text = storage?.getItem(key);
  if (!text) return null;
  const data = JSON.parse(text);
  return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
}

export function loadSaved(storage) {
  const fallback = () => ({ chars: DEFAULT_CHARS, disabled: {}, settings: { ...DEFAULT_SETTINGS }, firstVisit: true, migrated: false });
  try {
    const data = readJson(storage, STORAGE_KEY);
    if (data) {
      return {
        chars: typeof data.chars === 'string' ? data.chars.slice(0, MAX_TEXT) : DEFAULT_CHARS,
        disabled: sanitizeDisabled(data.disabled),
        settings: sanitizeSettings(data.settings),
        firstVisit: false,
        migrated: false,
      };
    }
  } catch {
    return fallback();
  }
  try {
    const old = readJson(storage, LEGACY_STORAGE_KEY);
    if (old) {
      return {
        chars: migrateLegacyWords(old.words)?.slice(0, MAX_TEXT) ?? DEFAULT_CHARS,
        disabled: {},
        settings: sanitizeSettings(old.settings),
        firstVisit: false,
        migrated: true,
      };
    }
  } catch {
    // 舊資料壞掉：當成第一次使用
  }
  return fallback();
}

export function saveState(storage, { chars, disabled, settings }) {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify({
      chars: String(chars ?? '').slice(0, MAX_TEXT),
      disabled: sanitizeDisabled(disabled),
      settings: sanitizeSettings(settings),
    }));
    return true;
  } catch {
    return false;
  }
}
