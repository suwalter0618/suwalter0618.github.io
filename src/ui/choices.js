/**
 * 遊戲畫面的選擇區：每個選項一個大按鈕（字級自動調整），桌機上前 10 個按鈕角落顯示數字鍵。
 * 按鈕在 pointerdown 就生效（反應快、不會搶走焦點），按鈕本身不能用 Tab 選到，
 * 所以實體鍵盤的空白鍵、Enter 不會意外「按到」選項；手指放開時瀏覽器補送的 click 在 touchend 取消，
 * 結束畫面剛好蓋在按鈕上時才不會被按到。
 */
import { shortcutLabel } from '../keys.js';
import { fitText } from './fit.js';

/** 答對（綠）／選錯（紅、搖一下）的閃動時間。 */
const FLASH_MS = 450;
const MIN_FONT_PX = 14;
const HARD_MIN_FONT_PX = 8;
const MAX_FONT_PX = 40;
/** 按鈕最矮的高度（手指一定點得到）。 */
const MIN_ROW_PX = 44;

/**
 * count 個選項排成 cols 欄、列和列之間 gap，要放進高 availH 的選擇區：每一列的高度。
 * 照原本的高度 full 放得下就是 full；放不下時是放得下的最大整數高度，但不低於 min；
 * 低於 min 才放得下（選項很多）時還是 full，在選擇區裡捲動。
 */
export function rowHeightToFit({ count, cols, availH, gap, full, min = MIN_ROW_PX }) {
  const rows = Math.ceil(count / Math.max(1, cols));
  if (rows < 1) return full;
  const h = Math.floor((availH - gap * (rows - 1)) / rows);
  if (h >= full) return full;
  return h >= min ? h : full;
}

/**
 * container：放按鈕的格子（CSS grid）。onChoose(text)：按了某個選項。
 * 回傳 { render(options), layout(), flash(text, 'correct'|'wrong'), reset(), debug() }。
 */
export function createChoices(container, { onChoose } = {}) {
  /** 選項文字 → { btn, label, w, h }（w、h：上次調整字級時按鈕的大小）。 */
  let items = new Map();
  const timers = new Map();

  function clearTimers() {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  }

  function fit(item, force = false) {
    const { btn, label } = item;
    const w = btn.clientWidth;
    const h = btn.clientHeight;
    if (!force && w === item.w && h === item.h) return;
    if (fitText(btn, label, { floor: MIN_FONT_PX, hardFloor: HARD_MIN_FONT_PX, ceiling: MAX_FONT_PX, fill: 0.62, noOrphan: true })) {
      item.w = w;
      item.h = h;
    }
  }

  /** 照 CSS 的按鈕高度差一點放不下時，每一列變矮一點，所有選項都看得到、不用捲動。 */
  function fitRows() {
    container.style.gridAutoRows = '';
    if (!items.size || container.scrollHeight <= container.clientHeight) return;
    const cs = getComputedStyle(container);
    const full = parseFloat(cs.gridAutoRows);
    const h = rowHeightToFit({
      count: items.size,
      cols: cs.gridTemplateColumns.split(' ').filter((t) => parseFloat(t) > 0).length,
      availH: container.getBoundingClientRect().height - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom),
      gap: parseFloat(cs.rowGap) || 0,
      full,
    });
    if (h < full) container.style.gridAutoRows = `${h}px`;
  }

  function layout() {
    fitRows();
    for (const item of items.values()) fit(item);
  }

  function render(options) {
    clearTimers();
    items = new Map();
    const buttons = options.map((text, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.tabIndex = -1;
      btn.className = 'choice';
      btn.dataset.option = text;
      btn.dataset.index = String(i);
      const label = document.createElement('span');
      label.className = 'choice-text';
      label.textContent = text;
      btn.append(label);
      const key = shortcutLabel(i);
      if (key) {
        const hint = document.createElement('span');
        hint.className = 'choice-key';
        hint.textContent = key;
        hint.setAttribute('aria-hidden', 'true');
        btn.append(hint);
        btn.classList.add('has-key');
        btn.title = `數字鍵 ${key}`;
      }
      btn.setAttribute('aria-label', text);
      items.set(text, { btn, label, w: 0, h: 0 });
      return btn;
    });
    container.replaceChildren(...buttons);
    container.dataset.count = String(options.length);
    container.scrollTop = 0;
    fitRows();
    for (const item of items.values()) fit(item, true);
  }

  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => layout()) : null;
  observer?.observe(container);
  // 每一列變矮以後選擇區的大小跟著內容走，畫面變大時不會通知 observer：視窗大小改變時也重排。
  window.addEventListener('resize', layout);

  function buttonOf(ev) {
    const btn = ev.target instanceof Element ? ev.target.closest('button.choice') : null;
    return btn && container.contains(btn) ? btn : null;
  }

  container.addEventListener('pointerdown', (ev) => {
    const btn = buttonOf(ev);
    if (!btn || (ev.pointerType === 'mouse' && ev.button !== 0)) return;
    ev.preventDefault();
    onChoose?.(btn.dataset.option);
  });
  // 輔助科技（螢幕閱讀器）按按鈕時只送 click（detail 是 0），沒有 pointerdown。
  container.addEventListener('click', (ev) => {
    const btn = buttonOf(ev);
    if (btn && ev.detail === 0) onChoose?.(btn.dataset.option);
  });
  container.addEventListener('touchend', (ev) => {
    if (buttonOf(ev) && ev.cancelable) ev.preventDefault();
  }, { passive: false });
  // 長按不要跳出選單或選取文字。
  container.addEventListener('contextmenu', (ev) => ev.preventDefault());

  return {
    render,
    layout,
    /** 答對：按鈕閃綠色；選錯：按鈕變紅、搖一下。 */
    flash(text, kind) {
      const item = items.get(text);
      if (!item) return;
      const { btn } = item;
      btn.classList.remove('correct', 'wrong');
      void btn.offsetWidth; // 重新觸發動畫
      btn.classList.add(kind);
      clearTimeout(timers.get(btn));
      timers.set(btn, setTimeout(() => {
        btn.classList.remove(kind);
        timers.delete(btn);
      }, FLASH_MS));
    },
    reset() {
      clearTimers();
      items = new Map();
      container.replaceChildren();
      container.style.gridAutoRows = '';
    },
    debug() {
      return { buttons: items.size, timers: timers.size, rowHeight: parseFloat(container.style.gridAutoRows) || null };
    },
  };
}
