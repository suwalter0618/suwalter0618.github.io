import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { enabledReadings, gameEntries, isIdeograph, lookupReadings, parseHanziText, pruneDisabled } from '../src/hanzi.js';

// 用跳脫字元寫聲調，避免測試本身用到長得像的字。
const T2 = 'ˊ'; // ˊ
const T3 = 'ˇ'; // ˇ
const T4 = 'ˋ'; // ˋ
const T0 = '˙'; // ˙

/** 不在注音表裡的字（U+2A6A5）。 */
const RARE = '\u{2A6A5}';

const chars = (r) => r.entries.map((e) => e.char).join('');
const readingsOf = (r) => Object.fromEntries(r.entries.map((e) => [e.char, e.readings]));
const messages = (list) => list.map((x) => x.message);

describe('國字清單', () => {
  test('每個不同的國字一個方塊，照第一次出現的順序；空白、標點、英文、數字都略過', () => {
    const r = parseHanziText('你我他，你！ abc 123 大\n小、山。我');
    assert.equal(chars(r), '你我他大小山');
    assert.deepEqual(r.entries.map((e) => e.index), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.warnings, []);
  });

  test('預設的字都查得到，預設讀音在第一個', () => {
    const r = parseHanziText('你我他大小山水火人口日月');
    assert.deepEqual(r.errors, []);
    assert.equal(r.entries.length, 12);
    assert.ok(r.entries.every((e) => e.source === 'table' && e.readings.length >= 1));
    assert.deepEqual(readingsOf(r)['大'], [`ㄉㄚ${T4}`, `ㄉㄞ${T4}`]);
    assert.deepEqual(readingsOf(r)['你'], [`ㄋㄧ${T3}`]);
  });

  test('isIdeograph：國字才算，注音、標點、私用區不算', () => {
    for (const ch of ['一', '\uF900', '\u8C48', RARE, '\u3007']) assert.equal(isIdeograph(ch), true, ch);
    for (const ch of ['ㄅ', 'a', '，', '\uE000', '\u3005', '\u2F00']) assert.equal(isIdeograph(ch), false, ch);
  });

  test('相容區的字換成一般的字（U+F900 → 豈）', () => {
    const r = parseHanziText('\uF900\u8C48');
    assert.equal(chars(r), '\u8C48');
    assert.equal(r.entries[0].source, 'table');
  });

  test('從 PDF 複製的康熙部首、部首補充字（⼈⼝⽇⽉⾏⺟）換成一樣的國字；沒有對應國字的部首（⺠）用黃字提醒', () => {
    let r = parseHanziText('你我\u2F08\u2F1D\u2F47\u2F49\u2F8F\u2E9F');
    assert.equal(chars(r), '你我人口日月行母');
    assert.ok(r.entries.every((e) => e.source === 'table'), JSON.stringify(r.entries));
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.warnings, []);
    // 只有部首字也是一個字；指定讀音也可以用部首字寫
    r = parseHanziText('\u2F8F');
    assert.deepEqual(r.entries.map((e) => e.char), ['行']);
    r = parseHanziText(`\u2F8F=ㄏㄤ${T2}，\u2F08`);
    assert.deepEqual(readingsOf(r), { 行: [`ㄏㄤ${T2}`], 人: lookupReadings('人') });
    // 部首 ⼀ 在注音裡和國字「一」一樣當成 ㄧ
    r = parseHanziText(`小=ㄒ\u2F00ㄠ${T3}`);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(readingsOf(r), { 小: [`ㄒㄧㄠ${T3}`] });
    // ⺠（U+2EA0）沒有對應的國字：略過，但用黃字提醒（不會默默不見）
    r = parseHanziText('\u2EA0我\u2EA0');
    assert.equal(chars(r), '我');
    assert.deepEqual(messages(r.warnings), ['「\u2EA0」是部首符號，不是一般的國字，會略過；請改打一般的國字']);
  });

  test('查不到注音的字：紅色錯誤，請用 X=注音 指定；指定之後就可以用', () => {
    let r = parseHanziText(`山${RARE}`);
    assert.deepEqual(messages(r.errors), [`查不到「${RARE}」的注音，請用 ${RARE}=注音 指定`]);
    assert.equal(r.entries[1].source, 'missing');
    assert.deepEqual(r.entries[1].readings, []);
    r = parseHanziText(`山，${RARE}=ㄓㄜ${T2}`);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(readingsOf(r)[RARE], [`ㄓㄜ${T2}`]);
    assert.equal(r.entries[1].source, 'override');
  });

  test('沒有寫成「字=注音」的注音、「=」前面沒有國字：黃色提醒，那段不會用到', () => {
    const r = parseHanziText(`ㄋㄧ${T3} ㄏㄠ${T3}，山，=ㄇㄠ`);
    assert.equal(chars(r), '山');
    assert.deepEqual(r.errors, []);
    assert.equal(r.warnings.length, 2);
    assert.match(r.warnings[0].message, /「ㄋㄧˇ ㄏㄠˇ」前面沒有「字=」/);
    assert.match(r.warnings[1].message, /「=ㄇㄠ」：「=」前面沒有國字/);
  });
});

describe('指定讀音', () => {
  test('字=注音：只收指定的讀音；好幾個讀音用 / 或 ／ 分開', () => {
    let r = parseHanziText(`行=ㄏㄤ${T2}`);
    assert.deepEqual(readingsOf(r), { 行: [`ㄏㄤ${T2}`] });
    assert.equal(r.entries[0].source, 'override');
    assert.deepEqual(r.entries[0].table, lookupReadings('行'));
    for (const sep of ['/', '／']) {
      r = parseHanziText(`行=ㄒㄧㄥ${T2}${sep}ㄏㄤ${T2}`);
      assert.deepEqual(r.errors, []);
      assert.deepEqual(readingsOf(r), { 行: [`ㄒㄧㄥ${T2}`, `ㄏㄤ${T2}`] }, sep);
    }
  });

  test('詞=注音 注音：N 個字配 N 個音節（銀行=ㄧㄣˊ ㄏㄤˊ 讓 行 只收 ㄏㄤˊ）', () => {
    const r = parseHanziText(`銀行=ㄧㄣ${T2} ㄏㄤ${T2}`);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(readingsOf(r), { 銀: [`ㄧㄣ${T2}`], 行: [`ㄏㄤ${T2}`] });
    // 音節之間不寫空格也可以；好幾種念法用 / 分開
    const s = parseHanziText(`行列=ㄏㄤ${T2}ㄌㄧㄝ${T4}/ㄒㄧㄥ${T2} ㄌㄧㄝ${T4}`);
    assert.deepEqual(s.errors, []);
    assert.deepEqual(readingsOf(s), { 行: [`ㄏㄤ${T2}`, `ㄒㄧㄥ${T2}`], 列: [`ㄌㄧㄝ${T4}`] });
  });

  test('同一個字指定好幾次：讀音合在一起；指定的字在清單裡照第一次出現的順序', () => {
    const r = parseHanziText(`山，銀行=ㄧㄣ${T2} ㄏㄤ${T2}，行人=ㄒㄧㄥ${T2} ㄖㄣ${T2}，山`);
    assert.equal(chars(r), '山銀行人');
    assert.deepEqual(readingsOf(r)['行'], [`ㄏㄤ${T2}`, `ㄒㄧㄥ${T2}`]);
    assert.equal(r.entries[0].source, 'table');
  });

  test('注音到逗號、句號或下一個國字為止；「=」前後可以有空格', () => {
    const r = parseHanziText(`行 = ㄏㄤ${T2} 山水。月=ㄩㄝ${T4}！日`);
    assert.deepEqual(r.errors, []);
    assert.equal(chars(r), '行山水月日');
    assert.deepEqual(readingsOf(r)['行'], [`ㄏㄤ${T2}`]);
    assert.deepEqual(readingsOf(r)['月'], [`ㄩㄝ${T4}`]);
  });

  test('原本的正規化照樣適用：注音裡的「一」是 ㄧ、聲調替代符號、輕聲寫前寫後都可以（顯示成教育部寫法）', () => {
    const r = parseHanziText(`小=ㄒ一ㄠ${T3}，好=ㄏㄠ\u00B4，的=ㄉㄜ${T0}，呢=\u00B7ㄋㄜ`);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(readingsOf(r), { 小: [`ㄒㄧㄠ${T3}`], 好: [`ㄏㄠ${T2}`], 的: [`${T0}ㄉㄜ`], 呢: [`${T0}ㄋㄜ`] });
  });

  test('紅色錯誤：音節數和字數不一樣、不是注音的字元、沒有注音、只有聲調、一個音節兩個聲調', () => {
    const cases = [
      [`行=ㄏㄤ${T2}${T4}`, /「行=ㄏㄤˊˋ」：「ㄏㄤˊˋ」有兩個聲調/],
      [`的=${T0}ㄉㄜ${T2}`, /「的=˙ㄉㄜˊ」：「˙ㄉㄜˊ」有兩個聲調/],
      [`行=ㄒㄧㄥ${T2}/ㄏㄤ${T2}${T4}`, /「ㄏㄤˊˋ」有兩個聲調/],
      [`銀行=ㄧㄣ${T2} ㄏㄤ${T2}${T4}`, /「ㄏㄤˊˋ」有兩個聲調/],
      [`銀行=ㄧㄣ${T2}`, /「銀行」有 2 個字，注音「ㄧㄣˊ」卻是 1 個音節/],
      [`行=ㄒㄧㄥ${T2} ㄏㄤ${T2}`, /一個字只能配一個音節.*請用「\/」分開/],
      [`狗=ㄍㄡ${T3}x`, /不是注音的字元：「x」/],
      ['貓=', /「=」後面沒有注音/],
      ['貓=/', /「=」後面沒有注音/],
      [`貓=${T3}`, /只有聲調/],
      [`行=ㄏㄤ${T2}/ㄏㄤ${T2} ㄏㄤ${T2}`, /一個字只能配一個音節/],
      [`我喜歡銀行=ㄧㄣ${T2} ㄏㄤ${T2}`, /「我喜歡銀行」有 5 個字.*只要指定「銀行」的話，請在「銀行」前面加逗號（我喜歡，銀行=…）/],
      [`山${RARE}=ㄓㄜ${T2}`, /「山𪚥」有 2 個字/],
    ];
    for (const [text, re] of cases) {
      const r = parseHanziText(text);
      assert.equal(r.errors.length, 1, `${text}: ${messages(r.errors)}`);
      assert.match(r.errors[0].message, re, text);
      // 有錯的指定不會套用（字還在清單裡，用注音表的讀音）
      for (const e of r.entries) assert.notEqual(e.source, 'override', text);
    }
  });

  test('注音後面直接接國字「一」：說明「一」會當成 ㄧ', () => {
    const r = parseHanziText(`行=ㄏㄤ${T2}一個`);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0].message, /「ㄏㄤˊ ㄧ」是 2 個音節.*國字「一」會當成 ㄧ/);
    assert.deepEqual(parseHanziText(`行=ㄏㄤ${T2}，一個`).errors, []);
  });

  test('黃色提醒：指定的讀音不在注音表上、看起來怪怪的音節（仍然可以開始）', () => {
    const r = parseHanziText(`我=ㄨㄛ，家=ㄐㄚ`);
    assert.deepEqual(r.errors, []);
    assert.equal(r.warnings.length, 3, messages(r.warnings).join('\n'));
    assert.ok(messages(r.warnings).some((m) => /「家=ㄐㄚ」：「ㄐㄚ」：「ㄐ」後面通常要接/.test(m)));
    assert.ok(messages(r.warnings).some((m) => /「我」的注音表沒有「ㄨㄛ」（表上是 ㄨㄛˇ）/.test(m)));
    assert.ok(messages(r.warnings).some((m) => /「家」的注音表沒有「ㄐㄚ」/.test(m)));
    assert.deepEqual(readingsOf(r), { 我: ['ㄨㄛ'], 家: ['ㄐㄚ'] });
  });

  test('有錯的指定不會再多報「查不到注音」', () => {
    const r = parseHanziText(`${RARE}=ㄍㄡ${T3}x`);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0].message, /不是注音/);
  });
});

describe('讀音開關', () => {
  test('關掉的讀音不收；全部關掉時還是全部收；指定讀音的字不受影響', () => {
    const r = parseHanziText(`大，行=ㄏㄤ${T2}`);
    const [da, xing] = r.entries;
    assert.deepEqual(enabledReadings(da, { 大: [`ㄉㄚ${T4}`] }), [`ㄉㄞ${T4}`]);
    assert.deepEqual(enabledReadings(da, { 大: [`ㄉㄚ${T4}`, `ㄉㄞ${T4}`] }), [`ㄉㄚ${T4}`, `ㄉㄞ${T4}`]);
    assert.deepEqual(enabledReadings(da, { 大: 'oops' }), [`ㄉㄚ${T4}`, `ㄉㄞ${T4}`]);
    assert.deepEqual(enabledReadings(xing, { 行: [`ㄏㄤ${T2}`] }), [`ㄏㄤ${T2}`]);
    assert.deepEqual(gameEntries(r.entries, { 大: [`ㄉㄚ${T4}`] }), [
      { char: '大', readings: [`ㄉㄞ${T4}`] },
      { char: '行', readings: [`ㄏㄤ${T2}`] },
    ]);
  });

  test('pruneDisabled：只留注音表上的讀音；全部關掉（舊資料或壞資料）的字整個拿掉，畫面上才點得動', () => {
    const xing = lookupReadings('行');
    assert.ok(xing.length >= 2);
    assert.deepEqual(pruneDisabled({ 行: xing.slice() }), {});
    assert.deepEqual(pruneDisabled({ 行: [xing[1], 'ㄅ', xing[1]] }), { 行: [xing[1]] });
    assert.deepEqual(pruneDisabled({ 你: [`ㄋㄧ${T3}`], [RARE]: ['ㄅ'], 大: ['ㄅ'] }), {});
    assert.deepEqual(pruneDisabled({ 大: 'oops' }), {});
    assert.deepEqual(pruneDisabled(null), {});
  });

  test('gameEntries 略過查不到注音的字', () => {
    assert.deepEqual(gameEntries(parseHanziText(`山${RARE}`).entries), [{ char: '山', readings: ['ㄕㄢ'] }]);
  });
});
