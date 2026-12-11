/**
 * 遊戲畫面的 DOM 繪製：方塊（絕對定位 + CSS transform）、HUD、目前輸入。
 * 畫面完全由 game.getState() 決定；事件只用來播放飛走、搖晃這類動畫。
 */
const PALETTE_SIZE = 6;
const FLY_MS = 600;
const MIN_FONT_PX = 8;
/** 方塊很小（例如橫向手機）在 MIN_FONT_PX 還放不下時，再縮到這個大小，絕對不能超出方塊。 */
const HARD_MIN_FONT_PX = 4;
/** 棋盤寬高比上限（寬 / 高）：1 代表每格最寬是高的 1.5 倍。 */
const MAX_BOARD_RATIO = 1;
/** 棋盤寬高比下限：0.5 代表每格最窄是高的 0.75 倍。 */
const MIN_BOARD_RATIO = 0.5;

const STATUS_HINTS = {
  pending: '按「確定」送出',
  exact: '按「確定」送出',
  wrong: '打錯了，按 ⌫ 或「清除」',
};


export function createGameView({ board, wrap, hud, bufferBox, bufferText, bufferHint }) {
  const nodes = new Map();
  const timers = new Set();
  let showHint = false;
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
    const { inner, text } = node;
    const cs = getComputedStyle(inner);
    const availW = inner.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const availH = inner.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    if (availW <= 0 || availH <= 0) {
      node.needsFit = true;
      return;
    }
    const fits = () => text.scrollWidth <= text.clientWidth + 0.5 && text.offsetHeight <= availH + 0.5;
    // 二分搜尋放得下的最大字級（不小於 floor）。
    const search = (floor) => {
      let lo = floor;
      let hi = Math.max(floor, Math.floor(Math.min(availH * 0.8, availW * 0.8)));
      inner.style.fontSize = `${hi}px`;
      if (fits()) return true;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        inner.style.fontSize = `${mid}px`;
        if (fits()) lo = mid;
        else hi = mid;
      }
      inner.style.fontSize = `${lo}px`;
      return fits();
    };
    // 放不下時寧可字更小，也不要被切掉。
    if (!search(MIN_FONT_PX)) search(HARD_MIN_FONT_PX);
    node.needsFit = false;
  }

  function createNode(block) {
    const el = document.createElement('div');
    el.className = `block c${block.entryIndex % PALETTE_SIZE}`;
    el.dataset.id = String(block.id);
    const inner = document.createElement('div');
    inner.className = 'block-inner';
    const text = document.createElement('div');
    text.className = 'block-text';
    const char = document.createElement('span');
    char.className = 'block-char';
    char.textContent = block.char;
    text.append(char);
    // 注音提示：預設讀音，小字放在字的下面。
    if (showHint) {
      const hint = document.createElement('span');
      hint.className = 'block-hint';
      hint.textContent = block.hint;
      text.append(hint);
    }
    el.setAttribute('aria-label', block.char);
    inner.append(text);
    el.append(inner);
    return { el, inner, text, col: null, y: null, locked: false, match: false, exact: false, needsFit: true };
  }

  function place(node, col, y) {
    if (node.col === col && node.y === y) return;
    node.el.style.transform = `translate(${col * 100}%, ${Math.round(y * 1000) / 10}%)`;
    node.col = col;
    node.y = y;
  }

  /** 目前輸入太長放不下時，捲到最後面：最新打的（通常是打錯的）符號一定看得到。 */
  function revealBufferEnd() {
    const over = bufferText.scrollWidth > bufferText.clientWidth + 1;
    bufferText.scrollLeft = over ? bufferText.scrollWidth : 0;
    if (over !== bufferText.classList.contains('clipped')) bufferText.classList.toggle('clipped', over);
  }

  function layout() {
    revealBufferEnd();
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
      const match = !locked && b.match;
      if (node.match !== match) {
        node.match = match;
        node.el.classList.toggle('match', match);
      }
      const exact = !locked && b.exact;
      if (node.exact !== exact) {
        node.exact = exact;
        node.el.classList.toggle('exact', exact);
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
    const bufferChanged = last.buffer !== state.buffer || last.status !== state.bufferStatus;
    setText('buffer', bufferText, state.buffer);
    setText('hint', bufferHint, STATUS_HINTS[state.bufferStatus] ?? '');
    if (last.status !== state.bufferStatus) {
      last.status = state.bufferStatus;
      bufferBox.dataset.status = state.bufferStatus;
    }
    if (bufferChanged) revealBufferEnd();
  }

  return {
    layout,
    sync,
    setShowHint(value) {
      showHint = Boolean(value);
    },
    /** 方塊飛走：從邏輯上已經移除，這裡只負責 ~600ms 的飛起淡出動畫。 */
    fly(block) {
      const node = nodes.get(block.id);
      if (!node) return;
      nodes.delete(block.id);
      place(node, block.col, block.y);
      node.el.classList.remove('match', 'exact');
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
    shake() {
      bufferBox.classList.remove('shake');
      void bufferBox.offsetWidth;
      bufferBox.classList.add('shake');
    },
    /** 新的一局：清掉所有方塊、動畫計時器與快取。 */
    reset() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      nodes.clear();
      board.replaceChildren();
      bufferBox.classList.remove('shake');
      last = {};
    },
    debug() {
      return { nodes: nodes.size, timers: timers.size, board: { ...size } };
    },
  };
}
