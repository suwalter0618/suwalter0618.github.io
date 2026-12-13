// 內建注音表（src/data/readings.js，由 tools/build_readings.py 產生）的檢查。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import { READINGS_META, READINGS_TABLE } from '../src/data/readings.js';
import { lookupReadings, readingsCount } from '../src/hanzi.js';
import { normalize } from '../src/zhuyin.js';

const get = (ch) => lookupReadings(ch) ?? [];
const only = (ch, ...readings) => assert.deepEqual(get(ch), readings, ch);

describe('注音表格式', () => {
  test('每一行是「一個國字<tab>讀音 讀音…」，字不重複，讀音是合法的單一音節（教育部寫法）', () => {
    const lines = READINGS_TABLE.split('\n').filter(Boolean);
    assert.equal(lines.length, READINGS_META.chars);
    assert.equal(readingsCount(), READINGS_META.chars);
    const seen = new Set();
    let total = 0;
    const syllable = /^˙?[ㄅ-ㄩ]{1,3}[ˊˇˋ]?$/u;
    for (const line of lines) {
      const [ch, readings, ...rest] = line.split('\t');
      assert.equal(rest.length, 0, line);
      assert.equal(Array.from(ch).length, 1, line);
      assert.match(ch, /^(?=\p{Script=Han})\p{Ideographic}$/u, line);
      const cp = ch.codePointAt(0);
      assert.ok(!(cp >= 0xE000 && cp <= 0xF8FF) && cp < 0xF0000, `私用區的字 ${line}`);
      assert.ok(!seen.has(ch), `重複的字 ${ch}`);
      seen.add(ch);
      const list = readings.split(' ');
      assert.ok(list.length >= 1);
      assert.equal(new Set(list).size, list.length, `重複的讀音 ${line}`);
      for (const r of list) {
        assert.match(r, syllable, line);
        // 教育部寫法：輕聲在前；正規化後就是輕聲在後
        if (r.startsWith('˙')) assert.equal(normalize(r), `${r.slice(1)}˙`);
      }
      total += list.length;
    }
    assert.equal(total, READINGS_META.readings);
  });

  test('資料版本', () => {
    assert.deepEqual(
      { cns: READINGS_META.cns, concised: READINGS_META.concised, revised: READINGS_META.revised, mini: READINGS_META.mini },
      { cns: '20260805', concised: '2014_20260929', revised: '2015_20260929', mini: '2019_20260929' },
    );
  });

  test('教育部 4808 常用字全部查得到', () => {
    const common = Array.from(readFileSync(new URL('./fixtures/moe4808.txt', import.meta.url), 'utf8').trim());
    assert.equal(common.length, 4808);
    assert.equal(new Set(common).size, 4808);
    const missing = common.filter((ch) => !lookupReadings(ch));
    assert.deepEqual(missing, []);
  });
});

describe('讀音（台灣標準）', () => {
  test('只有一個讀音的字', () => {
    only('垃', 'ㄌㄜˋ');
    only('圾', 'ㄙㄜˋ'); // 沒有 ㄐㄧˊ
    only('危', 'ㄨㄟˊ');
    only('微', 'ㄨㄟˊ'); // 沒有 ㄨㄟ
    only('企', 'ㄑㄧˋ');
    only('暫', 'ㄓㄢˋ');
    only('綜', 'ㄗㄨㄥˋ');
    only('癌', 'ㄞˊ');
    only('帆', 'ㄈㄢˊ');
    only('息', 'ㄒㄧˊ');
    only('惜', 'ㄒㄧˊ');
    only('夕', 'ㄒㄧˋ');
    only('誼', 'ㄧˋ');
    only('究', 'ㄐㄧㄡˋ');
    only('髮', 'ㄈㄚˇ');
    only('蝸', 'ㄍㄨㄚ');
  });

  test('期：預設 ㄑㄧˊ，也收 ㄐㄧ，沒有 ㄑㄧ', () => {
    assert.equal(get('期')[0], 'ㄑㄧˊ');
    assert.ok(get('期').includes('ㄐㄧ'));
    assert.ok(!get('期').includes('ㄑㄧ'));
  });

  test('質：預設 ㄓˊ', () => {
    assert.equal(get('質')[0], 'ㄓˊ');
  });

  test('行：有 ㄒㄧㄥˊ 和 ㄏㄤˊ；和：沒有 ㄉㄨㄥ；的：有 ˙ㄉㄜ', () => {
    assert.ok(get('行').includes('ㄒㄧㄥˊ') && get('行').includes('ㄏㄤˊ'), String(get('行')));
    assert.ok(get('和').length > 0 && !get('和').includes('ㄉㄨㄥ'), String(get('和')));
    assert.ok(get('的').includes('˙ㄉㄜ'), String(get('的')));
  });

  test('變調不算：一 只有 ㄧ；不 有 ㄅㄨˋ、沒有 ㄅㄨˊ', () => {
    only('一', 'ㄧ');
    assert.equal(get('不')[0], 'ㄅㄨˋ');
    assert.ok(!get('不').includes('ㄅㄨˊ'));
  });

  test('辭典「多音參見訊息」裡收在別的字頭底下（▲）的讀音也算：唇 ㄔㄨㄣˊ、万 ㄨㄢˋ、糸 ㄙ、台 ㄊㄞˊ', () => {
    // 重編 唇：(一)ㄔㄨㄣˊ（▲，收在別的字頭）、(二)ㄓㄣ，照參見訊息的序號 ㄔㄨㄣˊ 在前
    assert.deepEqual(get('唇'), ['ㄔㄨㄣˊ', 'ㄓㄣ']);
    for (const [ch, r] of [['万', 'ㄨㄢˋ'], ['糸', 'ㄙ'], ['据', 'ㄐㄩˋ'], ['台', 'ㄊㄞˊ'], ['种', 'ㄓㄨㄥˇ'], ['听', 'ㄊㄧㄥ']]) {
      assert.ok(get(ch).includes(r), `${ch} ${get(ch)}`);
    }
  });

  test('重編只把它收成異體字（沒有注音）的字用正字的讀音：体→體、蚕→蠶', () => {
    // 全字庫 体 ㄅㄣˋ ㄊㄧˇ、蚕 ㄊㄧㄢˇ ㄘㄢˊ：第一個都不是正字的讀音
    only('体', 'ㄊㄧˇ');
    only('蚕', 'ㄘㄢˊ');
    only('鰌', 'ㄑㄧㄡ');
    only('媿', 'ㄎㄨㄟˋ');
    assert.deepEqual(get('煖'), ['ㄋㄨㄢˇ', 'ㄒㄩㄢ']);
  });

  test('預設讀音調整：台 ㄊㄞˊ；的 ˙ㄉㄜ（小字典裡最常見）', () => {
    assert.equal(get('台')[0], 'ㄊㄞˊ');
    assert.equal(get('的')[0], '˙ㄉㄜ');
  });
});
