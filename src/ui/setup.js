/**
 * 設定畫面：詞語輸入、即時預覽、錯誤／提醒、設定、畫面鍵盤，以及存到 localStorage。
 */
import { defaultTotal } from '../game.js';
import { SPEED_IDS, clampTotal, loadSaved, saveState } from '../storage.js';
import { parseWordList } from '../zhuyin.js';
import { SETUP_EXTRA_KEYS, buildKeyboard } from './keyboard.js';

function li(text) {
  const el = document.createElement('li');
  el.textContent = text;
  return el;
}

function chip(entry) {
  const el = document.createElement('span');
  el.className = `chip${entry.warnings.length ? ' chip-warn' : ''}`;
  if (entry.label) {
    const label = document.createElement('span');
    label.className = 'chip-label';
    label.textContent = entry.label;
    el.append(label);
  }
  const zh = document.createElement('span');
  zh.className = 'chip-zhuyin';
  zh.textContent = entry.zhuyin;
  el.append(zh);
  if (entry.warnings.length) el.title = entry.warnings.join('；');
  return el;
}

function errorChip(error) {
  const el = document.createElement('span');
  el.className = 'chip chip-error';
  el.textContent = error.raw;
  el.title = error.reason;
  return el;
}

/**
 * els: { words, chips, errors, warnings, oskToggle, osk, speedInputs, total, totalAuto, totalNote,
 *        requireTones, showHint, sound, start, startNote }
 */
export function createSetup({ els, storage, onStart }) {
  const saved = loadSaved(storage);
  let settings = saved.settings;
  let parsed = parseWordList(saved.words);
  let keyboard = null;

  els.words.value = saved.words;
  for (const input of els.speedInputs) input.checked = input.value === settings.speed;
  els.requireTones.checked = settings.requireTones;
  els.showHint.checked = settings.showHint;
  els.sound.checked = settings.sound;

  const effectiveTotal = () => settings.totalBlocks ?? defaultTotal(Math.max(1, parsed.entries.length));
  const canStart = () => parsed.errors.length === 0 && parsed.entries.length > 0;
  const persist = () => saveState(storage, { words: els.words.value, settings });

  function renderTotal() {
    if (document.activeElement !== els.total || settings.totalBlocks === null) els.total.value = String(effectiveTotal());
    els.totalAuto.disabled = settings.totalBlocks === null;
    els.totalNote.textContent = settings.totalBlocks === null ? '（自動）' : '';
  }

  function renderPreview() {
    els.errors.replaceChildren(...parsed.errors.map((e) => li(e.message)));
    els.warnings.replaceChildren(...parsed.warnings.map((w) => li(w.message)));
    els.errors.hidden = parsed.errors.length === 0;
    els.warnings.hidden = parsed.warnings.length === 0;
    const items = [
      ...parsed.entries.map((e) => ({ index: e.index, node: chip(e) })),
      ...parsed.errors.map((e) => ({ index: e.index, node: errorChip(e) })),
    ].sort((a, b) => a.index - b.index);
    els.chips.replaceChildren(...items.map((i) => i.node));
    els.start.disabled = !canStart();
    els.startNote.textContent = parsed.errors.length
      ? '請先修正紅色的詞語'
      : parsed.entries.length === 0
        ? '請輸入至少一個詞語'
        : `共 ${parsed.entries.length} 個詞語`;
  }

  function refresh() {
    parsed = parseWordList(els.words.value);
    renderPreview();
    renderTotal();
  }

  els.words.addEventListener('input', () => {
    refresh();
    persist();
  });

  for (const input of els.speedInputs) {
    input.addEventListener('change', () => {
      if (input.checked && SPEED_IDS.includes(input.value)) settings = { ...settings, speed: input.value };
      persist();
    });
  }
  const bindCheckbox = (el, key) => el.addEventListener('change', () => {
    settings = { ...settings, [key]: el.checked };
    persist();
  });
  bindCheckbox(els.requireTones, 'requireTones');
  bindCheckbox(els.showHint, 'showHint');
  bindCheckbox(els.sound, 'sound');

  els.total.addEventListener('input', () => {
    const text = els.total.value.trim();
    if (!/^\d+$/.test(text)) return;
    settings = { ...settings, totalBlocks: clampTotal(text) };
    renderTotal();
    persist();
  });
  els.total.addEventListener('change', () => {
    const value = clampTotal(els.total.value);
    if (value !== null) settings = { ...settings, totalBlocks: value };
    els.total.value = String(effectiveTotal());
    renderTotal();
    persist();
  });
  els.totalAuto.addEventListener('click', () => {
    settings = { ...settings, totalBlocks: null };
    renderTotal();
    persist();
  });

  // 畫面鍵盤：插入在游標位置。開著時把 textarea 設成 inputmode="none"，手機才不會跳出系統鍵盤。
  function editText(def) {
    const ta = els.words;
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
      els.words.setAttribute('inputmode', 'none');
      if (!keyboard) keyboard = buildKeyboard(els.osk, { extraKeys: SETUP_EXTRA_KEYS, onKey: editText });
    } else {
      els.words.removeAttribute('inputmode');
    }
  }
  els.oskToggle.addEventListener('change', () => setKeyboard(els.oskToggle.checked));
  setKeyboard(els.oskToggle.checked);

  els.start.addEventListener('click', () => {
    refresh();
    if (!canStart()) return;
    persist();
    onStart({ entries: parsed.entries, settings: { ...settings, totalBlocks: effectiveTotal() } });
  });

  refresh();

  return {
    snapshot() {
      return {
        words: els.words.value,
        settings: { ...settings },
        effectiveTotal: effectiveTotal(),
        entries: parsed.entries.length,
        errors: parsed.errors.length,
        warnings: parsed.warnings.length,
        canStart: canStart(),
      };
    },
  };
}
