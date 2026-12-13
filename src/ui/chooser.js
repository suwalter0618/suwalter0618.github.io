/**
 * 「要用哪一份？」的對話框（src/sync.js 的 conflicts()）：自動合併猜不出來時，把這個瀏覽器的那一份和遊戲資料夾的存檔並排列出來，
 * 使用者選了才關（onChoose('mine' | 'file')）。兩個區一定列出來（兩區要配得上），設定只列不一樣的。
 * 開著的時候設定畫面的其他部分不能用（inert），Esc 也不會關掉：一定要選一份，沒選的話兩份都留著。
 */
import { formatSeconds } from './setup.js';

const TITLES = Object.freeze({
  legacy: '這個瀏覽器有以前版本的清單，要用哪一份？',
  unknown: '這個瀏覽器的內容和遊戲資料夾的存檔不一樣，要用哪一份？',
  older: '遊戲資料夾的存檔比這個瀏覽器的舊，要用哪一份？',
});
const WHY = Object.freeze({
  legacy: '這個瀏覽器裡有以前版本的遊戲留下、還沒存進遊戲資料夾的內容（也可能是更新以後還在舊版的頁面改的），'
    + '和遊戲資料夾的存檔（saved-state.json）不一樣，看不出哪一份比較新。',
  unknown: '兩份都是以前版本的遊戲留下的（沒有記修改的時間），看不出哪一份比較新：'
    + '例如整個遊戲資料夾換過、saved-state.json 不見了以後，別的瀏覽器先打開，用它記著的內容重新做了存檔。',
  older: '遊戲資料夾的存檔換過了（例如整個遊戲資料夾換成新版、saved-state.json 不見了以後別的瀏覽器重新存了），'
    + '裡面的內容比這個瀏覽器上次存的舊。',
});
/** 好幾個原因時用第一個的標題。 */
const TITLE_ORDER = Object.freeze(['legacy', 'unknown', 'older']);
const LABELS = Object.freeze({
  zhuyin: '掉方塊區',
  options: '玩家選擇區',
  fallSeconds: '落下時間',
  totalBlocks: '方塊總數',
  sound: '音效',
  optionOrder: '選項順序',
});
const LISTS = Object.freeze(['zhuyin', 'options']);

/** 一個欄位的內容 → 畫面上的文字。 */
export function describeValue(field, state) {
  if (field === 'zhuyin' || field === 'options') return state[field] === '' ? '（空的）' : state[field];
  const v = state.settings[field];
  if (field === 'fallSeconds') return `${formatSeconds(v)} 秒`;
  if (field === 'totalBlocks') return v === null ? '自動' : String(v);
  if (field === 'sound') return v ? '開' : '關';
  return v === 'fixed' ? '固定' : '每局打亂';
}

/**
 * els: { overlay, card, title, why, mine, file, mineBtn, fileBtn }；background() → 對話框開著時不能用的元素；
 * onChoose(choice)。回傳 { show(info)：info 是 null 就關掉, isOpen(), focus() }。
 */
export function createChooser({ els, background, onChoose }) {
  let open = false;

  function fill(dl, state, fields, differ) {
    dl.replaceChildren(...fields.flatMap((f) => {
      const dt = document.createElement('dt');
      dt.textContent = LABELS[f];
      const dd = document.createElement('dd');
      dd.className = `choose-text${differ.has(f) ? ' choose-diff' : ''}`;
      dd.dataset.field = f;
      dd.textContent = describeValue(f, state);
      return [dt, dd];
    }));
  }

  function setInert(on) {
    for (const el of background()) {
      if (on) el.setAttribute('inert', '');
      else el.removeAttribute('inert');
    }
  }

  function hide() {
    if (!open) return;
    open = false;
    els.overlay.hidden = true;
    setInert(false);
  }

  function show(info) {
    if (!info) {
      hide();
      return;
    }
    const differ = new Set(info.fields);
    const fields = [...LISTS, ...info.fields.filter((f) => !LISTS.includes(f))];
    els.title.textContent = TITLES[TITLE_ORDER.find((r) => info.reasons.includes(r)) ?? 'older'];
    els.why.textContent = info.reasons.map((r) => WHY[r]).join('');
    fill(els.mine, info.mine, fields, differ);
    fill(els.file, info.file, fields, differ);
    if (open) return;
    open = true;
    els.overlay.hidden = false;
    setInert(true);
    els.card.focus({ preventScroll: true });
  }

  els.mineBtn.addEventListener('click', () => onChoose('mine'));
  els.fileBtn.addEventListener('click', () => onChoose('file'));
  // 一定要選一份：Esc 不關
  els.overlay.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') ev.preventDefault();
  });

  return {
    show,
    isOpen: () => open,
    /** 焦點放進對話框（一打開就在問時：畫面剛顯示出來才放得進去）。 */
    focus() {
      if (open) els.card.focus({ preventScroll: true });
    },
  };
}
