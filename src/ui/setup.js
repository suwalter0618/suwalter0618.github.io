/**
 * 設定畫面：國字輸入、即時預覽（讀音開關）、錯誤／提醒、設定、畫面鍵盤、資料來源，以及存到 localStorage。
 */
import { defaultTotal } from '../game.js';
import { enabledReadings, gameEntries, parseHanziText, pruneDisabled } from '../hanzi.js';
import { SPEED_IDS, clampTotal, loadSaved, saveState } from '../storage.js';
import { SETUP_EXTRA_KEYS, buildKeyboard } from './keyboard.js';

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

/** 一個字的預覽：字、讀音（粗體是預設讀音）；注音表上的多音字，每個讀音都是可以關掉的開關。 */
function chip(entry, disabled) {
  const el = document.createElement('div');
  el.className = `chip chip-${entry.source}`;
  el.dataset.char = entry.char;
  el.append(span('chip-char', entry.char));
  const readings = span('chip-readings', '');
  if (entry.source === 'missing') {
    readings.append(span('reading', '？'));
    el.title = `查不到「${entry.char}」的注音`;
  } else {
    const on = enabledReadings(entry, disabled);
    const primary = on[0];
    const toggles = entry.source === 'table' && entry.readings.length > 1;
    for (const r of entry.readings) {
      const enabled = on.includes(r);
      const cls = `reading${r === primary ? ' reading-default' : ''}${enabled ? '' : ' off'}`;
      if (!toggles) {
        readings.append(span(cls, r));
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = cls;
      btn.textContent = r;
      btn.dataset.char = entry.char;
      btn.dataset.reading = r;
      btn.setAttribute('aria-pressed', String(enabled));
      const last = enabled && on.length === 1;
      if (last) btn.setAttribute('aria-disabled', 'true');
      btn.title = last ? '至少要留一個讀音' : enabled ? `不收「${r}」` : `收「${r}」`;
      btn.setAttribute('aria-label', `${entry.char} ${r}${r === primary ? '（預設讀音）' : ''}`);
      readings.append(btn);
    }
  }
  el.append(readings);
  if (entry.source === 'override') el.append(span('chip-note', '指定'));
  return el;
}

/**
 * els: { chars, chips, errors, warnings, oskToggle, osk, speedInputs, total, totalAuto, totalNote,
 *        requireTones, showHint, sound, start, startNote, sourcesBtn, sourcesPanel, sourcesClose, sourcesTitle }
 */
export function createSetup({ els, storage, onStart }) {
  const saved = loadSaved(storage);
  let settings = saved.settings;
  let disabled = pruneDisabled(saved.disabled);
  let parsed = parseHanziText(saved.chars);
  let keyboard = null;

  els.chars.value = saved.chars;
  for (const input of els.speedInputs) input.checked = input.value === settings.speed;
  els.requireTones.checked = settings.requireTones;
  els.showHint.checked = settings.showHint;
  els.sound.checked = settings.sound;

  const effectiveTotal = () => settings.totalBlocks ?? defaultTotal(Math.max(1, parsed.entries.length));
  const canStart = () => parsed.errors.length === 0 && parsed.entries.length > 0;
  const persist = () => saveState(storage, { chars: els.chars.value, disabled, settings });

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
    els.chips.replaceChildren(...parsed.entries.map((e) => chip(e, disabled)));
    els.start.disabled = !canStart();
    els.startNote.textContent = parsed.errors.length
      ? '請先修正紅色的地方'
      : parsed.entries.length === 0
        ? '請輸入至少一個國字'
        : `共 ${parsed.entries.length} 個字`;
  }

  function refresh() {
    parsed = parseHanziText(els.chars.value);
    renderPreview();
    renderTotal();
  }

  // 用注音輸入法打國字時，組字中的注音（例如 ㄊㄚ）還不是要的字：先不解析、不存，選好字（compositionend）才更新，
  // 不然每打一個注音都會閃黃字、預覽跳來跳去。
  let composing = false;
  const update = () => {
    refresh();
    persist();
  };
  els.chars.addEventListener('compositionstart', () => {
    composing = true;
  });
  els.chars.addEventListener('compositionend', () => {
    composing = false;
    update();
  });
  els.chars.addEventListener('blur', () => {
    if (!composing) return;
    composing = false;
    update();
  });
  els.chars.addEventListener('input', (ev) => {
    if (composing || ev.isComposing) return;
    update();
  });

  // 讀音開關：點一下關掉（或打開）這個讀音；每個字至少要留一個讀音。
  els.chips.addEventListener('click', (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest('button.reading') : null;
    if (!btn || !els.chips.contains(btn)) return;
    const { char, reading } = btn.dataset;
    const entry = parsed.entries.find((e) => e.char === char);
    if (!entry) return;
    const on = enabledReadings(entry, disabled);
    // 從畫面上的狀態算（存的資料把讀音全部關掉時，畫面上是全部打開）
    const off = new Set(entry.readings.filter((r) => !on.includes(r)));
    if (on.includes(reading)) {
      if (on.length <= 1) return;
      off.add(reading);
    } else {
      off.delete(reading);
    }
    // 只記得注音表上真的有的讀音
    const list = entry.readings.filter((r) => off.has(r));
    const next = { ...disabled };
    if (list.length) next[char] = list;
    else delete next[char];
    disabled = next;
    renderPreview();
    persist();
    const again = [...els.chips.querySelectorAll('button.reading')].find((b) => b.dataset.char === char && b.dataset.reading === reading);
    again?.focus({ preventScroll: true });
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

  // 畫面鍵盤（指定讀音時打注音用）：插入在游標位置。開著時把 textarea 設成 inputmode="none"，手機才不會跳出系統鍵盤。
  function editText(def) {
    const ta = els.chars;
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
      els.chars.setAttribute('inputmode', 'none');
      if (!keyboard) keyboard = buildKeyboard(els.osk, { extraKeys: SETUP_EXTRA_KEYS, onKey: editText });
    } else {
      els.chars.removeAttribute('inputmode');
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
    persist();
    onStart({ entries: gameEntries(parsed.entries, disabled), settings: { ...settings, totalBlocks: effectiveTotal() } });
  });

  refresh();
  if (saved.migrated || JSON.stringify(disabled) !== JSON.stringify(saved.disabled)) persist();

  return {
    snapshot() {
      return {
        chars: els.chars.value,
        settings: { ...settings },
        disabled: JSON.parse(JSON.stringify(disabled)),
        effectiveTotal: effectiveTotal(),
        entries: parsed.entries.length,
        readings: Object.fromEntries(parsed.entries.map((e) => [e.char, enabledReadings(e, disabled)])),
        errors: parsed.errors.length,
        warnings: parsed.warnings.length,
        canStart: canStart(),
        migrated: saved.migrated,
      };
    },
  };
}
