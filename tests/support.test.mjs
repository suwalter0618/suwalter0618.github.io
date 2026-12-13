import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { analyzeSetup } from '../src/matching.js';
import { parseUrlOptions } from '../src/options.js';
import { mulberry32 } from '../src/rng.js';
import {
  DEFAULT_OPTIONS,
  DEFAULT_SETTINGS,
  DEFAULT_ZHUYIN,
  LEGACY_SPEED_SECONDS,
  LEGACY_STORAGE_KEYS,
  PREVIOUS_DEFAULTS,
  STORAGE_KEY,
  clampTotal,
  loadSaved,
  migrateLegacySettings,
  replaceOldDefaults,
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

const DEFAULTS = { zhuyin: DEFAULT_ZHUYIN, options: DEFAULT_OPTIONS, settings: { ...DEFAULT_SETTINGS } };
const content = (saved) => ({ zhuyin: saved.zhuyin, options: saved.options, settings: saved.settings });

describe('localStorage', () => {
  test('key 是 zhuyinDrop.v3（舊版是 zhuyinDrop.v2、zhuyinDrop.v1）', () => {
    assert.equal(STORAGE_KEY, 'zhuyinDrop.v3');
    assert.deepEqual(LEGACY_STORAGE_KEYS, ['zhuyinDrop.v2', 'zhuyinDrop.v1']);
  });

  test('第一次使用：預設內容與預設設定；預設內容可以直接開始（沒有紅字也沒有黃字）', () => {
    const saved = loadSaved(memoryStorage());
    assert.equal(saved.firstVisit, true);
    assert.equal(saved.migrated, false);
    assert.equal(saved.defaultsUpdated, false);
    assert.equal(saved.zhuyin, 'ㄋㄧˇ，ㄏㄠˇ，ㄏㄨㄛˇ，ㄔㄜ，ㄆㄧㄥˊ，ㄍㄨㄛˇ，ㄒㄧㄠˇ，ㄇㄠ');
    assert.equal(saved.options, '你，好，火，車，蘋，果，小，貓，大，象，汽');
    assert.deepEqual(saved.settings, { fallSeconds: 12, totalBlocks: null, sound: true, optionOrder: 'shuffle' });
    assert.deepEqual(content(loadSaved(null)), DEFAULTS);
    const a = analyzeSetup(DEFAULT_ZHUYIN, DEFAULT_OPTIONS);
    assert.deepEqual([a.errors, a.warnings, a.canStart], [[], [], true]);
  });

  test('存了再讀回來一樣（清空的區也保留）', () => {
    const storage = memoryStorage();
    const settings = { fallSeconds: 7.5, totalBlocks: 7, sound: false, optionOrder: 'fixed' };
    assert.equal(saveState(storage, { zhuyin: '', options: '貓', settings }), true);
    const saved = loadSaved(storage);
    assert.equal(saved.firstVisit, false);
    assert.deepEqual(content(saved), { zhuyin: '', options: '貓', settings });
    assert.deepEqual(JSON.parse(storage.data.get(STORAGE_KEY)), { zhuyin: '', options: '貓', settings });
  });

  test('v3 存的兩個區都和以前的預設內容一字不差：兩區一起換成現在的預設內容；只要有一區改過，兩區都照原樣', () => {
    const OLD_ZHUYIN = 'ㄋㄧˇ ㄏㄠˇ，ㄏㄨㄛˇ ㄔㄜ，ㄆㄧㄥˊ ㄍㄨㄛˇ，ㄒㄧㄠˇ ㄇㄠ';
    const OLD_OPTIONS = '你好，火車，蘋果，小貓，大象，汽車';
    assert.deepEqual(PREVIOUS_DEFAULTS, [{ zhuyin: OLD_ZHUYIN, options: OLD_OPTIONS }]);
    const settings = { fallSeconds: 7.5, totalBlocks: 7, sound: false, optionOrder: 'fixed' };
    // [存的注音, 存的選項, 讀到的注音, 讀到的選項]
    const cases = [
      [OLD_ZHUYIN, OLD_OPTIONS, DEFAULT_ZHUYIN, DEFAULT_OPTIONS],
      // 只有一區是以前的預設內容：另一區改過，兩區都照原樣
      [OLD_ZHUYIN, '貓，狗'],
      ['ㄇㄠ', OLD_OPTIONS],
      [OLD_ZHUYIN, ''],
      ['', OLD_OPTIONS],
      [OLD_ZHUYIN, DEFAULT_OPTIONS],
      [DEFAULT_ZHUYIN, OLD_OPTIONS],
      // 改過一點點都照原樣
      [`${OLD_ZHUYIN}，ㄇㄠ`, `${OLD_OPTIONS}，貓`],
      [` ${OLD_ZHUYIN}`, `${OLD_OPTIONS}\n`],
      [OLD_ZHUYIN.replaceAll('，', ','), OLD_OPTIONS.replaceAll('，', '、')],
      [OLD_ZHUYIN.replace('ㄏㄨㄛˇ ㄔㄜ', 'ㄏㄨㄛˇㄔㄜ'), '你好，火車，蘋果，小貓，大象'],
      // 放錯區的以前的預設內容、現在的預設內容、空的
      [OLD_OPTIONS, OLD_ZHUYIN],
      [DEFAULT_ZHUYIN, DEFAULT_OPTIONS],
      ['', ''],
    ];
    for (const [zhuyin, options, wantZhuyin = zhuyin, wantOptions = options] of cases) {
      const label = JSON.stringify([zhuyin, options]);
      const stored = JSON.stringify({ zhuyin, options, settings });
      const storage = memoryStorage({ [STORAGE_KEY]: stored });
      const saved = loadSaved(storage);
      assert.deepEqual(content(saved), { zhuyin: wantZhuyin, options: wantOptions, settings }, label);
      assert.deepEqual([saved.firstVisit, saved.migrated, saved.defaultsUpdated], [false, false, zhuyin !== wantZhuyin || options !== wantOptions], label);
      assert.equal(storage.data.get(STORAGE_KEY), stored, `${label}: loadSaved does not write`);
    }
    // 換過的存起來以後就是現在的預設內容，不會再換
    const storage = memoryStorage({ [STORAGE_KEY]: JSON.stringify({ zhuyin: OLD_ZHUYIN, options: OLD_OPTIONS, settings }) });
    assert.equal(saveState(storage, loadSaved(storage)), true);
    const again = loadSaved(storage);
    assert.deepEqual(content(again), { zhuyin: DEFAULT_ZHUYIN, options: DEFAULT_OPTIONS, settings });
    assert.equal(again.defaultsUpdated, false);
  });

  test('replaceOldDefaults：兩區都是以前的預設內容才換（兩區一起換），其他照原樣', () => {
    const [old] = PREVIOUS_DEFAULTS;
    assert.deepEqual(replaceOldDefaults(old.zhuyin, old.options), { zhuyin: DEFAULT_ZHUYIN, options: DEFAULT_OPTIONS, replaced: true });
    for (const [zhuyin, options] of [[old.zhuyin, 'ㄇㄠ'], ['貓', old.options], [old.options, old.zhuyin], [DEFAULT_ZHUYIN, DEFAULT_OPTIONS], ['', '']]) {
      assert.deepEqual(replaceOldDefaults(zhuyin, options), { zhuyin, options, replaced: false }, JSON.stringify([zhuyin, options]));
    }
  });

  test('壞掉的資料、存取錯誤時用預設值，不會丟出錯誤', () => {
    for (const bad of ['{not json', '42', '[]', 'null', '"x"', '{"zhuyin":']) {
      const saved = loadSaved(memoryStorage({ [STORAGE_KEY]: bad }));
      assert.deepEqual(content(saved), DEFAULTS, bad);
    }
    const odd = loadSaved(memoryStorage({ [STORAGE_KEY]: JSON.stringify({ zhuyin: 5, options: ['x'], settings: [] }) }));
    assert.deepEqual(content(odd), DEFAULTS);
    const junk = loadSaved(memoryStorage({ [STORAGE_KEY]: JSON.stringify({ settings: { fallSeconds: 'fast', totalBlocks: 'x', sound: 'yes', optionOrder: 3 } }) }));
    assert.deepEqual(junk.settings, DEFAULT_SETTINGS);
    const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
    assert.deepEqual(content(loadSaved(throwing)), DEFAULTS);
    assert.equal(saveState(throwing, DEFAULTS), false);
    assert.equal(saveState(null, DEFAULTS), true);
  });

  test('設定值檢查：落下時間 3–30 秒（取到 0.5 秒）、方塊總數 1–99、選項順序只有 固定／每局打亂', () => {
    const cases = [
      [{ fallSeconds: 2 }, { fallSeconds: 3 }],
      [{ fallSeconds: 99 }, { fallSeconds: 30 }],
      [{ fallSeconds: 8.2 }, { fallSeconds: 8 }],
      [{ fallSeconds: '8' }, { fallSeconds: 12 }],
      [{ fallSeconds: NaN }, { fallSeconds: 12 }],
      [{ totalBlocks: 500 }, { totalBlocks: 99 }],
      [{ totalBlocks: 0 }, { totalBlocks: 1 }],
      [{ totalBlocks: null }, { totalBlocks: null }],
      [{ totalBlocks: true }, { totalBlocks: null }],
      [{ sound: 0 }, { sound: true }],
      [{ optionOrder: 'random' }, { optionOrder: 'shuffle' }],
      [{ optionOrder: 'fixed' }, { optionOrder: 'fixed' }],
    ];
    for (const [input, expected] of cases) assert.deepEqual(sanitizeSettings(input), { ...DEFAULT_SETTINGS, ...expected }, JSON.stringify(input));
    for (const bad of [null, 'x', [], 3]) assert.deepEqual(sanitizeSettings(bad), DEFAULT_SETTINGS, String(bad));
    assert.equal(clampTotal(''), null);
    assert.equal(clampTotal('abc'), null);
    assert.equal(clampTotal('12'), 12);
    assert.equal(clampTotal(7.6), 8);
  });

  test('從舊版搬設定：慢／中／快 → 12／8／5 秒，方塊總數、音效照搬，聲調和注音提示不要了', () => {
    assert.deepEqual(LEGACY_SPEED_SECONDS, { slow: 12, medium: 8, fast: 5 });
    for (const [speed, seconds] of [['slow', 12], ['medium', 8], ['fast', 5], ['warp', 12], [undefined, 12]]) {
      assert.equal(migrateLegacySettings({ speed }).fallSeconds, seconds, String(speed));
    }
    assert.deepEqual(
      migrateLegacySettings({ speed: 'fast', totalBlocks: 7, requireTones: false, showHint: true, sound: false }),
      { fallSeconds: 5, totalBlocks: 7, sound: false, optionOrder: 'shuffle' },
    );
    for (const bad of [null, 'x', [], { speed: 3, totalBlocks: 'many', sound: 'no' }]) {
      assert.deepEqual(migrateLegacySettings(bad), DEFAULT_SETTINGS, JSON.stringify(bad));
    }
  });

  for (const legacyKey of ['zhuyinDrop.v2', 'zhuyinDrop.v1']) {
    test(`第一次用 v3：從 ${legacyKey} 搬設定，兩個區用預設內容`, () => {
      const old = legacyKey === 'zhuyinDrop.v2'
        ? { chars: '大山', disabled: { 大: ['ㄉㄚˋ'] }, settings: { speed: 'medium', totalBlocks: 9, requireTones: false, showHint: true, sound: false } }
        : { words: 'ㄋㄧˇ ㄏㄠˇ, 蘋果=ㄆㄧㄥˊ ㄍㄨㄛˇ', settings: { speed: 'medium', totalBlocks: 9, requireTones: false, showHint: true, sound: false } };
      const saved = loadSaved(memoryStorage({ [legacyKey]: JSON.stringify(old) }));
      assert.equal(saved.migrated, true);
      assert.equal(saved.firstVisit, false);
      assert.deepEqual(content(saved), { zhuyin: DEFAULT_ZHUYIN, options: DEFAULT_OPTIONS, settings: { fallSeconds: 8, totalBlocks: 9, sound: false, optionOrder: 'shuffle' } });
    });
  }

  test('搬資料的優先順序：有 v3 就不看舊版；v3 壞掉時才看 v2，再看 v1；壞掉的舊資料略過', () => {
    const v2 = JSON.stringify({ settings: { speed: 'fast' } });
    const v1 = JSON.stringify({ settings: { speed: 'medium' } });
    let s = loadSaved(memoryStorage({ [STORAGE_KEY]: JSON.stringify({ zhuyin: 'ㄇㄠ', options: '貓', settings: {} }), 'zhuyinDrop.v2': v2 }));
    assert.deepEqual([s.zhuyin, s.migrated, s.settings.fallSeconds], ['ㄇㄠ', false, 12]);
    s = loadSaved(memoryStorage({ [STORAGE_KEY]: '{oops', 'zhuyinDrop.v2': v2, 'zhuyinDrop.v1': v1 }));
    assert.deepEqual([s.migrated, s.settings.fallSeconds], [true, 5]);
    s = loadSaved(memoryStorage({ 'zhuyinDrop.v2': '{oops', 'zhuyinDrop.v1': v1 }));
    assert.deepEqual([s.migrated, s.settings.fallSeconds], [true, 8]);
    for (const bad of ['{oops', '7', '[]', JSON.stringify({ words: 42, settings: 'x' })]) {
      s = loadSaved(memoryStorage({ 'zhuyinDrop.v1': bad }));
      assert.deepEqual(content(s), DEFAULTS, bad);
    }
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
