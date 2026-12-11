import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  CODE_FOR_SYMBOL,
  DAQIAN_BY_CODE,
  DAQIAN_BY_KEY,
  DAQIAN_ROWS,
  FINALS,
  FIRST_TONE,
  INITIALS,
  MEDIALS,
  TONE_MARKS,
  analyzeZhuyin,
  answerVariants,
  checkSyllables,
  compareToAnswer,
  keyAction,
  mapChars,
  moeStyle,
  normalize,
  normalizeTyped,
  splitSyllables,
  stripTones,
} from '../src/zhuyin.js';

// 用跳脫字元寫聲調，避免測試本身用到長得像的字。
const T2 = '\u02CA'; // ˊ
const T3 = '\u02C7'; // ˇ
const T4 = '\u02CB'; // ˋ
const T0 = '\u02D9'; // ˙
const T1 = '\u02C9'; // ˉ

describe('符號表', () => {
  test('聲母 21、介音 3、韻母 13，合起來正好是 U+3105–U+3129', () => {
    assert.equal(INITIALS.length, 21);
    assert.equal(MEDIALS.length, 3);
    assert.equal(FINALS.length, 13);
    const all = [...INITIALS, ...MEDIALS, ...FINALS].map((c) => c.codePointAt(0)).sort((a, b) => a - b);
    assert.deepEqual(all, Array.from({ length: 37 }, (_, i) => 0x3105 + i));
    assert.deepEqual(MEDIALS, ['ㄧ', 'ㄨ', 'ㄩ']);
  });

  test('聲調符號是 ˊˇˋ˙，一聲是 ˉ', () => {
    assert.deepEqual(TONE_MARKS, [T2, T3, T4, T0]);
    assert.equal(FIRST_TONE, T1);
  });
});

describe('大千鍵盤', () => {
  test('畫面鍵盤四排完全照大千排列', () => {
    assert.deepEqual(DAQIAN_ROWS.map((r) => r.join(' ')), [
      `ㄅ ㄉ ${T3} ${T4} ㄓ ${T2} ${T0} ㄚ ㄞ ㄢ ㄦ`,
      'ㄆ ㄊ ㄍ ㄐ ㄔ ㄗ ㄧ ㄛ ㄟ ㄣ',
      'ㄇ ㄋ ㄎ ㄑ ㄕ ㄘ ㄨ ㄜ ㄠ ㄤ',
      'ㄈ ㄌ ㄏ ㄒ ㄖ ㄙ ㄩ ㄝ ㄡ ㄥ',
    ]);
    assert.equal(new Set(DAQIAN_ROWS.flat()).size, 41);
  });

  test('實體鍵對應和規格一致（event.key 與 event.code）', () => {
    const spec = `1ㄅ 2ㄉ 3${T3} 4${T4} 5ㄓ 6${T2} 7${T0} 8ㄚ 9ㄞ 0ㄢ -ㄦ qㄆ wㄊ eㄍ rㄐ tㄔ yㄗ uㄧ iㄛ oㄟ pㄣ `
      + 'aㄇ sㄋ dㄎ fㄑ gㄕ hㄘ jㄨ kㄜ lㄠ ;ㄤ zㄈ xㄌ cㄏ vㄒ bㄖ nㄙ mㄩ ,ㄝ .ㄡ /ㄥ';
    const codeOf = (k) => (/[a-z]/.test(k) ? `Key${k.toUpperCase()}` : /[0-9]/.test(k) ? `Digit${k}`
      : { '-': 'Minus', ';': 'Semicolon', ',': 'Comma', '.': 'Period', '/': 'Slash' }[k]);
    const pairs = spec.split(' ').map((p) => [p[0], p.slice(1)]);
    assert.equal(pairs.length, 41);
    for (const [k, sym] of pairs) {
      assert.equal(DAQIAN_BY_KEY[k], sym, `key ${k}`);
      assert.equal(DAQIAN_BY_CODE[codeOf(k)], sym, `code ${codeOf(k)}`);
      assert.equal(CODE_FOR_SYMBOL[sym], codeOf(k));
      assert.deepEqual(keyAction({ code: codeOf(k), key: k }), { code: codeOf(k), repeat: false, type: 'symbol', symbol: sym });
    }
  });

  test('功能鍵：空白=一聲、Backspace、Enter、Delete、Esc、Shift+P', () => {
    assert.equal(keyAction({ code: 'Space', key: ' ' }).symbol, FIRST_TONE);
    assert.equal(keyAction({ code: 'Backspace', key: 'Backspace' }).type, 'backspace');
    assert.equal(keyAction({ code: 'Enter', key: 'Enter' }).type, 'confirm');
    assert.equal(keyAction({ code: 'NumpadEnter', key: 'Enter' }).type, 'confirm');
    assert.equal(keyAction({ code: 'Delete', key: 'Delete' }).type, 'clear');
    assert.equal(keyAction({ code: 'Escape', key: 'Escape' }).type, 'pause');
    assert.equal(keyAction({ code: 'KeyP', key: 'P', shiftKey: true }).type, 'pause');
    // 單獨的 P 是 ㄣ（大千排列），不是暫停。
    assert.deepEqual(keyAction({ code: 'KeyP', key: 'p' }), { code: 'KeyP', repeat: false, type: 'symbol', symbol: 'ㄣ' });
  });

  test('用 event.code：輸入法改變 event.key 時仍然正確', () => {
    assert.equal(keyAction({ code: 'Digit1', key: 'ㄅ' }).symbol, 'ㄅ');
    assert.equal(keyAction({ code: 'KeyU', key: 'Process' }).symbol, 'ㄧ');
    assert.equal(keyAction({ code: 'KeyA', key: 'q' }).symbol, 'ㄇ'); // AZERTY：實體位置 A
  });

  test('組字中、keyCode 229、Ctrl/Meta/Alt 組合鍵一律忽略', () => {
    assert.equal(keyAction({ code: 'KeyA', key: 'a', isComposing: true }), null);
    assert.equal(keyAction({ code: 'KeyA', key: 'Process', keyCode: 229 }), null);
    assert.equal(keyAction({ code: 'KeyR', key: 'r', ctrlKey: true }), null);
    assert.equal(keyAction({ code: 'KeyC', key: 'c', metaKey: true }), null);
    assert.equal(keyAction({ code: 'KeyC', key: 'c', altKey: true }), null);
    assert.equal(keyAction({ code: 'F5', key: 'F5' }), null);
    assert.equal(keyAction({ code: 'Tab', key: 'Tab' }), null);
    assert.equal(keyAction(null), null);
  });

  test('拿不到 code 時用 event.key；直接送注音字元也可以', () => {
    assert.equal(keyAction({ code: '', key: 'u' }).symbol, 'ㄧ');
    assert.equal(keyAction({ code: 'Unidentified', key: '3' }).symbol, T3);
    assert.equal(keyAction({ key: 'ㄅ' }).symbol, 'ㄅ');
    assert.equal(keyAction({ key: '一' }).symbol, 'ㄧ');
    assert.equal(keyAction({ key: T1 }).symbol, FIRST_TONE);
    assert.equal(keyAction({ code: 'Numpad1', key: '1' }), null);
    assert.equal(keyAction({ code: 'KeyA', key: 'a', repeat: true }).repeat, true);
  });

  test('沒有大千對應的實體鍵（` 鍵、IntlBackslash…）不會因為字長得像就變成聲調', () => {
    assert.equal(keyAction({ code: 'Backquote', key: '`' }), null);
    assert.equal(keyAction({ code: 'Backquote', key: '\uFF40' }), null);
    assert.equal(keyAction({ code: 'IntlBackslash', key: '\u00B4' }), null);
    assert.equal(keyAction({ code: 'BracketLeft', key: '\u00B7' }), null);
    assert.equal(keyAction({ code: 'Quote', key: '\u00AF' }), null);
    assert.equal(keyAction({ code: 'Backquote', key: '一' }), null);
    // 真正的注音字元還是接受（某些鍵盤配置直接送注音）
    assert.equal(keyAction({ code: 'Backquote', key: 'ㄅ' }).symbol, 'ㄅ');
    assert.equal(keyAction({ code: 'IntlRo', key: T4 }).symbol, T4);
    assert.equal(keyAction({ code: 'Quote', key: T1 }).symbol, FIRST_TONE);
    // 拿不到 code 時才用相似字元
    assert.equal(keyAction({ key: '`' }).symbol, T4);
    assert.equal(keyAction({ code: 'Unidentified', key: '\u00B4' }).symbol, T2);
    assert.equal(keyAction({ code: '', key: '\u00AF' }).symbol, FIRST_TONE);
  });
});

describe('正規化', () => {
  test('一（U+4E00）在注音裡變成 ㄧ（U+3127）', () => {
    assert.equal(mapChars('一ㄚ'), 'ㄧㄚ');
    assert.equal(normalize('ㄒ一ㄠ' + T3), 'ㄒㄧㄠ' + T3);
  });

  test('聲調替代符號', () => {
    assert.equal(normalize('ㄏㄠ\u00B4'), 'ㄏㄠ' + T2); // ´
    assert.equal(normalize('ㄏㄠ\u0301'), 'ㄏㄠ' + T2); // 組合用尖音符
    assert.equal(normalize('ㄏㄠ`'), 'ㄏㄠ' + T4);
    assert.equal(normalize('ㄏㄠ\uFF40'), 'ㄏㄠ' + T4);
    assert.equal(normalize('ㄏㄠ\u030C'), 'ㄏㄠ' + T3);
    for (const dot of ['\u00B7', '\u30FB', '\u2022', '\u2027', '\uFF65', T0]) {
      assert.equal(normalize(`ㄉㄜ${dot}`), 'ㄉㄜ' + T0, `dot U+${dot.codePointAt(0).toString(16)}`);
    }
  });

  test('一聲符號 ˉ 直接拿掉', () => {
    assert.equal(normalize(`ㄇㄠ${T1}`), 'ㄇㄠ');
    assert.equal(normalize('ㄇㄠ\u00AF'), 'ㄇㄠ');
    assert.equal(normalizeTyped(`ㄇㄚ${T1}ㄇㄚ`), 'ㄇㄚㄇㄚ');
  });

  test('空白（含全形空白）比對時拿掉，顯示時當音節分隔', () => {
    assert.equal(normalize('ㄏㄨㄛ' + T3 + '\u3000ㄔㄜ'), 'ㄏㄨㄛ' + T3 + 'ㄔㄜ');
    assert.equal(normalize('  ㄏㄨㄛ' + T3 + '   ㄔㄜ ', { keepSpaces: true }), 'ㄏㄨㄛ' + T3 + ' ㄔㄜ');
    assert.equal(mapChars('ㄇ\tㄠ ㄇ'), 'ㄇ ㄠ ㄇ');
  });

  test('音節之間的空格可以省略', () => {
    assert.equal(normalize('ㄏㄨㄛ' + T3 + 'ㄔㄜ'), normalize('ㄏㄨㄛ' + T3 + ' ㄔㄜ'));
    assert.deepEqual(splitSyllables('ㄏㄨㄛ' + T3 + 'ㄔㄜ'), ['ㄏㄨㄛ' + T3, 'ㄔㄜ']);
    assert.deepEqual(splitSyllables('ㄒㄧㄠ' + T3 + 'ㄇㄠ'), ['ㄒㄧㄠ' + T3, 'ㄇㄠ']);
    assert.deepEqual(splitSyllables('ㄇㄚㄇㄚ'), ['ㄇㄚ', 'ㄇㄚ']);
    assert.deepEqual(splitSyllables('ㄓㄨㄤ' + T4 + 'ㄓ'), ['ㄓㄨㄤ' + T4, 'ㄓ']);
  });

  test('輕聲寫在前面或後面都正規化成寫在音節後面', () => {
    assert.equal(normalize(T0 + 'ㄉㄜ'), 'ㄉㄜ' + T0);
    assert.equal(normalize('ㄉㄜ' + T0), 'ㄉㄜ' + T0);
    assert.equal(normalize(`ㄇㄚ ${T0}ㄇㄚ`, { keepSpaces: true }), `ㄇㄚ ㄇㄚ${T0}`);
    assert.equal(normalize(`ㄏㄠ${T3}${T0}ㄉㄜ`, { keepSpaces: true }), `ㄏㄠ${T3} ㄉㄜ${T0}`);
    assert.equal(normalize(`${T0}ㄉㄜ ${T0}ㄇㄚ`, { keepSpaces: true }), `ㄉㄜ${T0} ㄇㄚ${T0}`);
    // ˙ 夾在兩個沒有聲調的音節中間（沒有空格）：照課本寫法（˙ 寫在音節前面）算後面那個音節的輕聲
    assert.equal(normalize(`ㄇㄚ${T0}ㄇㄚ`, { keepSpaces: true }), `ㄇㄚ ㄇㄚ${T0}`);
    assert.equal(normalize(`ㄍㄜ${T0}ㄍㄜ`, { keepSpaces: true }), `ㄍㄜ ㄍㄜ${T0}`);
    assert.equal(normalize(`ㄧ${T0}ㄍㄜ`, { keepSpaces: true }), `ㄧ ㄍㄜ${T0}`);
    assert.equal(normalize(`ㄉㄨㄥ${T0}ㄒㄧ`), `ㄉㄨㄥㄒㄧ${T0}`);
    // 有空格就沒有疑問：空格在 ˙ 後面 → 前一個音節的；空格在 ˙ 前面 → 後一個音節的
    assert.equal(normalize(`ㄇㄚ${T0} ㄇㄚ`, { keepSpaces: true }), `ㄇㄚ${T0} ㄇㄚ`);
    assert.equal(normalize(`ㄇㄚ ${T0}ㄇㄚ`, { keepSpaces: true }), `ㄇㄚ ㄇㄚ${T0}`);
    // 後面的音節有自己的聲調時，˙ 只能是前一個音節的
    assert.equal(normalize(`ㄇㄚ${T0}ㄏㄠ${T3}`, { keepSpaces: true }), `ㄇㄚ${T0} ㄏㄠ${T3}`);
    // 最後面的 ˙ 一定屬於最後一個音節
    assert.equal(normalize(`ㄇㄚㄇㄚ${T0}`, { keepSpaces: true }), `ㄇㄚ ㄇㄚ${T0}`);
    // 正規化後的結果再正規化一次不會變
    for (const w of [`ㄇㄚ${T0}ㄇㄚ`, `ㄇㄚ${T0} ㄇㄚ`, `ㄇㄚ${T0}ㄏㄠ${T3}`]) {
      assert.equal(normalize(normalize(w, { keepSpaces: true }), { keepSpaces: true }), normalize(w, { keepSpaces: true }), w);
    }
  });

  test('一聲符號 ˉ 是音節分界：後面的 ˙ 屬於下一個音節', () => {
    assert.equal(normalize(`ㄇㄚ${T1}${T0}ㄇㄚ`, { keepSpaces: true }), `ㄇㄚ ㄇㄚ${T0}`);
    assert.equal(normalize(`ㄇㄚ${T1}${T0}ㄇㄚ`), `ㄇㄚㄇㄚ${T0}`);
    assert.equal(normalize(`ㄍㄜ${T1}${T0}ㄍㄜ`, { keepSpaces: true }), `ㄍㄜ ㄍㄜ${T0}`);
    // ¯、組合用長音符、全形 ￣ 也一樣
    for (const mark of ['\u00AF', '\u0304', '\uFFE3']) {
      assert.deepEqual(splitSyllables(`ㄇㄚ${mark}${T0}ㄇㄚ`), ['ㄇㄚ', `ㄇㄚ${T0}`], `U+${mark.codePointAt(0).toString(16)}`);
    }
    // 有空格時結果一樣
    assert.equal(normalize(`ㄇㄚ${T1} ${T0}ㄇㄚ`, { keepSpaces: true }), `ㄇㄚ ㄇㄚ${T0}`);
    // ˉ 結束音節，所以 ㄒㄧˉㄢ 是兩個音節（比對用的字串不變）
    assert.deepEqual(splitSyllables(`ㄒㄧ${T1}ㄢ`), ['ㄒㄧ', 'ㄢ']);
    assert.equal(normalize(`ㄒㄧ${T1}ㄢ`), 'ㄒㄧㄢ');
    assert.equal(normalize(`ㄇㄠ${T1}`, { keepSpaces: true }), 'ㄇㄠ');
    assert.deepEqual(checkSyllables(`ㄇㄚ${T1}${T0}ㄇㄚ`), []);
    // 打字時的正規化照舊：ˉ 直接拿掉
    assert.equal(normalizeTyped(`ㄇㄚ${T1}${T0}ㄇㄚ`), `ㄇㄚ${T0}ㄇㄚ`);
  });

  test('stripTones 拿掉 ˊˇˋ˙', () => {
    assert.equal(stripTones(`ㄋㄧ${T3}ㄏㄠ${T3}ㄉㄜ${T0}ㄖㄣ${T2}ㄉㄚ${T4}`), 'ㄋㄧㄏㄠㄉㄜㄖㄣㄉㄚ');
  });
});

describe('音節合理性檢查', () => {
  test('正常的詞沒有提醒', () => {
    for (const w of [`ㄋㄧ${T3} ㄏㄠ${T3}`, `ㄏㄨㄛ${T3}ㄔㄜ`, `ㄆㄧㄥ${T2} ㄍㄨㄛ${T3}`, 'ㄓ', 'ㄙ', 'ㄦ', 'ㄧ', `ㄩ${T2}`, `ㄐㄩ${T4}`, `${T0}ㄉㄜ`, 'ㄒㄧㄤ', `ㄨㄛ${T3}`]) {
      assert.deepEqual(checkSyllables(w), [], w);
    }
  });

  test('怪怪的音節給提醒', () => {
    assert.equal(checkSyllables('ㄅㄆ').length, 2);
    assert.match(checkSyllables(`${T3}ㄇㄚ`)[0], /前面沒有注音/);
    assert.match(checkSyllables(`ㄇㄚ${T3}${T4}`)[0], /兩個聲調/);
    assert.match(checkSyllables(`${T0}ㄇㄚ${T3}`)[0], /兩個聲調/);
    assert.match(checkSyllables('ㄐㄚ')[0], /ㄧ」或「ㄩ/);
    assert.match(checkSyllables('ㄓㄧ')[0], /不會接/);
    assert.match(checkSyllables('ㄏㄦ')[0], /ㄦ/);
    assert.match(checkSyllables('ㄅ')[0], /單獨/);
  });

  test('空格之間的一段被切成好幾個音節、新音節沒有聲母：提醒（常常是介音和韻母寫反了）', () => {
    for (const [w, split] of [
      ['ㄒㄧ ㄍㄚㄨ', 'ㄍㄚ ㄨ'],
      [`ㄆㄧㄥ${T2} ㄍㄛㄨ${T3}`, `ㄍㄛ ㄨ${T3}`],
      ['ㄏㄚㄨ', 'ㄏㄚ ㄨ'],
      ['ㄏㄛㄨ', 'ㄏㄛ ㄨ'],
    ]) {
      const issues = checkSyllables(w);
      assert.equal(issues.length, 1, `${w}: ${issues}`);
      assert.ok(issues[0].includes(`「${split}」`), `${w}: ${issues[0]}`);
      assert.match(issues[0], /順序.*空格/);
    }
    // 用空格分開、或有聲調當分界、或後面是聲母、或兒化的 ㄦ：不提醒
    for (const w of ['ㄏㄚ ㄨ', `ㄋㄧ${T3}ㄏㄠ${T3}`, `ㄒㄧㄠ${T3}ㄇㄠ`, 'ㄇㄠㄇㄧ', 'ㄒㄧㄤㄐㄧㄠ', 'ㄏㄨㄚㄦ', `ㄧ${T4} ㄉㄧㄢ${T3}ㄦ`, `ㄏㄨㄛ${T3}ㄔㄜ`]) {
      assert.deepEqual(checkSyllables(w), [], w);
    }
  });

  test('˙ 夾在兩個沒有聲調的音節中間（ㄇㄚ˙ㄇㄚ）：提醒位置不明確', () => {
    const issues = checkSyllables(`ㄇㄚ${T0}ㄇㄚ`);
    assert.equal(issues.length, 1, String(issues));
    assert.ok(issues[0].includes(`「ㄇㄚ ㄇㄚ${T0}」`), issues[0]);
    assert.ok(issues[0].includes(`「ㄇㄚ${T0} ㄇㄚ」`), issues[0]);
    assert.match(issues[0], /空格/);
    for (const w of [`ㄇㄚ${T0} ㄇㄚ`, `ㄇㄚ ${T0}ㄇㄚ`, `ㄇㄚㄇㄚ${T0}`, `${T0}ㄇㄚㄇㄚ`, `ㄇㄚ${T0}ㄏㄠ${T3}`, `ㄏㄠ${T3}${T0}ㄉㄜ`, `ㄇㄚ${T1}${T0}ㄇㄚ`]) {
      assert.deepEqual(checkSyllables(w), [], w);
    }
  });
});

describe('analyzeZhuyin（指定讀音用）', () => {
  test('切成標準寫法的音節，替換相似字元', () => {
    assert.deepEqual(analyzeZhuyin(`ㄏㄤ${T2}`), { syllables: [`ㄏㄤ${T2}`], error: null, warnings: [] });
    assert.deepEqual(analyzeZhuyin(`ㄧㄣ${T2} ㄏㄤ${T2}`).syllables, [`ㄧㄣ${T2}`, `ㄏㄤ${T2}`]);
    assert.deepEqual(analyzeZhuyin(`ㄧㄣ${T2}ㄏㄤ${T2}`).syllables, [`ㄧㄣ${T2}`, `ㄏㄤ${T2}`]);
    assert.deepEqual(analyzeZhuyin('ㄒ一ㄠ\u00B4').syllables, [`ㄒㄧㄠ${T2}`]);
    assert.deepEqual(analyzeZhuyin(`${T0}ㄉㄜ`).syllables, [`ㄉㄜ${T0}`]);
    assert.deepEqual(analyzeZhuyin(`ㄉㄜ\u00B7`).syllables, [`ㄉㄜ${T0}`]);
    assert.deepEqual(analyzeZhuyin(`ㄇㄚ${T1}`).syllables, ['ㄇㄚ']);
  });

  test('不能用的注音：不是注音的字元、沒有注音、只有聲調、聲調前面沒有注音', () => {
    assert.match(analyzeZhuyin(`ㄍㄡ${T3}x`).error, /不是注音的字元：「x」/);
    assert.match(analyzeZhuyin('ㄪ').error, /不是注音/);
    assert.match(analyzeZhuyin('\u200B').error, /沒有注音/);
    assert.match(analyzeZhuyin('  ').error, /沒有注音/);
    assert.match(analyzeZhuyin(T3).error, /只有聲調/);
    assert.match(analyzeZhuyin(`ㄧㄣ${T2} ${T2}`).error, /「ˊ」前面沒有注音/);
    assert.match(analyzeZhuyin('ㄇㄚ \u0007').error, /U\+0007/);
  });

  test('怪怪的音節只給提醒', () => {
    const a = analyzeZhuyin('ㄐㄚ');
    assert.equal(a.error, null);
    assert.equal(a.warnings.length, 1);
  });

  test('一個音節兩個聲調不能用（照正確讀音打永遠打不掉）', () => {
    for (const [written, shown] of [
      [`ㄏㄤ${T2}${T4}`, `ㄏㄤ${T2}${T4}`],
      [`${T0}ㄉㄜ${T2}`, `${T0}ㄉㄜ${T2}`],
      [`ㄉㄜ${T0}${T2}`, `ㄉㄜ${T0}${T2}`],
      [`ㄇㄚ${T3}${T4}`, `ㄇㄚ${T3}${T4}`],
      [`ㄧㄣ${T2} ㄏㄤ${T2}${T4}`, `ㄏㄤ${T2}${T4}`],
    ]) {
      const a = analyzeZhuyin(written);
      assert.deepEqual(a.syllables, [], written);
      assert.equal(a.error, `「${shown}」有兩個聲調，一個音節只能有一個聲調`, written);
    }
    // 一個聲調、輕聲寫在前面或後面、一聲符號：照樣可以
    for (const ok of [`ㄏㄤ${T2}`, `${T0}ㄉㄜ`, `ㄉㄜ${T0}`, `ㄇㄚ${T1}`, `ㄇㄚ${T1}${T0}ㄇㄚ`]) {
      assert.equal(analyzeZhuyin(ok).error, null, ok);
    }
  });

  test('moeStyle：輕聲移到前面（教育部寫法）', () => {
    assert.equal(moeStyle(`ㄉㄜ${T0}`), `${T0}ㄉㄜ`);
    assert.equal(moeStyle(`ㄏㄤ${T2}`), `ㄏㄤ${T2}`);
    assert.equal(moeStyle(T0), T0);
    assert.equal(moeStyle(''), '');
  });
});

describe('比對', () => {
  test('normalizeTyped 不調整輕聲位置、可以選擇拿掉聲調', () => {
    assert.equal(normalizeTyped(`${T0}ㄉㄜ`), `${T0}ㄉㄜ`);
    assert.equal(normalizeTyped(`ㄋㄧ${T3}ㄏㄠ${T3}`, false), 'ㄋㄧㄏㄠ');
    assert.equal(normalizeTyped('一'), 'ㄧ');
  });

  test('answerVariants：輕聲可以先打或後打', () => {
    assert.deepEqual(answerVariants([`ㄉㄜ${T0}`]), [`ㄉㄜ${T0}`, `${T0}ㄉㄜ`]);
    assert.deepEqual(answerVariants(['ㄇㄚ', `ㄇㄚ${T0}`]).sort(), [`ㄇㄚㄇㄚ${T0}`, `ㄇㄚ${T0}ㄇㄚ`].sort());
    assert.deepEqual(answerVariants([`ㄋㄧ${T3}`, `ㄏㄠ${T3}`]), [`ㄋㄧ${T3}ㄏㄠ${T3}`]);
    assert.deepEqual(answerVariants([`ㄋㄧ${T3}`, `ㄉㄜ${T0}`], false), ['ㄋㄧㄉㄜ']);
    assert.deepEqual(answerVariants(`ㄏㄨㄛ${T3} ㄔㄜ`), [`ㄏㄨㄛ${T3}ㄔㄜ`]);
  });

  test('compareToAnswer：exact / prefix / none', () => {
    const v = answerVariants([`ㄉㄜ${T0}`]);
    assert.equal(compareToAnswer(`ㄉㄜ${T0}`, v), 'exact');
    assert.equal(compareToAnswer(`${T0}ㄉㄜ`, v), 'exact');
    assert.equal(compareToAnswer(T0, v), 'prefix');
    assert.equal(compareToAnswer('ㄉ', v), 'prefix');
    assert.equal(compareToAnswer('ㄉㄜ', v), 'prefix');
    assert.equal(compareToAnswer('ㄊ', v), 'none');
    assert.equal(compareToAnswer('', v), 'none');
    assert.equal(compareToAnswer(`ㄉㄜ${T0}ㄉ`, v), 'none');
  });
});
