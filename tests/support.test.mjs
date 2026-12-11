import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parseUrlOptions } from '../src/options.js';
import { mulberry32 } from '../src/rng.js';
import { DEFAULT_SETTINGS, DEFAULT_WORDS, STORAGE_KEY, clampTotal, loadSaved, sanitizeSettings, saveState } from '../src/storage.js';

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    data,
  };
}

describe('localStorage', () => {
  test('key 是 zhuyinDrop.v1', () => {
    assert.equal(STORAGE_KEY, 'zhuyinDrop.v1');
  });

  test('第一次使用：預設詞語與預設設定', () => {
    const saved = loadSaved(memoryStorage());
    assert.equal(saved.firstVisit, true);
    assert.equal(saved.words, 'ㄋㄧˇ ㄏㄠˇ, ㄏㄨㄛˇ ㄔㄜ, 蘋果=ㄆㄧㄥˊ ㄍㄨㄛˇ, ㄒㄧㄠˇ ㄇㄠ');
    assert.equal(DEFAULT_WORDS, saved.words);
    assert.deepEqual(saved.settings, { speed: 'slow', totalBlocks: null, requireTones: true, showHint: false, sound: true });
    assert.deepEqual(loadSaved(null).settings, DEFAULT_SETTINGS);
  });

  test('存了再讀回來一樣（清空的詞語也保留）', () => {
    const storage = memoryStorage();
    const settings = { speed: 'fast', totalBlocks: 7, requireTones: false, showHint: true, sound: false };
    assert.equal(saveState(storage, { words: '', settings }), true);
    const saved = loadSaved(storage);
    assert.equal(saved.firstVisit, false);
    assert.equal(saved.words, '');
    assert.deepEqual(saved.settings, settings);
    assert.deepEqual(JSON.parse(storage.data.get(STORAGE_KEY)), { words: '', settings });
  });

  test('壞掉的資料、存取錯誤時用預設值', () => {
    assert.equal(loadSaved(memoryStorage({ [STORAGE_KEY]: '{not json' })).words, DEFAULT_WORDS);
    assert.equal(loadSaved(memoryStorage({ [STORAGE_KEY]: '42' })).words, DEFAULT_WORDS);
    const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
    assert.equal(loadSaved(throwing).words, DEFAULT_WORDS);
    assert.equal(saveState(throwing, { words: 'x', settings: {} }), false);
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
