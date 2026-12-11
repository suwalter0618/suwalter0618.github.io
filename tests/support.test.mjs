import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parseHanziText } from '../src/hanzi.js';
import { parseUrlOptions } from '../src/options.js';
import { mulberry32 } from '../src/rng.js';
import {
  DEFAULT_CHARS,
  DEFAULT_SETTINGS,
  LEGACY_STORAGE_KEY,
  STORAGE_KEY,
  clampTotal,
  loadSaved,
  migrateLegacyWords,
  sanitizeDisabled,
  sanitizeSettings,
  saveState,
} from '../src/storage.js';

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    data,
  };
}

describe('localStorage', () => {
  test('key 是 zhuyinDrop.v2（舊版是 zhuyinDrop.v1）', () => {
    assert.equal(STORAGE_KEY, 'zhuyinDrop.v2');
    assert.equal(LEGACY_STORAGE_KEY, 'zhuyinDrop.v1');
  });

  test('第一次使用：預設國字與預設設定', () => {
    const saved = loadSaved(memoryStorage());
    assert.equal(saved.firstVisit, true);
    assert.equal(saved.migrated, false);
    assert.equal(saved.chars, '你我他大小山水火人口日月');
    assert.equal(DEFAULT_CHARS, saved.chars);
    assert.deepEqual(saved.disabled, {});
    assert.deepEqual(saved.settings, { speed: 'slow', totalBlocks: null, requireTones: true, showHint: false, sound: true });
    assert.deepEqual(loadSaved(null).settings, DEFAULT_SETTINGS);
  });

  test('存了再讀回來一樣（清空的國字也保留）', () => {
    const storage = memoryStorage();
    const settings = { speed: 'fast', totalBlocks: 7, requireTones: false, showHint: true, sound: false };
    const disabled = { 大: ['ㄉㄞˋ'] };
    assert.equal(saveState(storage, { chars: '', disabled, settings }), true);
    const saved = loadSaved(storage);
    assert.equal(saved.firstVisit, false);
    assert.equal(saved.chars, '');
    assert.deepEqual(saved.disabled, disabled);
    assert.deepEqual(saved.settings, settings);
    assert.deepEqual(JSON.parse(storage.data.get(STORAGE_KEY)), { chars: '', disabled, settings });
  });

  test('壞掉的資料、存取錯誤時用預設值', () => {
    for (const bad of ['{not json', '42', '[]', 'null', '"x"']) {
      const saved = loadSaved(memoryStorage({ [STORAGE_KEY]: bad }));
      assert.equal(saved.chars, DEFAULT_CHARS, bad);
      assert.deepEqual(saved.settings, DEFAULT_SETTINGS, bad);
    }
    const odd = loadSaved(memoryStorage({ [STORAGE_KEY]: JSON.stringify({ chars: 5, disabled: 'x', settings: [] }) }));
    assert.deepEqual([odd.chars, odd.disabled, odd.settings], [DEFAULT_CHARS, {}, { ...DEFAULT_SETTINGS }]);
    const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
    assert.equal(loadSaved(throwing).chars, DEFAULT_CHARS);
    assert.equal(saveState(throwing, { chars: 'x', disabled: {}, settings: {} }), false);
  });

  test('設定值檢查', () => {
    assert.deepEqual(sanitizeSettings({ speed: 'warp', totalBlocks: 500, requireTones: 'yes', sound: 0 }), {
      ...DEFAULT_SETTINGS,
      totalBlocks: 99,
    });
    assert.equal(sanitizeSettings({ totalBlocks: 0 }).totalBlocks, 1);
    assert.equal(sanitizeSettings({ totalBlocks: null }).totalBlocks, null);
    assert.equal(clampTotal(''), null);
    assert.equal(clampTotal('abc'), null);
    assert.equal(clampTotal('12'), 12);
    assert.equal(clampTotal(7.6), 8);
  });

  test('讀音開關的資料檢查：只留一個國字對應讀音陣列', () => {
    assert.deepEqual(sanitizeDisabled({ 大: ['ㄉㄞˋ', 'ㄉㄞˋ', 3, ''], 行: [], ab: ['x'], ㄅ: ['x'], 山: 'ㄕㄢ' }), { 大: ['ㄉㄞˋ'] });
    assert.deepEqual(sanitizeDisabled(null), {});
    assert.deepEqual(sanitizeDisabled([['大', ['ㄉㄞˋ']]]), {});
    assert.deepEqual(sanitizeDisabled({ 大: ['x'.repeat(9)] }), {});
  });

  test('從 v1 搬過來：設定照搬；舊詞語只留有國字的項目，沒有就用預設國字', () => {
    const v1Settings = { speed: 'medium', totalBlocks: 12, requireTones: false, showHint: true, sound: false };
    const storage = memoryStorage({
      [LEGACY_STORAGE_KEY]: JSON.stringify({ words: 'ㄋㄧˇ ㄏㄠˇ, ㄏㄨㄛˇ ㄔㄜ, 蘋果=ㄆㄧㄥˊ ㄍㄨㄛˇ, ㄒㄧㄠˇ ㄇㄠ；火車=ㄏㄨㄛˇㄔㄜ', settings: v1Settings }),
    });
    const saved = loadSaved(storage);
    assert.equal(saved.migrated, true);
    assert.equal(saved.firstVisit, false);
    assert.equal(saved.chars, '蘋果=ㄆㄧㄥˊ ㄍㄨㄛˇ，火車=ㄏㄨㄛˇㄔㄜ');
    assert.deepEqual(saved.settings, v1Settings);
    assert.deepEqual(saved.disabled, {});
    // 舊詞語沒有國字
    const plain = loadSaved(memoryStorage({ [LEGACY_STORAGE_KEY]: JSON.stringify({ words: 'ㄇㄠ, ㄍㄡˇ', settings: { speed: 'fast' } }) }));
    assert.equal(plain.chars, DEFAULT_CHARS);
    assert.equal(plain.settings.speed, 'fast');
    // 壞掉的舊資料：當成第一次使用
    for (const bad of ['{oops', '7', JSON.stringify({ words: 42, settings: 'x' })]) {
      const s = loadSaved(memoryStorage({ [LEGACY_STORAGE_KEY]: bad }));
      assert.equal(s.chars, DEFAULT_CHARS, bad);
      assert.deepEqual(s.settings, DEFAULT_SETTINGS, bad);
    }
    // 已經有 v2 時不看 v1
    const both = memoryStorage({
      [STORAGE_KEY]: JSON.stringify({ chars: '山', disabled: {}, settings: {} }),
      [LEGACY_STORAGE_KEY]: JSON.stringify({ words: '蘋果=ㄆㄧㄥˊ ㄍㄨㄛˇ', settings: v1Settings }),
    });
    assert.equal(loadSaved(both).chars, '山');
    assert.equal(loadSaved(both).migrated, false);
    assert.equal(migrateLegacyWords(null), null);
    assert.equal(migrateLegacyWords('cat=ㄇㄠ'), null);
  });

  test('從 v1 搬過來：v2 也完全沒問題的「詞=注音」才照搬，其他只留國字（升級後第一次打開不會是紅字）', () => {
    const cases = [
      // 一個字配一個音節、讀音都在注音表上：照搬
      ['銀行=ㄧㄣˊ ㄏㄤˊ', '銀行=ㄧㄣˊ ㄏㄤˊ'],
      // 字數和音節數不一樣（v1 只是提醒）：只留國字
      ['雅=ㄧˇㄚ, ㄇㄠ', '雅'],
      ['小花貓=ㄇㄠ, 狗=ㄍㄡˇ', '小花貓，狗=ㄍㄡˇ'],
      // 標籤裡有空白：v2 會把「汪汪」當成詞，讓 汪 只收 ㄒㄧㄠˇ／ㄍㄡˇ，所以只留國字
      ['小狗 汪汪=ㄒㄧㄠˇ ㄍㄡˇ', '小狗汪'],
      // 讀音不在注音表上（例如變調）：只留國字，用注音表的讀音
      ['一個=ㄧˊ ㄍㄜˋ', '一個'],
      // 看起來怪怪的音節：只留國字
      ['家=ㄐㄚ', '家'],
      // 注音表查不到的字：有合用的指定讀音就照搬，否則略過
      ['\u{2A6A5}=ㄓㄜˊ', '\u{2A6A5}=ㄓㄜˊ'],
      ['\u{2A6A5}貓=ㄇㄠ', '貓'],
      ['A貓=ㄇㄠ', '貓'],
    ];
    for (const [v1, v2] of cases) {
      assert.equal(migrateLegacyWords(v1), v2, v1);
      const r = parseHanziText(v2);
      assert.deepEqual([r.errors, r.warnings], [[], []], v1);
    }
    assert.equal(migrateLegacyWords('\u{2A6A5}=ㄓㄜˊx'), null);
  });
});

describe('網址參數', () => {
  test('沒有參數時是正常模式', () => {
    assert.deepEqual(parseUrlOptions(''), { seed: null, timescale: 1, test: false });
    assert.deepEqual(parseUrlOptions('?foo=1'), { seed: null, timescale: 1, test: false });
  });

  test('seed、timescale、test', () => {
    assert.deepEqual(parseUrlOptions('?seed=42&timescale=5&test=1'), { seed: 42, timescale: 5, test: true });
    assert.equal(parseUrlOptions('?seed=-3').seed, -3);
    assert.equal(parseUrlOptions('?timescale=0.5').timescale, 0.5);
  });

  test('不合法的值忽略', () => {
    assert.deepEqual(parseUrlOptions('?seed=abc&timescale=-2&test=true'), { seed: null, timescale: 1, test: false });
    assert.equal(parseUrlOptions('?timescale=Infinity').timescale, 1);
    assert.equal(parseUrlOptions('?timescale=1e9').timescale, 1000);
    assert.equal(parseUrlOptions('?seed=1.5').seed, null);
  });
});

describe('亂數', () => {
  test('同一個 seed 得到同一串數字，範圍在 [0, 1)', () => {
    const a = mulberry32(7);
    const b = mulberry32(7);
    const xs = Array.from({ length: 1000 }, () => a());
    assert.deepEqual(xs, Array.from({ length: 1000 }, () => b()));
    assert.ok(xs.every((x) => x >= 0 && x < 1));
    assert.notDeepEqual(xs.slice(0, 5), Array.from({ length: 5 }, mulberry32(8)));
  });
});
