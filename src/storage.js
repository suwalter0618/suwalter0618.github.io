/**
 * 兩個區的文字與設定存在 localStorage 的 "zhuyinDrop.v3"。讀寫失敗（例如無痕模式）時安靜地用預設值。
 * 第一次用 v3 時，從舊的 "zhuyinDrop.v2"（國字方塊版）或 "zhuyinDrop.v1"（詞語版）搬設定：
 * 速度（慢／中／快 → 落下時間 12／8／5 秒）、方塊總數、音效。舊版的字和詞是另一種玩法，不搬，兩個區用預設內容。
 * v3 存的兩個區都和以前的預設內容一字不差時（使用者都沒改過），兩區一起換成現在的預設內容；只要有一區改過，兩區都照原樣。
 */
import { FALL_SECONDS, MAX_TOTAL, MIN_TOTAL, clampFallSeconds } from './game.js';

export const STORAGE_KEY = 'zhuyinDrop.v3';
/** 舊版的 key，新的在前。 */
export const LEGACY_STORAGE_KEYS = Object.freeze(['zhuyinDrop.v2', 'zhuyinDrop.v1']);
export const DEFAULT_ZHUYIN = 'ㄋㄧˇ，ㄏㄠˇ，ㄏㄨㄛˇ，ㄔㄜ，ㄆㄧㄥˊ，ㄍㄨㄛˇ，ㄒㄧㄠˇ，ㄇㄠ';
export const DEFAULT_OPTIONS = '你，好，火，車，蘋，果，小，貓，大，象，汽';
/** 以前的預設內容（一組是一個好幾個音節的詞）：兩個區一組。 */
export const PREVIOUS_DEFAULTS = Object.freeze([
  Object.freeze({ zhuyin: 'ㄋㄧˇ ㄏㄠˇ，ㄏㄨㄛˇ ㄔㄜ，ㄆㄧㄥˊ ㄍㄨㄛˇ，ㄒㄧㄠˇ ㄇㄠ', options: '你好，火車，蘋果，小貓，大象，汽車' }),
]);
export const OPTION_ORDERS = Object.freeze(['fixed', 'shuffle']);
export const DEFAULT_SETTINGS = Object.freeze({
  fallSeconds: FALL_SECONDS.default,
  totalBlocks: null, // null = 自動：max(10, 注音組數 × 2)
  sound: true,
  optionOrder: 'shuffle',
});
/** 舊版的速度 → 落下時間（秒）。 */
export const LEGACY_SPEED_SECONDS = Object.freeze({ slow: 12, medium: 8, fast: 5 });
/** 兩個區的文字上限（UTF-16 長度，和 server.py 一樣）。 */
export const MAX_TEXT = 20000;

export function clampTotal(value) {
  if (value === null || value === undefined || typeof value === 'boolean' || String(value).trim() === '') return null;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return null;
  return Math.min(MAX_TOTAL, Math.max(MIN_TOTAL, n));
}

export function sanitizeSettings(raw) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    fallSeconds: typeof s.fallSeconds === 'number' ? clampFallSeconds(s.fallSeconds) ?? DEFAULT_SETTINGS.fallSeconds : DEFAULT_SETTINGS.fallSeconds,
    totalBlocks: s.totalBlocks === null || s.totalBlocks === undefined ? null : clampTotal(s.totalBlocks),
    sound: typeof s.sound === 'boolean' ? s.sound : DEFAULT_SETTINGS.sound,
    optionOrder: OPTION_ORDERS.includes(s.optionOrder) ? s.optionOrder : DEFAULT_SETTINGS.optionOrder,
  };
}

/** 舊版（v1、v2）的設定：速度換成落下時間；方塊總數、音效照搬；其他（聲調、注音提示）沒有用了。 */
export function migrateLegacySettings(raw) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return sanitizeSettings({
    fallSeconds: Object.hasOwn(LEGACY_SPEED_SECONDS, s.speed) ? LEGACY_SPEED_SECONDS[s.speed] : undefined,
    totalBlocks: s.totalBlocks,
    sound: s.sound,
  });
}

/**
 * 兩個區都還是以前的預設內容（一字不差）時，兩區一起換成現在的預設內容；只要有一區改過，兩區都照原樣。
 * localStorage 和遊戲資料夾的存檔都用這個規則。
 */
export function replaceOldDefaults(zhuyin, options) {
  const old = PREVIOUS_DEFAULTS.some((d) => d.zhuyin === zhuyin && d.options === options);
  return old ? { zhuyin: DEFAULT_ZHUYIN, options: DEFAULT_OPTIONS, replaced: true } : { zhuyin, options, replaced: false };
}

function readJson(storage, key) {
  const text = storage?.getItem(key);
  if (!text) return null;
  const data = JSON.parse(text);
  return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
}

/**
 * 讀不到、壞掉的資料都不會丟出錯誤：依序試 v3、v2、v1，都沒有就是第一次使用。
 * defaultsUpdated：v3 存的兩個區都是以前的預設內容，換成了現在的預設內容。
 */
export function loadSaved(storage) {
  const text = (v, d) => (typeof v === 'string' ? v.slice(0, MAX_TEXT) : d);
  try {
    const data = readJson(storage, STORAGE_KEY);
    if (data) {
      const { zhuyin, options, replaced } = replaceOldDefaults(text(data.zhuyin, DEFAULT_ZHUYIN), text(data.options, DEFAULT_OPTIONS));
      return {
        zhuyin,
        options,
        settings: sanitizeSettings(data.settings),
        firstVisit: false,
        migrated: false,
        defaultsUpdated: replaced,
      };
    }
  } catch {
    // 壞掉的 v3：看看有沒有舊版的設定
  }
  for (const key of LEGACY_STORAGE_KEYS) {
    try {
      const old = readJson(storage, key);
      if (old) {
        return { zhuyin: DEFAULT_ZHUYIN, options: DEFAULT_OPTIONS, settings: migrateLegacySettings(old.settings), firstVisit: false, migrated: true, defaultsUpdated: false };
      }
    } catch {
      // 壞掉的舊資料：略過
    }
  }
  return { zhuyin: DEFAULT_ZHUYIN, options: DEFAULT_OPTIONS, settings: { ...DEFAULT_SETTINGS }, firstVisit: true, migrated: false, defaultsUpdated: false };
}

export function saveState(storage, { zhuyin, options, settings }) {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify({
      zhuyin: String(zhuyin ?? '').slice(0, MAX_TEXT),
      options: String(options ?? '').slice(0, MAX_TEXT),
      settings: sanitizeSettings(settings),
    }));
    return true;
  } catch {
    return false;
  }
}
