import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import { charsForSyllable, isIdeograph, isRadical, lookupReadings, syllableLetters, toHanzi } from '../src/hanzi.js';

// 用跳脫字元寫聲調，避免測試本身用到長得像的字。
const T3 = 'ˇ'; // ˇ
const T0 = '˙'; // ˙

/** 不在注音表裡的字（U+2A6A5）。 */
const RARE = '\u{2A6A5}';

describe('國字', () => {
  test('isIdeograph：國字才算，注音、標點、私用區不算', () => {
    for (const ch of ['一', '\uF900', '豈', RARE, '\u3007']) assert.equal(isIdeograph(ch), true, ch);
    for (const ch of ['ㄅ', 'a', '，', '\uE000', '\u3005', '\u2F00']) assert.equal(isIdeograph(ch), false, ch);
  });

  test('toHanzi：相容區的字換成一般的字（U+F900 → 豈）；從 PDF 複製的康熙部首、部首補充字換成一樣的國字', () => {
    assert.equal(toHanzi('\uF900'), '豈');
    assert.equal(toHanzi('你'), '你');
    assert.equal(toHanzi(RARE), RARE);
    assert.deepEqual(Array.from('\u2F08\u2F1D\u2F47\u2F49\u2F8F\u2E9F').map(toHanzi), Array.from('人口日月行母'));
    assert.equal(toHanzi('\u2F00'), '一');
    // U+2EA0 部首沒有對應的國字
    assert.equal(isRadical('\u2EA0'), true);
    assert.equal(toHanzi('\u2EA0'), null);
    for (const ch of ['ㄅ', 'a', '，', ' ', '\uE000']) assert.equal(toHanzi(ch), null, ch);
  });
});

describe('查注音表', () => {
  test('預設讀音在第一個；查不到回傳 null', () => {
    assert.deepEqual(lookupReadings('你'), [`ㄋㄧ${T3}`]);
    assert.equal(lookupReadings('大')[0], 'ㄉㄚˋ');
    assert.equal(lookupReadings(RARE), null);
    assert.equal(lookupReadings(''), null);
  });

  test('charsForSyllable：讀這個音節的字，照表的順序（4808 常用字在前），最多 limit 個；輕聲寫前寫後都一樣', () => {
    const xiao = charsForSyllable(`ㄒㄧㄠ${T3}`);
    assert.equal(xiao[0], '小');
    assert.deepEqual(charsForSyllable(`ㄒㄧㄠ${T3}`, 5), xiao.slice(0, 5));
    assert.equal(charsForSyllable(`ㄒㄧㄠ${T3}`, 5).length, 5);
    assert.ok(xiao.every((ch) => lookupReadings(ch).includes(`ㄒㄧㄠ${T3}`)));
    assert.equal(new Set(xiao).size, xiao.length);
    assert.deepEqual(charsForSyllable(`${T0}ㄉㄜ`), charsForSyllable(`ㄉㄜ${T0}`));
    assert.ok(charsForSyllable(`ㄉㄜ${T0}`).includes('的'));
    // 4808 常用字都排在次常用字前面
    const common = new Set(Array.from(readFileSync(new URL('./fixtures/moe4808.txt', import.meta.url), 'utf8').trim()));
    const flags = xiao.map((ch) => common.has(ch));
    assert.deepEqual(flags, flags.slice().sort((a, b) => b - a));
    // 表裡沒有的音節（例如 ㄐㄚ）：空陣列
    assert.deepEqual(charsForSyllable('ㄐㄚ'), []);
  });

  test('charsForSyllable anyTone：注音字母一樣、任何聲調的字（詞裡的輕聲用），照表的順序', () => {
    const any = charsForSyllable(`${T0}ㄇㄚ`, Infinity, { anyTone: true });
    for (const ch of ['媽', '麻', '馬', '罵', '嗎']) assert.ok(any.includes(ch), ch);
    assert.equal(new Set(any).size, any.length);
    assert.ok(any.every((ch) => lookupReadings(ch).some((r) => syllableLetters(r) === 'ㄇㄚ')));
    assert.deepEqual(charsForSyllable('ㄇㄚ', Infinity, { anyTone: true }), any);
    assert.deepEqual(charsForSyllable(`ㄇㄚ${T0}`, 3, { anyTone: true }), any.slice(0, 3));
    // 不加 anyTone 時只有讀 ˙ㄇㄚ 的字
    assert.deepEqual(charsForSyllable(`${T0}ㄇㄚ`), ['嗎', '嘛']);
    assert.deepEqual(charsForSyllable('ㄐㄚ', Infinity, { anyTone: true }), []);
  });

  test('syllableLetters：只留注音字母', () => {
    assert.equal(syllableLetters(`ㄇㄚ${T0}`), 'ㄇㄚ');
    assert.equal(syllableLetters(`${T0}ㄉㄜ`), 'ㄉㄜ');
    assert.equal(syllableLetters(`ㄒㄧㄠ${T3}`), 'ㄒㄧㄠ');
    assert.equal(syllableLetters(''), '');
  });
});
