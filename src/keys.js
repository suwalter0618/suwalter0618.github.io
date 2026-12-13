/**
 * 遊戲畫面的實體鍵盤：數字鍵 1–9、0 按前 10 個選項；Esc、Shift+P 暫停。
 * 以 event.code（實體位置）為主，所以不受作業系統輸入法或鍵盤配置影響；組字中的事件一律忽略。
 * 純邏輯模組：不碰 DOM。
 */

/** 有數字鍵快捷鍵的選項數（1–9、0）。 */
export const SHORTCUT_COUNT = 10;

/** 第 index 個選項（從 0 算）的數字鍵；沒有快捷鍵時回傳 null。 */
export function shortcutLabel(index) {
  if (!Number.isInteger(index) || index < 0 || index >= SHORTCUT_COUNT) return null;
  return String((index + 1) % 10);
}

const digitIndex = (d) => (d === 0 ? 9 : d - 1);

/**
 * 把鍵盤事件轉成遊戲動作。
 * 回傳 null、{ type: 'pause', code, repeat } 或 { type: 'choose', index, code, repeat }（index 從 0 算）。
 */
export function gameKeyAction(ev) {
  if (!ev || ev.isComposing || ev.keyCode === 229) return null;
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return null;
  const code = typeof ev.code === 'string' ? ev.code : '';
  const key = typeof ev.key === 'string' ? ev.key : '';
  const base = { code, repeat: Boolean(ev.repeat) };
  if (code === 'Escape' || key === 'Escape' || key === 'Esc') return { ...base, type: 'pause' };
  if (ev.shiftKey && (code === 'KeyP' || ((!code || code === 'Unidentified') && /^p$/i.test(key)))) return { ...base, type: 'pause' };
  // 數字列用位置判斷（法文鍵盤要按 Shift 才是數字，也一樣）；九宮格只在 NumLock 開著（key 是數字）時才算。
  let m = /^Digit([0-9])$/.exec(code);
  if (m) return { ...base, type: 'choose', index: digitIndex(Number(m[1])) };
  m = /^Numpad([0-9])$/.exec(code);
  if (m) return /^[0-9]$/.test(key) ? { ...base, type: 'choose', index: digitIndex(Number(m[1])) } : null;
  if ((!code || code === 'Unidentified') && /^[0-9]$/.test(key)) return { ...base, type: 'choose', index: digitIndex(Number(key)) };
  return null;
}
