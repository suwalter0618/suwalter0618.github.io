/**
 * 設定畫面的大千注音鍵盤（打掉方塊區的注音用）。
 * 按鍵用 pointerdown 觸發（反應快、不會搶走 textarea 的焦點），按鍵本身不能用 Tab 選到。
 */
import { DAQIAN_ROWS, TONE_NAMES, isToneMark } from '../zhuyin.js';

const FLASH_MS = 140;

/** 最下面一排：等號（注音=國字）、空格（分開音節）、逗號（分開每一組）、刪除。 */
export const SETUP_EXTRA_KEYS = Object.freeze([
  { action: 'insert', text: '=', label: '=', aria: '等號（指定國字）', sub: '指定', className: 'key-action' },
  { action: 'insert', text: ' ', label: '空格', aria: '空格（分開音節）', className: 'key-action' },
  { action: 'insert', text: '，', label: '，', aria: '逗號（分開每一組）', sub: '下一組', className: 'key-action key-next' },
  { action: 'backspace', label: '⌫', aria: '刪除一個', className: 'key-action' },
]);

function keyButton(def) {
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
  btn.setAttribute('aria-label', def.aria ?? def.label);
  return btn;
}

/**
 * 在 container 裡建立鍵盤。
 * options: { extraKeys, onKey(def) }；def 是 { action: 'symbol'|'insert'|'backspace', symbol?, text? }。
 * 回傳 { destroy() }。
 */
export function buildKeyboard(container, { extraKeys = SETUP_EXTRA_KEYS, onKey } = {}) {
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
        className: tone ? 'key-tone' : 'key-letter',
      };
      rowEl.append(register(keyButton(def), def));
    }
    container.append(rowEl);
  });

  const extraRow = document.createElement('div');
  extraRow.className = 'key-row key-row-extra';
  for (const def of extraKeys) extraRow.append(register(keyButton(def), def));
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
  // 按鍵在 pointerdown 就已經生效；手指放開時瀏覽器補送的 click 不要再按到別的東西。
  function onTouchEnd(ev) {
    const btn = ev.target instanceof Element ? ev.target.closest('button.key') : null;
    if (btn && container.contains(btn) && ev.cancelable) ev.preventDefault();
  }
  container.addEventListener('touchend', onTouchEnd, { passive: false });
  // 長按不要跳出選單或選取文字。
  const stop = (ev) => ev.preventDefault();
  container.addEventListener('contextmenu', stop);

  return {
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
