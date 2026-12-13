import assert from 'node:assert/strict';
import { test } from 'node:test';

import { caretAfter } from '../src/ui/setup.js';

test('caretAfter：欄位換成別的瀏覽器存的內容時，游標跟著原本旁邊的字', () => {
  const cases = [
    // [換之前, 換之後, 游標, 換了以後的游標, 說明]
    ['ㄇㄠ，ㄍㄡˇ', 'ㄇㄠ，ㄍㄡˇ，ㄩˊ', 6, 9, '在最後面：接著打的字加在新內容的後面'],
    ['ㄇㄠ，ㄍㄡˇ', 'ㄩˊ，ㄇㄠ，ㄍㄡˇ', 6, 9, '在最後面，別的瀏覽器加在前面'],
    ['ㄇㄠ，ㄍㄡˇ', 'ㄇㄠ，ㄍㄡˇ，ㄩˊ', 2, 2, '在前面沒變的部分裡：照原樣'],
    ['ㄇㄠ，ㄍㄡˇ', 'ㄩˊ，ㄇㄠ，ㄍㄡˇ', 2, 5, '在後面沒變的部分裡：照離結尾的距離'],
    ['貓，狗，魚', '貓，鳥，魚', 3, 3, '換掉的字前面'],
    ['貓，狗，魚', '貓，小鳥，魚', 2, 2, '換掉的字前面（剛好在分界上）'],
    ['貓，狗，魚', '貓，鳥', 3, 3, '換掉的地方：放在換上的內容後面'],
    ['abcd', 'abXcd', 3, 4, '後面沒變的部分'],
    ['abcd', '', 2, 0, '清空'],
    ['', '貓', 0, 1, '本來是空的'],
    ['貓', '貓', 1, 1, '一樣'],
  ];
  for (const [before, after, pos, want, why] of cases) {
    assert.equal(caretAfter(before, after, pos), want, `${why}: ${before} → ${after} @${pos}`);
  }
});
