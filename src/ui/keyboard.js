/**
 * 畫面上的大千注音鍵盤。遊戲畫面和設定畫面共用。
 * 按鍵用 pointerdown 觸發（反應快、不會搶走焦點），按鍵本身不能用 Tab 選到，
 * 所以實體鍵盤的空白鍵、Enter 不會意外「按到」畫面上的鍵。
 */
import { DAQIAN_ROWS, FIRST_TONE, KEY_LABEL_FOR_SYMBOL, TONE_NAMES, isToneMark } from '../zhuyin.js';

const FLASH_MS = 140;

/** 遊戲畫面最下面一排。hint 是對應的實體鍵（桌機才顯示），title 再附上鍵帽上的英文名稱。 */
export const GAME_EXTRA_KEYS = Object.freeze([
  { action: 'symbol', symbol: FIRST_TONE, label: '一聲', hint: '空白鍵', title: '一聲（空白鍵 Space）', className: 'key-tone key-tone1' },
  { action: 'backspace', label: '⌫', aria: '刪除一個', hint: '退格鍵', title: '刪除一個（退格鍵 Backspace）', className: 'key-action' },
  { action: 'clear', label: '清除', hint: '刪除鍵', title: '清除（刪除鍵 Delete）', className: 'key-action' },
  { action: 'confirm', label: '確定', hint: '輸入鍵', title: '確定（輸入鍵 Enter）', className: 'key-action key-confirm' },
]);

/** 設定畫面最下面一排（指定讀音「字=注音」用）。 */
export const SETUP_EXTRA_KEYS = Object.freeze([
  { action: 'insert', text: '=', label: '=', aria: '等號（指定讀音）', sub: '指定', className: 'key-action' },
  { action: 'insert', text: '/', label: '/', aria: '斜線（另一個讀音）', sub: '另一個', className: 'key-action' },
  { action: 'insert', text: ' ', label: '空格', aria: '空格（分開音節）', className: 'key-action' },
  { action: 'insert', text: '，', label: '，', aria: '逗號（分開）', sub: '分開', className: 'key-action key-next' },
  { action: 'backspace', label: '⌫', aria: '刪除一個', className: 'key-action' },
]);

function keyButton(def, { showHints }) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.tabIndex = -1;
  btn.className = `key ${def.className ?? ''}`.trim();
  btn.dataset.action = def.action;
  if (def.symbol) btn.dataset.symbol = def.symbol;
  const main = document.createElement('span');
  main.className = 'key-main';
  main.textContent = def.label;
  btn.append(main);
  if (def.sub) {
    const sub = document.createElement('span');
    sub.className = 'key-sub';
    sub.textContent = def.sub;
    btn.append(sub);
  }
  if (showHints && def.hint) {
    const hint = document.createElement('span');
    hint.className = 'key-hint';
    hint.textContent = def.hint;
    hint.setAttribute('aria-hidden', 'true');
    btn.append(hint);
  }
  btn.setAttribute('aria-label', def.aria ?? def.label);
  if (showHints && def.title) btn.title = def.title;
  return btn;
}

/**
 * 在 container 裡建立鍵盤。
 * options: { extraKeys, showHints, onKey(def) }；def 是 { action, symbol?, text? }。
 * 回傳 { flash(id), destroy() }，id 是注音符號或動作名稱（backspace/clear/confirm）。
 */
export function buildKeyboard(container, { extraKeys = GAME_EXTRA_KEYS, showHints = false, onKey } = {}) {
  container.replaceChildren();
  container.classList.add('keyboard');
  const defs = new Map();
  let nextKey = 0;
  const register = (btn, def) => {
    const id = String(nextKey);
    nextKey += 1;
    btn.dataset.keyId = id;
    defs.set(id, def);
    return btn;
  };

  DAQIAN_ROWS.forEach((row, r) => {
    const rowEl = document.createElement('div');
    rowEl.className = `key-row key-row-${r + 1}${row.length < 11 ? ' key-row-offset' : ''}`;
    for (const symbol of row) {
      const tone = isToneMark(symbol);
      const def = {
        action: 'symbol',
        symbol,
        label: symbol,
        sub: tone ? TONE_NAMES[symbol] : undefined,
        aria: tone ? `${symbol} ${TONE_NAMES[symbol]}` : symbol,
        hint: KEY_LABEL_FOR_SYMBOL[symbol]?.toUpperCase(),
        className: tone ? 'key-tone' : 'key-letter',
      };
      rowEl.append(register(keyButton(def, { showHints }), def));
    }
    container.append(rowEl);
  });

  const extraRow = document.createElement('div');
  extraRow.className = 'key-row key-row-extra';
  for (const def of extraKeys) extraRow.append(register(keyButton(def, { showHints }), def));
  container.append(extraRow);

  const timers = new Map();
  function flashButton(btn) {
    btn.classList.add('pressed');
    clearTimeout(timers.get(btn));
    timers.set(btn, setTimeout(() => {
      btn.classList.remove('pressed');
      timers.delete(btn);
    }, FLASH_MS));
  }

  function onPointerDown(ev) {
    const btn = ev.target instanceof Element ? ev.target.closest('button.key') : null;
    if (!btn || !container.contains(btn)) return;
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    ev.preventDefault();
    const def = defs.get(btn.dataset.keyId);
    if (!def || btn.disabled) return;
    flashButton(btn);
    onKey?.(def);
  }
  container.addEventListener('pointerdown', onPointerDown);
  // 按鍵在 pointerdown 就已經生效；手指放開時瀏覽器還會補送一個 click，
  // 如果這時鍵盤上面已經蓋了別的東西（例如結束畫面的按鈕），那個 click 會按到它。所以在 touchend 取消。
  function onTouchEnd(ev) {
    const btn = ev.target instanceof Element ? ev.target.closest('button.key') : null;
    if (btn && container.contains(btn) && ev.cancelable) ev.preventDefault();
  }
  container.addEventListener('touchend', onTouchEnd, { passive: false });
  // 長按不要跳出選單或選取文字。
  const stop = (ev) => ev.preventDefault();
  container.addEventListener('contextmenu', stop);

  return {
    flash(id) {
      const sel = isToneMark(id) || id === FIRST_TONE || id.length === 1
        ? `button.key[data-symbol="${id}"]`
        : `button.key[data-action="${id}"]`;
      const btn = container.querySelector(sel);
      if (btn) flashButton(btn);
    },
    destroy() {
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('touchend', onTouchEnd);
      container.removeEventListener('contextmenu', stop);
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      container.replaceChildren();
    },
  };
}
