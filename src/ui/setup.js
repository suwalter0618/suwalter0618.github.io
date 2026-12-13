/**
 * 設定畫面：掉方塊區（注音）、玩家選擇區（國字）、即時預覽、錯誤／提醒、設定、畫面鍵盤、資料來源。
 * 一打開時從 localStorage 讀（loadSaved）。之後的 localStorage 和遊戲資料夾的存檔都由 src/sync.js 寫：
 * 它用 values() 讀、apply() 放進來，只寫改到的欄位（同一個瀏覽器的分頁不會互相蓋掉）；使用者每次修改都呼叫 onChange()。
 */
import { clampFallSeconds, defaultTotal } from '../game.js';
import { analyzeSetup, roundConfig } from '../matching.js';
import { OPTION_ORDERS, clampTotal, loadSaved, sanitizeSettings } from '../storage.js';
import { SETUP_EXTRA_KEYS, buildKeyboard } from './keyboard.js';
import { appendSyllables } from './zhuyinText.js';

/** 秒數的顯示：12 → "12"、7.5 → "7.5"、3.75 → "3.75"。 */
export function formatSeconds(s) {
  return String(Math.round(s * 100) / 100);
}

/**
 * 欄位的文字從 before 換成 after（別的瀏覽器存的內容）時，游標 pos（UTF-16 位置）放在哪裡：
 * 在最後面的還是在最後面（接著打的字加在新內容的後面）；在前面沒變的部分裡的照原樣；
 * 在後面沒變的部分裡的照離結尾的距離；在換掉的地方的放在換上的內容後面。
 */
export function caretAfter(before, after, pos) {
  if (pos >= before.length) return after.length;
  const max = Math.min(before.length, after.length);
  let head = 0;
  while (head < max && before[head] === after[head]) head += 1;
  if (pos <= head) return pos;
  let tail = 0;
  while (tail < max - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  const fromEnd = before.length - pos;
  return after.length - Math.min(fromEnd, tail);
}

function li(text) {
  const el = document.createElement('li');
  el.textContent = text;
  return el;
}

function span(className, text) {
  const el = document.createElement('span');
  el.className = className;
  el.textContent = text;
  return el;
}

/** 一組注音的預覽：注音 → 答案（「注音=國字」指定的標「指定」）；對不到選項時是紅色的「？」。 */
function groupChip(group) {
  const el = document.createElement('div');
  el.className = `chip chip-group${group.matches.length ? '' : ' chip-missing'}`;
  el.dataset.key = group.key;
  el.append(appendSyllables(span('chip-zhuyin', ''), group.zhuyin));
  const arrow = span('chip-arrow', '→');
  arrow.setAttribute('aria-hidden', 'true');
  el.append(arrow);
  const answers = span('chip-answers', '');
  if (group.matches.length === 0) {
    answers.append(span('answer', '？'));
    el.title = `「${group.zhuyin}」沒有對應的選項`;
  }
  for (const m of group.matches) {
    const a = span('answer', m);
    if (group.pairs.includes(m)) a.append(span('chip-note', '指定'));
    answers.append(a);
  }
  el.append(answers);
  return el;
}

/** 一個選項的預覽：國字，以及對到它的注音；對不到任何注音的是「干擾選項」。 */
function optionChip(option) {
  const el = document.createElement('div');
  el.className = `chip chip-option${option.distractor ? ' chip-distractor' : ''}${option.auto ? ' chip-auto' : ''}`;
  el.dataset.option = option.text;
  el.append(span('chip-char', option.text));
  if (option.distractor) {
    el.append(span('chip-note note-distractor', '干擾選項'));
  } else {
    const readings = span('chip-readings', '');
    for (const z of option.answers) readings.append(appendSyllables(span('reading', ''), z));
    el.append(readings);
  }
  if (option.auto) el.append(span('chip-note', '自動加入'));
  return el;
}

/**
 * els: { zhuyin, options, groupChips, optionChips, zhuyinErrors, zhuyinWarnings, optionsErrors, optionsWarnings,
 *        oskToggle, osk, fall, fallValue, fallNote, total, totalAuto, totalNote, orderInputs, sound,
 *        start, startNote, sourcesBtn, sourcesPanel, sourcesClose, sourcesTitle }
 * onStart({ round: { entries, options }, settings })；onChange()：使用者改了內容或設定。
 */
export function createSetup({ els, storage, onStart, onChange = () => {} }) {
  const saved = loadSaved(storage);
  let settings = saved.settings;
  let analysis = analyzeSetup(saved.zhuyin, saved.options);
  let keyboard = null;

  /** 換掉欄位的文字（一樣的不重設；有焦點時游標和捲動的位置跟著原來的地方，見 caretAfter）。 */
  function setText(el, text) {
    if (el.value === text) return;
    const before = el.value;
    const focused = document.activeElement === el;
    const { selectionStart, selectionEnd, scrollTop } = el;
    el.value = text;
    if (!focused) return;
    el.setSelectionRange(caretAfter(before, text, selectionStart), caretAfter(before, text, selectionEnd));
    el.scrollTop = scrollTop;
  }

  /** 把內容和設定放進畫面上的欄位。 */
  function fill(state) {
    setText(els.zhuyin, state.zhuyin);
    setText(els.options, state.options);
    settings = sanitizeSettings(state.settings);
    els.fall.value = String(settings.fallSeconds);
    for (const input of els.orderInputs) input.checked = input.value === settings.optionOrder;
    els.sound.checked = settings.sound;
  }
  fill(saved);

  const effectiveTotal = () => settings.totalBlocks ?? defaultTotal(Math.max(1, analysis.groups.length));
  const canStart = () => analysis.canStart;
  const values = () => ({ zhuyin: els.zhuyin.value, options: els.options.value, settings: { ...settings } });
  const commit = () => onChange();

  function renderTotal() {
    if (document.activeElement !== els.total || settings.totalBlocks === null) els.total.value = String(effectiveTotal());
    els.totalAuto.disabled = settings.totalBlocks === null;
    els.totalNote.textContent = settings.totalBlocks === null ? '（自動）' : '';
  }

  function renderFall() {
    const s = settings.fallSeconds;
    els.fallValue.textContent = `${formatSeconds(s)} 秒`;
    els.fall.setAttribute('aria-valuetext', `${formatSeconds(s)} 秒`);
    els.fallNote.textContent = `方塊從最上面掉到底的時間；每 ${formatSeconds(s / 2)} 秒出現一個方塊`;
  }

  function renderList(el, list) {
    el.replaceChildren(...list.map((m) => li(m.message)));
    el.hidden = list.length === 0;
  }

  function renderPreview() {
    const of = (list, area) => list.filter((m) => m.area === area);
    renderList(els.zhuyinErrors, of(analysis.errors, 'zhuyin'));
    renderList(els.zhuyinWarnings, of(analysis.warnings, 'zhuyin'));
    renderList(els.optionsErrors, of(analysis.errors, 'options'));
    renderList(els.optionsWarnings, of(analysis.warnings, 'options'));
    els.groupChips.replaceChildren(...analysis.groups.map(groupChip));
    els.optionChips.replaceChildren(...analysis.options.map(optionChip));
    els.start.disabled = !canStart();
    const distractors = analysis.options.filter((o) => o.distractor).length;
    els.startNote.textContent = analysis.errors.length
      ? '請先修正紅色的地方'
      : analysis.groups.length === 0
        ? '請在掉方塊區輸入至少一組注音'
        : analysis.options.length === 0
          ? '請在玩家選擇區輸入至少一個國字'
          : `共 ${analysis.groups.length} 組注音、${analysis.options.length} 個選項${distractors ? `（${distractors} 個干擾選項）` : ''}`;
  }

  function refresh() {
    analysis = analyzeSetup(els.zhuyin.value, els.options.value);
    renderPreview();
    renderTotal();
  }

  // 用注音輸入法打國字時，組字中的注音（例如 ㄊㄚ）還不是要的字：先不解析、不存，選好字（compositionend）才更新，
  // 不然每打一個注音都會閃紅字、預覽跳來跳去。
  // 存起來也一樣：組字中的注音不算修改（composing()），選好字時 onChange() 才存。
  const update = () => {
    refresh();
    commit();
  };
  /** 正在組字的欄位。 */
  const composingIn = new Set();
  for (const ta of [els.zhuyin, els.options]) {
    ta.addEventListener('compositionstart', () => {
      composingIn.add(ta);
    });
    ta.addEventListener('compositionend', () => {
      composingIn.delete(ta);
      update();
    });
    ta.addEventListener('blur', () => {
      if (!composingIn.delete(ta)) return;
      update();
    });
    ta.addEventListener('input', (ev) => {
      if (composingIn.has(ta) || ev.isComposing) return;
      update();
    });
  }

  els.fall.addEventListener('input', () => {
    const value = clampFallSeconds(els.fall.value);
    if (value === null) return;
    settings = { ...settings, fallSeconds: value };
    renderFall();
    commit();
  });

  for (const input of els.orderInputs) {
    input.addEventListener('change', () => {
      if (input.checked && OPTION_ORDERS.includes(input.value)) settings = { ...settings, optionOrder: input.value };
      commit();
    });
  }
  els.sound.addEventListener('change', () => {
    settings = { ...settings, sound: els.sound.checked };
    commit();
  });

  els.total.addEventListener('input', () => {
    const text = els.total.value.trim();
    if (!/^\d+$/.test(text)) return;
    settings = { ...settings, totalBlocks: clampTotal(text) };
    renderTotal();
    commit();
  });
  els.total.addEventListener('change', () => {
    const value = clampTotal(els.total.value);
    if (value !== null) settings = { ...settings, totalBlocks: value };
    els.total.value = String(effectiveTotal());
    renderTotal();
    commit();
  });
  els.totalAuto.addEventListener('click', () => {
    settings = { ...settings, totalBlocks: null };
    renderTotal();
    commit();
  });

  // 畫面鍵盤（打掉方塊區的注音用）：插入在游標位置。開著時把 textarea 設成 inputmode="none"，手機才不會跳出系統鍵盤。
  function editText(def) {
    const ta = els.zhuyin;
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? start;
    if (def.action === 'backspace') {
      if (start !== end) ta.setRangeText('', start, end, 'end');
      else if (start > 0) {
        const prev = Array.from(ta.value.slice(0, start)).pop();
        ta.setRangeText('', start - prev.length, start, 'end');
      }
    } else {
      const text = def.action === 'insert' ? def.text : def.symbol;
      ta.setRangeText(text, start, end, 'end');
    }
    ta.focus({ preventScroll: true });
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function setKeyboard(on) {
    els.osk.hidden = !on;
    els.oskToggle.checked = on;
    if (on) {
      els.zhuyin.setAttribute('inputmode', 'none');
      if (!keyboard) keyboard = buildKeyboard(els.osk, { extraKeys: SETUP_EXTRA_KEYS, onKey: editText });
    } else {
      els.zhuyin.removeAttribute('inputmode');
    }
  }
  els.oskToggle.addEventListener('change', () => setKeyboard(els.oskToggle.checked));
  setKeyboard(els.oskToggle.checked);

  // 資料來源：在同一頁打開的說明，不需要連到外面。
  function setSources(open) {
    els.sourcesPanel.hidden = !open;
    els.sourcesBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      els.sourcesTitle.focus({ preventScroll: true });
      els.sourcesPanel.scrollIntoView?.({ block: 'nearest' });
    }
  }
  els.sourcesBtn.addEventListener('click', () => setSources(els.sourcesPanel.hidden));
  els.sourcesClose.addEventListener('click', () => {
    setSources(false);
    els.sourcesBtn.focus({ preventScroll: true });
  });

  els.start.addEventListener('click', () => {
    refresh();
    if (!canStart()) return;
    onStart({ round: roundConfig(analysis), settings: { ...settings, totalBlocks: effectiveTotal() } });
  });

  refresh();
  renderFall();

  return {
    /** 現在的 { zhuyin, options, settings }。 */
    values,
    /** 有欄位正在用輸入法組字（欄位裡還有還沒選好的注音）。 */
    composing: () => composingIn.size > 0,
    /** 換成 localStorage（別的分頁）或遊戲資料夾存檔的內容（不呼叫 onChange；localStorage 由 sync 寫）。 */
    apply(state) {
      const total = settings.totalBlocks;
      fill(state);
      refresh();
      // 游標在方塊總數裡時 renderTotal 不換數字（不打斷打字）；換成別的地方存的數字時照樣換
      if (settings.totalBlocks !== total) els.total.value = String(effectiveTotal());
      renderFall();
    },
    snapshot() {
      return {
        zhuyin: els.zhuyin.value,
        options: els.options.value,
        settings: { ...settings },
        effectiveTotal: effectiveTotal(),
        groups: analysis.groups.map((g) => ({ zhuyin: g.zhuyin, matches: g.matches.slice(), pairs: g.pairs.slice() })),
        optionList: analysis.options.map((o) => ({ text: o.text, distractor: o.distractor, auto: o.auto, answers: o.answers.slice() })),
        errors: analysis.errors.length,
        warnings: analysis.warnings.length,
        canStart: canStart(),
        migrated: saved.migrated,
      };
    },
  };
}
