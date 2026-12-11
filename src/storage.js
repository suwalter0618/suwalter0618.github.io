/** 詞語與設定存在 localStorage 的 "zhuyinDrop.v1"。讀寫失敗（例如無痕模式）時安靜地用預設值。 */
import { MAX_TOTAL, MIN_TOTAL } from './game.js';

export const STORAGE_KEY = 'zhuyinDrop.v1';
export const DEFAULT_WORDS = 'ㄋㄧˇ,ㄏㄠˇ,ㄏㄨㄛˇ,ㄔㄜ,ㄆㄧㄥˊ,ㄍㄨㄛˇ,ㄒㄧㄠˇ,ㄇㄠ',ㄌㄠˇ,ㄕㄨˇ,ㄇㄧㄢˋ,ㄅㄠ;
export const SPEED_IDS = Object.freeze(['slow', 'medium', 'fast']);
export const DEFAULT_SETTINGS = Object.freeze({
  speed: 'slow',
  totalBlocks: null, // null = 自動：max(10, 詞語數 × 2)
  requireTones: true,
  showHint: false,
  sound: true,
});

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

export function loadSaved(storage) {
  const fallback = { words: DEFAULT_WORDS, settings: { ...DEFAULT_SETTINGS }, firstVisit: true };
  try {
    const text = storage?.getItem(STORAGE_KEY);
    if (!text) return fallback;
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object') return fallback;
    return {
      words: typeof data.words === 'string' ? data.words : DEFAULT_WORDS,
      settings: sanitizeSettings(data.settings),
      firstVisit: false,
    };
  } catch {
    return fallback;
  }
}

export function saveState(storage, { words, settings }) {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify({ words: String(words ?? ''), settings: sanitizeSettings(settings) }));
    return true;
  } catch {
    return false;
  }
}
