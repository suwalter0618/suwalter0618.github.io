import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { rowHeightToFit } from '../src/ui/choices.js';

describe('選擇區每一列的高度（rowHeightToFit）', () => {
  test('差一點放不下時變矮（不低於 44px）；放得下或變矮也放不下時照原本的高度', () => {
    // [選項數, 欄數, 可用高度, 列間距, 原本的高度, 結果]
    const cases = [
      // 預設內容 11 個選項：320x568 直向（3 欄、4 列）、640x360 橫向（2 欄、6 列）
      [11, 3, 234.55, 6, 56, 54],
      [11, 2, 302, 6, 48, 45],
      // 放得下：照原本的高度（剛好放得下、還有空間、只有一列）
      [11, 3, 4 * 56 + 3 * 6, 6, 56, 56],
      [11, 3, 500, 6, 56, 56],
      [3, 3, 60, 6, 56, 56],
      // 剛好 44px 放得下；再少 1px 就放不下，照原本的高度捲動
      [11, 3, 4 * 44 + 3 * 6, 6, 56, 44],
      [11, 3, 4 * 44 + 3 * 6 - 1, 6, 56, 56],
      // 40 個選項：變矮也放不下
      [40, 3, 350, 6, 56, 56],
      [40, 2, 302, 6, 48, 48],
      // 沒有選項、量不到欄數（當成一欄）
      [0, 3, 100, 6, 56, 56],
      [2, 0, 100, 6, 56, 47],
    ];
    for (const [count, cols, availH, gap, full, want] of cases) {
      assert.equal(rowHeightToFit({ count, cols, availH, gap, full }), want, JSON.stringify({ count, cols, availH, gap, full }));
    }
    assert.equal(rowHeightToFit({ count: 11, cols: 3, availH: 4 * 40 + 18, gap: 6, full: 56, min: 40 }), 40);
  });
});
