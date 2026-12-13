// 遊戲畫面的實體鍵盤快捷鍵（src/keys.js）。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { SHORTCUT_COUNT, gameKeyAction, shortcutLabel } from '../src/keys.js';

const choose = (index, code, repeat = false) => ({ type: 'choose', index, code, repeat });

describe('數字鍵選選項', () => {
  test('1–9 是第 1–9 個選項，0 是第 10 個（用 event.code，鍵盤配置或輸入法改變 event.key 也一樣）', () => {
    for (let d = 1; d <= 9; d += 1) assert.deepEqual(gameKeyAction({ code: `Digit${d}`, key: String(d) }), choose(d - 1, `Digit${d}`));
    assert.deepEqual(gameKeyAction({ code: 'Digit0', key: '0' }), choose(9, 'Digit0'));
    assert.deepEqual(gameKeyAction({ code: 'Digit1', key: 'ㄅ' }), choose(0, 'Digit1')); // 注音輸入法
    assert.deepEqual(gameKeyAction({ code: 'Digit1', key: '&' }), choose(0, 'Digit1')); // 法文鍵盤
    assert.deepEqual(gameKeyAction({ code: 'Digit2', key: '@', shiftKey: true }), choose(1, 'Digit2'));
    assert.deepEqual(gameKeyAction({ code: 'Digit3', key: '3', repeat: true }), choose(2, 'Digit3', true));
  });

  test('九宮格只在 NumLock 開著時算；拿不到 code 時用 event.key', () => {
    assert.deepEqual(gameKeyAction({ code: 'Numpad1', key: '1' }), choose(0, 'Numpad1'));
    assert.deepEqual(gameKeyAction({ code: 'Numpad0', key: '0' }), choose(9, 'Numpad0'));
    assert.equal(gameKeyAction({ code: 'Numpad1', key: 'End' }), null);
    assert.deepEqual(gameKeyAction({ code: '', key: '3' }), choose(2, ''));
    assert.deepEqual(gameKeyAction({ code: 'Unidentified', key: '0' }), choose(9, 'Unidentified'));
    assert.deepEqual(gameKeyAction({ key: '5' }), choose(4, ''));
  });

  test('數字鍵的標示：前 10 個選項是 1…9、0，其他沒有', () => {
    assert.equal(SHORTCUT_COUNT, 10);
    assert.deepEqual(Array.from({ length: 12 }, (_, i) => shortcutLabel(i)), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', null, null]);
    for (const bad of [-1, 1.5, '1', null]) assert.equal(shortcutLabel(bad), null, String(bad));
  });
});

describe('暫停與其他鍵', () => {
  test('Esc、Shift+P 暫停；單獨的 P 不是', () => {
    assert.equal(gameKeyAction({ code: 'Escape', key: 'Escape' }).type, 'pause');
    assert.equal(gameKeyAction({ key: 'Esc' }).type, 'pause');
    assert.equal(gameKeyAction({ code: 'KeyP', key: 'P', shiftKey: true }).type, 'pause');
    assert.equal(gameKeyAction({ code: 'KeyP', key: 'ㄣ', shiftKey: true }).type, 'pause'); // 輸入法改變 key
    assert.equal(gameKeyAction({ key: 'P', shiftKey: true }).type, 'pause');
    assert.equal(gameKeyAction({ code: 'KeyP', key: 'p' }), null);
  });

  test('組字中、keyCode 229、Ctrl/Meta/Alt 組合鍵、其他鍵一律忽略', () => {
    assert.equal(gameKeyAction({ code: 'Digit1', key: '1', isComposing: true }), null);
    assert.equal(gameKeyAction({ code: 'Digit1', key: 'Process', keyCode: 229 }), null);
    assert.equal(gameKeyAction({ code: 'Digit1', key: '1', ctrlKey: true }), null);
    assert.equal(gameKeyAction({ code: 'Digit1', key: '1', metaKey: true }), null);
    assert.equal(gameKeyAction({ code: 'Digit1', key: '1', altKey: true }), null);
    for (const [code, key] of [['KeyA', 'a'], ['Space', ' '], ['Enter', 'Enter'], ['Backspace', 'Backspace'], ['Tab', 'Tab'], ['F5', 'F5'], ['Minus', '-']]) {
      assert.equal(gameKeyAction({ code, key }), null, code);
    }
    assert.equal(gameKeyAction(null), null);
  });
});
