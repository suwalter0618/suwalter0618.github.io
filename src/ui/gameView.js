/**
 * 遊戲畫面的 DOM 繪製：方塊（絕對定位 + CSS transform）和 HUD。
 * 畫面完全由 game.getState() 決定；事件只用來播放飛走、落地這類動畫。
 */
import { fitText } from './fit.js';
import { appendSyllables } from './zhuyinText.js';

const PALETTE_SIZE = 6;
const FLY_MS = 600;
const MIN_FONT_PX = 8;
/** 方塊很小（例如橫向手機）在 MIN_FONT_PX 還放不下時，再縮到這個大小，絕對不能超出方塊。 */
const HARD_MIN_FONT_PX = 4;
/**
 * 棋盤寬高比上限（寬 / 高）：1.6 代表每格最寬是高的 2.4 倍。
 * 橫向手機的高度很有限，方塊只能變寬，好幾個音節的注音才不會縮到很小。
 */
const MAX_BOARD_RATIO = 1.6;
/** 棋盤寬高比下限：0.5 代表每格最窄是高的 0.75 倍。 */
const MIN_BOARD_RATIO = 0.5;

export function createGameView({ board, wrap, hud }) {
  const nodes = new Map();
  const timers = new Set();
  let size = { w: 0, h: 0 };
  let last = {};

  function later(fn, ms) {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  }

  function fit(node) {
    node.needsFit = !fitText(node.inner, node.text, { floor: MIN_FONT_PX, hardFloor: HARD_MIN_FONT_PX });
  }

  function createNode(block) {
    const el = document.createElement('div');
    el.className = `block c${block.entryIndex % PALETTE_SIZE}`;
    el.dataset.id = String(block.id);
    const inner = document.createElement('div');
    inner.className = 'block-inner';
    const text = document.createElement('div');
    text.className = 'block-text';
    // 每個音節不拆開，音節之間可以換行（好幾個音節的注音在窄的方塊裡排成好幾行）。
    appendSyllables(text, block.zhuyin);
    el.setAttribute('aria-label', block.zhuyin);
    inner.append(text);
    el.append(inner);
    return { el, inner, text, col: null, y: null, locked: false, needsFit: true };
  }

  function place(node, col, y) {
    if (node.col === col && node.y === y) return;
    node.el.style.transform = `translate(${col * 100}%, ${Math.round(y * 1000) / 10}%)`;
    node.col = col;
    node.y = y;
  }

  function layout() {
    const availW = wrap.clientWidth;
    const availH = wrap.clientHeight;
    if (!availW || !availH) return;
    const w = Math.floor(Math.min(availW, availH * MAX_BOARD_RATIO));
    const h = Math.floor(Math.min(availH, w / MIN_BOARD_RATIO));
    if (w === size.w && h === size.h) {
      for (const node of nodes.values()) if (node.needsFit) fit(node);
      return;
    }
    size = { w, h };
    board.style.width = `${w}px`;
    board.style.height = `${h}px`;
    for (const node of nodes.values()) fit(node);
  }

  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => layout()) : null;
  observer?.observe(wrap);
  window.addEventListener('resize', layout);

  function setText(key, el, value) {
    if (last[key] === value) return;
    last[key] = value;
    el.textContent = value;
  }

  function sync(state) {
    const seen = new Set();
    for (const b of state.blocks) {
      seen.add(b.id);
      let node = nodes.get(b.id);
      if (!node) {
        node = createNode(b);
        nodes.set(b.id, node);
        board.append(node.el);
        place(node, b.col, b.y);
        fit(node);
      }
      place(node, b.col, b.y);
      const locked = b.state === 'locked';
      if (node.locked !== locked) {
        node.locked = locked;
        node.el.classList.toggle('locked', locked);
        if (locked) node.el.setAttribute('aria-disabled', 'true');
      }
    }
    for (const [id, node] of nodes) {
      if (!seen.has(id)) {
        node.el.remove();
        nodes.delete(id);
      }
    }
    setText('remaining', hud.remaining, String(state.stats.remaining));
    setText('correct', hud.correct, String(state.stats.correct));
    setText('missed', hud.missed, String(state.stats.missed));
    setText('wrong', hud.wrong, String(state.stats.wrong));
  }

  return {
    layout,
    sync,
    /** 方塊飛走：從邏輯上已經移除，這裡只負責 ~600ms 的飛起淡出動畫。 */
    fly(block) {
      const node = nodes.get(block.id);
      if (!node) return;
      nodes.delete(block.id);
      place(node, block.col, block.y);
      node.el.classList.add('flying');
      node.el.setAttribute('aria-hidden', 'true');
      later(() => node.el.remove(), FLY_MS + 80);
    },
    landed(block) {
      const node = nodes.get(block.id);
      if (!node) return;
      node.el.classList.remove('bump');
      void node.el.offsetWidth; // 重新觸發動畫
      node.el.classList.add('bump');
    },
    /** 新的一局：清掉所有方塊、動畫計時器與快取。 */
    reset() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      nodes.clear();
      board.replaceChildren();
      last = {};
    },
    debug() {
      return { nodes: nodes.size, timers: timers.size, board: { ...size } };
    },
  };
}
