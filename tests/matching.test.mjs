// 設定畫面兩個區的解析與配對規則（src/matching.js）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import { charsForSyllable, lookupReadings } from '../src/hanzi.js';
import {
  MAX_OPTIONS,
  MAX_SUGGESTIONS,
  analyzeSetup,
  isWordNeutral,
  matchesOption,
  parseOptions,
  parseZhuyinGroups,
  roundConfig,
  splitGroups,
} from '../src/matching.js';
import { DEFAULT_OPTIONS, DEFAULT_ZHUYIN } from '../src/storage.js';
import { moeStyle, normalize, splitSyllables } from '../src/zhuyin.js';

// 用跳脫字元寫聲調，避免測試本身用到長得像的字。
const T2 = 'ˊ'; // ˊ
const T3 = 'ˇ'; // ˇ
const T4 = 'ˋ'; // ˋ
const T0 = '˙'; // ˙
const T1 = 'ˉ'; // ˉ

/** 不在注音表裡的字（U+2A6A5）。 */
const RARE = '\u{2A6A5}';
/** 好幾個音節的詞、好幾個字的選項。 */
const WORDS_ZHUYIN = `ㄋㄧ${T3} ㄏㄠ${T3}，ㄏㄨㄛ${T3} ㄔㄜ，ㄆㄧㄥ${T2} ㄍㄨㄛ${T3}，ㄒㄧㄠ${T3} ㄇㄠ`;
const WORDS_OPTIONS = '你好，火車，蘋果，小貓，大象，汽車';
const COMMON = Array.from(readFileSync(new URL('./fixtures/moe4808.txt', import.meta.url), 'utf8').trim());

const messages = (list, area) => list.filter((m) => !area || m.area === area).map((m) => m.message);
const matchesOf = (a) => Object.fromEntries(a.groups.map((g) => [g.zhuyin, g.matches]));

describe('配對規則 matchesOption', () => {
  // [注音, 國字, 對不對, 說明]
  const cases = [
    [`ㄋㄧ${T3} ㄏㄠ${T3}`, '你好', true, '每個音節都是那個字的讀音'],
    [`ㄋㄧ${T3}ㄏㄠ${T3}`, '你好', true, '音節之間的空格可以省略'],
    [`ㄏㄠ${T4}`, '好', true, '多音字的任何一個讀音都算'],
    [`ㄒㄧㄥ${T2}`, '行', true, '多音字：行 ㄒㄧㄥˊ'],
    [`ㄏㄤ${T2}`, '行', true, '多音字：行 ㄏㄤˊ'],
    [`ㄏㄤ${T2} ㄏㄤ${T2}`, '行', false, '音節數和字數不一樣'],
    [`ㄋㄧ${T3}`, '你好', false, '音節比字少'],
    [`ㄋㄧ ㄏㄠ${T3}`, '你好', false, '聲調不一樣就不算'],
    [`ㄏㄠ${T3} ㄋㄧ${T3}`, '你好', false, '順序要一樣'],
    [`${T0}ㄉㄜ`, '的', true, '輕聲寫在前面（教育部寫法）'],
    [`ㄉㄜ${T0}`, '的', true, '輕聲寫在後面'],
    [`ㄇㄠ${T1}`, '貓', true, '一聲符號 ˉ 不標'],
    [`ㄇㄚ${T1}${T0}ㄇㄚ`, '媽嗎', true, 'ˉ 是音節分界，後面的 ˙ 屬於下一個音節'],
    [`ㄇㄚ ${T0}ㄇㄚ`, '媽媽', true, '詞裡的輕聲（教育部寫法）：注音字母一樣就算，聲調不管'],
    [`ㄇㄚ ㄇㄚ${T0}`, '媽媽', true, '詞裡的輕聲寫在後面'],
    [`ㄇㄚ${T0}ㄇㄚ`, '媽媽', true, '˙ 夾在中間：算後面那個音節的輕聲'],
    [`ㄅㄚ${T4} ${T0}ㄅㄚ`, '爸爸', true, '詞裡的輕聲：爸 只有 ㄅㄚˋ'],
    [`ㄉㄨㄥ ${T0}ㄒㄧ`, '東西', true, '詞裡的輕聲：西 ㄒㄧ'],
    [`ㄇㄚ ${T0}ㄇㄚ`, '媽嗎', true, '本來就讀輕聲的字照樣算（嗎 ˙ㄇㄚ）'],
    [`${T0}ㄇㄚ`, '媽', false, '只有一個音節的輕聲不是詞裡的輕聲：媽 不讀 ˙ㄇㄚ'],
    [`${T0}ㄇㄚ ㄇㄚ`, '媽媽', false, '第一個音節的輕聲不放寬'],
    [`ㄇㄚ ${T0}ㄅㄚ`, '媽媽', false, '詞裡的輕聲：注音字母還是要一樣'],
    [`ㄇㄚ ㄇㄚ${T2}`, '媽媽', false, '只有輕聲放寬，其他聲調還是要一樣'],
    ['ㄧ', '一', true, '一 的本調'],
    [`ㄧ${T2}`, '一', false, '變調不在注音表上（要用「注音=國字」指定）'],
    ['ㄛ', '噢', false, '注音表上 噢 只有 ㄩˇ'],
    [`ㄓㄜ${T2}`, RARE, false, '注音表查不到的字只能用指定的配對'],
    ['', '', false, '空的不算'],
  ];
  for (const [zhuyin, chars, expected, why] of cases) {
    test(`${zhuyin || '（空）'} ↔ ${chars || '（空）'}：${expected ? '對' : '不對'}（${why}）`, () => {
      assert.equal(matchesOption(zhuyin, chars), expected);
    });
  }

  test('課本寫法（詞裡的輕聲）的常見詞都對得上', () => {
    const words = [
      ['爸爸', `ㄅㄚ${T4} ${T0}ㄅㄚ`], ['媽媽', `ㄇㄚ ${T0}ㄇㄚ`], ['哥哥', `ㄍㄜ ${T0}ㄍㄜ`], ['姐姐', `ㄐㄧㄝ${T3} ${T0}ㄐㄧㄝ`],
      ['弟弟', `ㄉㄧ${T4} ${T0}ㄉㄧ`], ['妹妹', `ㄇㄟ${T4} ${T0}ㄇㄟ`], ['爺爺', `ㄧㄝ${T2} ${T0}ㄧㄝ`], ['奶奶', `ㄋㄞ${T3} ${T0}ㄋㄞ`],
      ['謝謝', `ㄒㄧㄝ${T4} ${T0}ㄒㄧㄝ`], ['東西', `ㄉㄨㄥ ${T0}ㄒㄧ`], ['朋友', `ㄆㄥ${T2} ${T0}ㄧㄡ`], ['喜歡', `ㄒㄧ${T3} ${T0}ㄏㄨㄢ`],
      ['衣服', `ㄧ ${T0}ㄈㄨ`], ['漂亮', `ㄆㄧㄠ${T4} ${T0}ㄌㄧㄤ`], ['豆腐', `ㄉㄡ${T4} ${T0}ㄈㄨ`], ['明白', `ㄇㄧㄥ${T2} ${T0}ㄅㄞ`],
      ['笑話', `ㄒㄧㄠ${T4} ${T0}ㄏㄨㄚ`], ['太陽', `ㄊㄞ${T4} ${T0}ㄧㄤ`], ['舒服', `ㄕㄨ ${T0}ㄈㄨ`], ['聰明', `ㄘㄨㄥ ${T0}ㄇㄧㄥ`],
      ['傢伙', `ㄐㄧㄚ ${T0}ㄏㄨㄛ`], ['桌子', `ㄓㄨㄛ ${T0}ㄗ`], ['什麼', `ㄕㄣ${T2} ${T0}ㄇㄜ`],
    ];
    for (const [word, zhuyin] of words) assert.equal(matchesOption(zhuyin, word), true, `${zhuyin} ↔ ${word}`);
    const a = analyzeSetup(words.map((w) => w[1]).join('，'), words.map((w) => w[0]).join('，'));
    assert.deepEqual([a.errors, a.warnings, a.canStart], [[], [], true]);
    assert.deepEqual(matchesOf(a)[`ㄇㄚ ${T0}ㄇㄚ`], ['媽媽']);
  });

  test('isWordNeutral：第 2 個以後的輕聲音節', () => {
    const syls = ['ㄇㄚ', `ㄇㄚ${T0}`, `ㄉㄜ${T0}`];
    assert.deepEqual(syls.map((_, i) => isWordNeutral(syls, i)), [false, true, true]);
    assert.equal(isWordNeutral([`ㄇㄚ${T0}`], 0), false);
  });

  test('兩邊都先整理成標準寫法：注音表的讀音也照樣整理（輕聲位置、ˉ）', () => {
    const lookup = (ch) => ({ 甲: [`${T0}ㄅㄚ`], 乙: [`ㄅㄚ${T1}`] })[ch] ?? null;
    assert.equal(matchesOption([`ㄅㄚ${T0}`], ['甲'], { lookup }), true);
    assert.equal(matchesOption(['ㄅㄚ'], ['乙'], { lookup }), true);
    assert.equal(matchesOption(['ㄅㄚ'], ['甲'], { lookup }), false);
    assert.equal(matchesOption(['ㄅㄚ'], ['丙'], { lookup }), false);
  });
});

describe('分組', () => {
  test('用 , ， 、 ; ； 換行分開（也收長得像的 \uFE50 \uFE51 \uFE54 \uFF64）；去掉頭尾空白，略過空的組', () => {
    assert.deepEqual(splitGroups('a, b，c、d;e；f\ng\r\nh\uFE50i\uFE51j\uFE54k\uFF64l'), Array.from('abcdefghijkl'));
    assert.deepEqual(splitGroups('  ㄋㄧˇ ㄏㄠˇ ,,， \n\n ㄇㄠ  '), [`ㄋㄧ${T3} ㄏㄠ${T3}`, 'ㄇㄠ']);
    assert.deepEqual(splitGroups(''), []);
    assert.deepEqual(splitGroups('ㄇㄠ，\u200B，\u2060 \u200D\n'), ['ㄇㄠ'], '只有看不見的字元的組也略過');
    assert.deepEqual(splitGroups(null), []);
  });
});

describe('玩家選擇區', () => {
  test('每一組國字是一個選項，照順序；一樣的只算一個', () => {
    assert.deepEqual(parseOptions(WORDS_OPTIONS).options.map((o) => o.text), ['你好', '火車', '蘋果', '小貓', '大象', '汽車']);
    const r = parseOptions('你好，火車，你好\n火車、蘋果');
    assert.deepEqual(r.options.map((o) => o.text), ['你好', '火車', '蘋果']);
    assert.deepEqual(r.options[0].chars, ['你', '好']);
    assert.deepEqual(r.errors, []);
  });

  test('相容區的字、從 PDF 複製的康熙部首換成一般的國字（換完一樣的也只算一個）', () => {
    const r = parseOptions('\u2F08\u2F1D，人口，\uF900');
    assert.deepEqual(r.options.map((o) => o.text), ['人口', '豈']);
    assert.deepEqual(r.errors, []);
  });

  test('看不見的字元（零寬空格、零寬連接符、BOM）略過，和掉方塊區一樣', () => {
    for (const z of ['\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF']) {
      const r = parseOptions(`火車，你${z}好，${z}`);
      assert.deepEqual(r.options.map((o) => o.text), ['火車', '你好'], z);
      assert.deepEqual(r.errors, [], z);
      assert.equal(analyzeSetup(`ㄒㄧㄠ${T3} ㄇㄠ`, `小${z}貓`).canStart, true, z);
      assert.deepEqual(parseZhuyinGroups(`ㄏㄨㄛ${T3} ㄔㄜ=火${z}車`).groups[0].pairs, ['火車'], z);
    }
  });

  test('紅字：有不是國字的字元、中間有空格、部首符號；那一組不會變成選項', () => {
    const cases = [
      ['abc', /^「abc」：有不是國字的字元：「a」「b」「c」；選項只能寫國字$/],
      ['蘋果。', /「蘋果。」：有不是國字的字元：「。」/],
      [`ㄋㄧ${T3}`, /「ㄋㄧˇ」：有不是國字的字元：「ㄋ」「ㄧ」「ˇ」（注音請寫在「掉方塊區」）/],
      ['你 好', /^「你 好」：中間有空格；一組只能寫國字，要分成好幾組請用逗號（，）分開$/],
      ['\u2EA0', /是部首符號，不是一般的國字，請改打一般的國字/],
      ['火1車', /「1」/],
    ];
    for (const [text, re] of cases) {
      const r = parseOptions(`大象，${text}`);
      assert.deepEqual(r.options.map((o) => o.text), ['大象'], text);
      assert.equal(r.errors.length, 1, text);
      assert.equal(r.errors[0].area, 'options');
      assert.match(r.errors[0].message, re, text);
    }
  });
});

describe('掉方塊區', () => {
  test('每一組注音是一種方塊；顯示成教育部寫法（輕聲在前、音節之間空格）', () => {
    const r = parseZhuyinGroups(WORDS_ZHUYIN);
    assert.deepEqual(r.groups.map((g) => g.zhuyin), [`ㄋㄧ${T3} ㄏㄠ${T3}`, `ㄏㄨㄛ${T3} ㄔㄜ`, `ㄆㄧㄥ${T2} ㄍㄨㄛ${T3}`, `ㄒㄧㄠ${T3} ㄇㄠ`]);
    assert.deepEqual(r.groups[1].syllables, [`ㄏㄨㄛ${T3}`, 'ㄔㄜ']);
    assert.deepEqual([r.errors, r.warnings], [[], []]);
  });

  test('沿用注音的整理：一→ㄧ、聲調替代符號、ˉ 拿掉、˙ 寫前寫後都可以；整理後一樣的只算一組', () => {
    const r = parseZhuyinGroups(`ㄒ一ㄠ${T3}，ㄏㄠ\u00B4，ㄇㄠ${T1}，${T0}ㄉㄜ，ㄉㄜ${T0}，ㄏㄨㄛ${T3}ㄔㄜ，ㄏㄨㄛ${T3} ㄔㄜ，ㄉㄜ\u00B7`);
    assert.deepEqual(r.groups.map((g) => g.zhuyin), [`ㄒㄧㄠ${T3}`, `ㄏㄠ${T2}`, 'ㄇㄠ', `${T0}ㄉㄜ`, `ㄏㄨㄛ${T3} ㄔㄜ`]);
    assert.deepEqual([r.errors, r.warnings], [[], []]);
  });

  test('紅字：一個音節兩個聲調、不是注音的字元、只有聲調、寫成國字、注音和國字寫反、「=」前後是空的', () => {
    const cases = [
      [`ㄏㄤ${T2}${T4}`, /^「ㄏㄤˊˋ」：「ㄏㄤˊˋ」有兩個聲調，一個音節只能有一個聲調$/],
      [`${T0}ㄉㄜ${T2}`, /有兩個聲調/],
      [`ㄍㄡ${T3}x`, /不是注音的字元：「x」/],
      [T3, /只有聲調符號/],
      ['你好', /^「你好」：掉方塊區只能寫注音；國字請寫在「玩家選擇區」，要指定答案請寫成「注音=國字」$/],
      ['一個', /掉方塊區只能寫注音/],
      [`火車=ㄏㄨㄛ${T3} ㄔㄜ`, /^「火車=ㄏㄨㄛˇ ㄔㄜ」：注音要寫在「=」前面、國字寫在後面（ㄏㄨㄛˇ ㄔㄜ=火車）$/],
      ['=噢', /「=噢」：「=」前面沒有注音/],
      ['ㄛ=', /「ㄛ=」：「=」後面沒有國字/],
      ['ㄛ=abc', /「ㄛ=abc」：「=」後面只能寫國字：有不是國字的字元：「a」「b」「c」/],
      ['ㄛ=噢=喔', /「=」後面只能寫國字：有不是國字的字元：「=」/],
    ];
    for (const [text, re] of cases) {
      const r = parseZhuyinGroups(`ㄇㄠ，${text}`);
      assert.deepEqual(r.groups.map((g) => g.zhuyin), ['ㄇㄠ'], text);
      assert.equal(r.errors.length, 1, `${text}: ${messages(r.errors)}`);
      assert.equal(r.errors[0].area, 'zhuyin');
      assert.match(r.errors[0].message, re, text);
    }
  });

  test('黃字：看起來不像正確音節的寫法、˙ 位置不明確（仍然可以用）；整組只有那一段時不重複寫兩次', () => {
    const r = parseZhuyinGroups(`ㄐㄚ，ㄇㄚ${T0}ㄇㄚ，ㄐㄚ ㄏㄠ${T3}，ㄍㄚㄨ`);
    assert.equal(r.groups.length, 4);
    assert.deepEqual(r.errors, []);
    const list = messages(r.warnings);
    assert.equal(list.length, 4, list.join('\n'));
    assert.match(list[0], /^「ㄐㄚ」：「ㄐ」後面通常要接「ㄧ」或「ㄩ」$/);
    assert.match(list[1], /^「ㄇㄚ˙ㄇㄚ」的「˙」可能屬於前面或後面的音節，現在當成「ㄇㄚ ㄇㄚ˙」/);
    // 好幾個音節的組：前面標出是哪一組
    assert.match(list[2], /^「ㄐㄚ ㄏㄠˇ」：「ㄐㄚ」：「ㄐ」後面通常要接「ㄧ」或「ㄩ」$/);
    assert.match(list[3], /^「ㄍㄚㄨ」會分成「ㄍㄚ ㄨ」兩個音節/);
    for (const m of list) assert.doesNotMatch(m, /^(「[^」]+」)：\1/, m);
  });

  test('注音=國字：指定這組注音也對到那個國字；同一組指定好幾次就合在一起；國字中間的空格略過', () => {
    const r = parseZhuyinGroups(`ㄛ=噢，ㄏㄤ${T2}=行，ㄏㄤ${T2} = 航，ㄏㄨㄛ${T3} ㄔㄜ = 火 車`);
    assert.deepEqual(r.groups.map((g) => [g.zhuyin, g.pairs]), [['ㄛ', ['噢']], [`ㄏㄤ${T2}`, ['行', '航']], [`ㄏㄨㄛ${T3} ㄔㄜ`, ['火車']]]);
    assert.deepEqual(r.errors, []);
    // 注音表不同意時用黃字提醒（照樣用指定的配對）
    assert.deepEqual(messages(r.warnings), ['「ㄛ=噢」：注音表裡「噢」不讀「ㄛ」，還是會照你指定的配對']);
  });

  test('注音=國字 的黃字：音節數和字數不一樣、注音表沒有那個字', () => {
    const r = parseZhuyinGroups(`ㄋㄧ${T3}=你好，ㄓㄜ${T2}=${RARE}`);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(messages(r.warnings), [
      '「ㄋㄧˇ=你好」：「ㄋㄧˇ」是 1 個音節，「你好」是 2 個字；還是會照你指定的配對',
      `「ㄓㄜˊ=${RARE}」：注音表裡沒有「${RARE}」，照你指定的配對`,
    ]);
  });
});

describe('兩個區一起檢查（analyzeSetup）', () => {
  test('預設內容：一組一個音節、一個選項一個字；每組注音剛好對到它的國字，大、象、汽是干擾選項；沒有紅字也沒有黃字', () => {
    const a = analyzeSetup(DEFAULT_ZHUYIN, DEFAULT_OPTIONS);
    const answers = [[`ㄋㄧ${T3}`, '你'], [`ㄏㄠ${T3}`, '好'], [`ㄏㄨㄛ${T3}`, '火'], ['ㄔㄜ', '車'], [`ㄆㄧㄥ${T2}`, '蘋'], [`ㄍㄨㄛ${T3}`, '果'], [`ㄒㄧㄠ${T3}`, '小'], ['ㄇㄠ', '貓']];
    assert.deepEqual(a.groups.map((g) => [g.zhuyin, g.matches]), answers.map(([z, c]) => [z, [c]]));
    for (const [z, c] of answers) assert.ok(lookupReadings(c).includes(z), `${c} ${z}`);
    assert.deepEqual(a.options.map((o) => o.text), ['你', '好', '火', '車', '蘋', '果', '小', '貓', '大', '象', '汽']);
    assert.deepEqual(a.options.filter((o) => o.distractor).map((o) => o.text), ['大', '象', '汽']);
    assert.deepEqual(a.options.filter((o) => !o.distractor).map((o) => o.answers), answers.map(([z]) => [z]));
    assert.deepEqual([a.errors, a.warnings, a.canStart], [[], [], true]);
  });

  test('好幾個音節的詞：每組注音剛好對到一個選項，大象、汽車是干擾選項；沒有紅字也沒有黃字', () => {
    const a = analyzeSetup(WORDS_ZHUYIN, WORDS_OPTIONS);
    assert.deepEqual(matchesOf(a), {
      [`ㄋㄧ${T3} ㄏㄠ${T3}`]: ['你好'],
      [`ㄏㄨㄛ${T3} ㄔㄜ`]: ['火車'],
      [`ㄆㄧㄥ${T2} ㄍㄨㄛ${T3}`]: ['蘋果'],
      [`ㄒㄧㄠ${T3} ㄇㄠ`]: ['小貓'],
    });
    assert.deepEqual(a.options.filter((o) => o.distractor).map((o) => o.text), ['大象', '汽車']);
    assert.deepEqual(a.options.find((o) => o.text === '你好').answers, [`ㄋㄧ${T3} ㄏㄠ${T3}`]);
    assert.deepEqual([a.errors, a.warnings, a.canStart], [[], [], true]);
  });

  test('對不到任何選項：紅字（不能開始），建議加國字或用「注音=國字」，每個音節最多舉 5 個注音表裡的字（常用字在前）', () => {
    const a = analyzeSetup(`ㄒㄧㄠ${T3} ㄇㄠ`, '你好');
    assert.equal(a.canStart, false);
    assert.deepEqual(messages(a.errors), [
      `「ㄒㄧㄠ${T3} ㄇㄠ」沒有對應的選項：請在玩家選擇區加上它的國字，或寫成「ㄒㄧㄠ${T3} ㄇㄠ=國字」指定。`
      + `注音表裡讀「ㄒㄧㄠ${T3}」的字：${charsForSyllable(`ㄒㄧㄠ${T3}`, 5).join('、')}；讀「ㄇㄠ」的字：${charsForSyllable('ㄇㄠ', 5).join('、')}`,
    ]);
    assert.equal(MAX_SUGGESTIONS, 5);
    assert.ok(messages(a.errors)[0].includes('的字：小、'));
    // 輕聲的例子用教育部寫法
    assert.match(messages(analyzeSetup(`${T0}ㄉㄜ`, '你').errors)[0], /讀「˙ㄉㄜ」的字：/);
    // 詞裡的輕聲：舉注音字母一樣、任何聲調的字（包括 媽），不只是本來就讀輕聲的字（嗎、嘛）
    const neutral = messages(analyzeSetup(`ㄇㄚ ${T0}ㄇㄚ`, '你').errors)[0];
    assert.equal(neutral, `「ㄇㄚ ${T0}ㄇㄚ」沒有對應的選項：請在玩家選擇區加上它的國字，或寫成「ㄇㄚ ${T0}ㄇㄚ=國字」指定。`
      + `注音表裡讀「ㄇㄚ」的字：${charsForSyllable('ㄇㄚ', 5).join('、')}；`
      + `讀「${T0}ㄇㄚ」（輕聲，「ㄇㄚ」的任何聲調都算）的字：${charsForSyllable(`${T0}ㄇㄚ`, 5, { anyTone: true }).join('、')}`);
    assert.match(neutral, /任何聲調都算）的字：[^；]*媽/);
    // 只有一個音節的輕聲照原本的讀音舉例
    assert.match(messages(analyzeSetup(`${T0}ㄇㄚ`, '你').errors)[0], /讀「˙ㄇㄚ」的字：嗎、嘛$/);
    // 有音節在注音表裡沒有字時，不舉例子
    assert.deepEqual(messages(analyzeSetup(`ㄐㄚ ㄇㄠ`, '你').errors), ['「ㄐㄚ ㄇㄠ」沒有對應的選項：請在玩家選擇區加上它的國字，或寫成「ㄐㄚ ㄇㄠ=國字」指定']);
  });

  test('同音字：一組注音對到好幾個選項時都算對，用黃字列出來', () => {
    const a = analyzeSetup(`ㄒㄧㄥ${T2}`, '行，形，型，你');
    assert.deepEqual(matchesOf(a), { [`ㄒㄧㄥ${T2}`]: ['行', '形', '型'] });
    assert.deepEqual(messages(a.warnings), [`「ㄒㄧㄥ${T2}」對到好幾個選項：行、形、型；選哪一個都算對`]);
    assert.deepEqual(a.options.map((o) => o.distractor), [false, false, false, true]);
    assert.equal(a.canStart, true);
  });

  test('一聲的音節後面沒有空格、和後面的音節連成一個音節時：拆開對得上選項就給黃字，提醒加空格或 ˉ', () => {
    const hint = (written, texts, head = '', merged = `ㄔㄨㄢ${T2}`) =>
      `${head}「${merged}」現在當成一個音節；如果是「${written}」（${texts}），一聲的音節後面請加空格或「ˉ」`;
    // 對不到選項（紅字）：黃字說明要怎麼寫
    let a = analyzeSetup(`ㄔㄨㄢ${T2}`, '吃完');
    assert.equal(a.canStart, false);
    assert.equal(a.errors.length, 1);
    assert.deepEqual(messages(a.warnings, 'zhuyin'), [hint(`ㄔ ㄨㄢ${T2}`, '吃完')]);
    // 連成的音節剛好也對到別的選項（船）：還是會配對，但有黃字，不是默默的
    a = analyzeSetup(`ㄔㄨㄢ${T2}`, '吃完，船');
    assert.deepEqual(matchesOf(a), { [`ㄔㄨㄢ${T2}`]: ['船'] });
    assert.deepEqual(messages(a.warnings), [hint(`ㄔ ㄨㄢ${T2}`, '吃完')]);
    a = analyzeSetup(`ㄔㄨㄢ${T2}，ㄔ ㄨㄢ${T2}`, '吃完，船');
    assert.deepEqual(matchesOf(a), { [`ㄔㄨㄢ${T2}`]: ['船'], [`ㄔ ㄨㄢ${T2}`]: ['吃完'] });
    assert.deepEqual(messages(a.warnings), [hint(`ㄔ ㄨㄢ${T2}`, '吃完')]);
    // 好幾個音節的組：前面標出是哪一組，再說是哪一個音節
    a = analyzeSetup(`ㄔㄨ${T3}ㄘㄢ`, '吃午餐');
    assert.deepEqual(messages(a.warnings), [hint(`ㄔ ㄨ${T3} ㄘㄢ`, '吃午餐', `「ㄔㄨ${T3} ㄘㄢ」：`, `ㄔㄨ${T3}`)]);
    a = analyzeSetup('ㄒㄧㄢ', '西安，先，仙');
    assert.deepEqual(matchesOf(a), { ㄒㄧㄢ: ['先', '仙'] });
    assert.deepEqual(messages(a.warnings), ['「ㄒㄧㄢ」對到好幾個選項：先、仙；選哪一個都算對', hint('ㄒㄧ ㄢ', '西安', '', 'ㄒㄧㄢ')]);
    // 拆開對到好幾個選項：列在一起
    a = analyzeSetup(`ㄔㄨㄢ${T2}`, '吃完，痴頑');
    assert.deepEqual(messages(a.warnings), [hint(`ㄔ ㄨㄢ${T2}`, '吃完、痴頑')]);
    // 指定配對的國字也一樣提醒
    a = analyzeSetup(`ㄔㄨㄢ${T2}=吃完`, '你');
    assert.deepEqual(messages(a.warnings, 'zhuyin'), [
      `「ㄔㄨㄢ${T2}=吃完」：「ㄔㄨㄢ${T2}」是 1 個音節，「吃完」是 2 個字；還是會照你指定的配對`,
      hint(`ㄔ ㄨㄢ${T2}`, '吃完'),
    ]);
    // 加了空格或 ˉ 就是兩個音節：對到 吃完，沒有黃字
    for (const z of [`ㄔ ㄨㄢ${T2}`, `ㄔ${T1}ㄨㄢ${T2}`, `ㄔ${T1} ㄨㄢ${T2}`]) {
      a = analyzeSetup(z, '吃完，船');
      assert.deepEqual([matchesOf(a), a.warnings], [{ [`ㄔ ㄨㄢ${T2}`]: ['吃完'] }, []], z);
    }
    // 拆開也對不到的選項（字數一樣多也不算）：不提醒
    for (const [z, o] of [[`ㄔㄨㄢ${T2}`, '船，你好'], [`ㄒㄧㄠ${T3}ㄇㄠ`, '小貓，你好嗎'], [`ㄏㄨㄛ${T3}ㄔㄜ`, '火車，大象']]) {
      assert.deepEqual(messages(analyzeSetup(z, o).warnings), [], z);
    }
  });

  test('4808 常用字：一聲的音節和後面的音節沒有空格、連成一個音節時，一定有黃字（拆開的寫法對到那兩個字）', () => {
    const firstOf = new Map();
    const firstTone = new Map();
    for (const ch of COMMON) {
      for (const r of lookupReadings(ch) ?? []) {
        const n = normalize(r);
        if (!firstOf.has(n)) firstOf.set(n, [r, ch]);
        if (/^[ㄅ-ㄩ]+$/u.test(n) && !firstTone.has(n)) firstTone.set(n, ch);
      }
    }
    let merged = 0;
    for (const [s1, c1] of firstTone) {
      for (const [s2, [written2, c2]] of firstOf) {
        const z = s1 + written2;
        const syls = splitSyllables(z);
        if (syls.length !== 1) continue;
        merged += 1;
        const a = analyzeSetup(z, `${c1}${c2}`);
        const expected = `如果是「${s1} ${moeStyle(s2)}」（${c1}${c2}），一聲的音節後面請加空格或「ˉ」`;
        assert.ok(messages(a.warnings, 'zhuyin').some((m) => m.includes(expected)), `${z} → ${c1}${c2}: ${messages(a.warnings).join(' / ')}`);
        // 有空格就沒有這個黃字
        assert.ok(!messages(analyzeSetup(`${s1} ${written2}`, `${c1}${c2}`).warnings).some((m) => m.includes('一聲的音節後面')), `${s1} ${written2}`);
      }
    }
    assert.ok(merged > 1000, `${merged} merged pairs`);
  });

  test('注音=國字：注音表不同意也算對；玩家選擇區沒有那個國字時自動加進選項（黃字）；注音表的配對照樣算', () => {
    let a = analyzeSetup('ㄛ=噢', '你好');
    assert.deepEqual(a.options.map((o) => [o.text, o.auto, o.distractor]), [['你好', false, true], ['噢', true, false]]);
    assert.deepEqual(matchesOf(a), { ㄛ: ['噢'] });
    assert.deepEqual(messages(a.warnings, 'options'), ['「噢」不在玩家選擇區，已經自動加進選項（ㄛ=噢）']);
    assert.equal(a.canStart, true);
    assert.deepEqual(roundConfig(a), { entries: [{ zhuyin: 'ㄛ', accepts: ['噢'] }], options: ['你好', '噢'] });
    // 已經在選擇區：不用加
    a = analyzeSetup('ㄛ=噢', '噢，你好');
    assert.deepEqual(a.options.map((o) => o.text), ['噢', '你好']);
    assert.deepEqual(messages(a.warnings, 'options'), []);
    // 詞裡的輕聲照注音表就對得上：指定了也不會有「不讀」的黃字
    a = analyzeSetup(`ㄇㄚ ${T0}ㄇㄚ=媽媽`, '媽媽');
    assert.deepEqual([a.errors, a.warnings, a.canStart], [[], [], true]);
    // 指定的以外，注音表對得上的選項也算對
    a = analyzeSetup(`ㄏㄠ${T3}=你`, '好，你');
    assert.deepEqual(matchesOf(a), { [`ㄏㄠ${T3}`]: ['好', '你'] });
    assert.deepEqual(a.groups[0].pairs, ['你']);
  });

  test('選項的字不在注音表裡：只能用「注音=國字」配對（黃字）；有指定就不提醒', () => {
    let a = analyzeSetup('ㄇㄠ', `貓，${RARE}，${RARE}貓`);
    assert.deepEqual(messages(a.warnings, 'options'), [
      `「${RARE}」不在注音表裡，只能用「注音=${RARE}」配對`,
      `「${RARE}貓」的「${RARE}」不在注音表裡，只能用「注音=${RARE}貓」配對`,
    ]);
    assert.equal(a.canStart, true);
    a = analyzeSetup(`ㄇㄠ，ㄓㄜ${T2}=${RARE}`, `貓，${RARE}`);
    assert.deepEqual(messages(a.warnings, 'options'), []);
    assert.deepEqual(matchesOf(a)[`ㄓㄜ${T2}`], [RARE]);
  });

  test(`選項最多 ${MAX_OPTIONS} 個（包括自動加進來的）`, () => {
    const forty = COMMON.slice(0, MAX_OPTIONS);
    assert.equal(analyzeSetup('ㄧ', forty.join('，')).canStart, true);
    let a = analyzeSetup('ㄧ', COMMON.slice(0, MAX_OPTIONS + 1).join('，'));
    assert.deepEqual(messages(a.errors, 'options'), [`選項最多 ${MAX_OPTIONS} 個，現在有 ${MAX_OPTIONS + 1} 個`]);
    assert.equal(a.canStart, false);
    a = analyzeSetup(`ㄧ，ㄓㄜ${T2}=${RARE}`, forty.join('，'));
    assert.deepEqual(messages(a.errors, 'options'), [`選項最多 ${MAX_OPTIONS} 個，現在有 ${MAX_OPTIONS + 1} 個（包括「注音=國字」自動加進來的 1 個）`]);
    // 一樣的選項只算一次
    assert.equal(analyzeSetup('ㄧ', [...forty, ...forty].join('，')).canStart, true);
  });

  test('不能開始：沒有注音、沒有選項、有紅字（任何一區）', () => {
    assert.equal(analyzeSetup('', DEFAULT_OPTIONS).canStart, false);
    assert.equal(analyzeSetup(' ，、 ', DEFAULT_OPTIONS).canStart, false);
    assert.equal(analyzeSetup('ㄇㄠ', '').canStart, false);
    assert.equal(analyzeSetup('ㄇㄠ', '貓，abc').canStart, false);
    assert.equal(analyzeSetup(`ㄇㄠ，ㄏㄤ${T2}${T4}`, '貓').canStart, false);
    // 有紅字的那組不算，但它也不會讓別的組消失
    assert.deepEqual(analyzeSetup(`ㄇㄠ，ㄏㄤ${T2}${T4}`, '貓').groups.map((g) => g.zhuyin), ['ㄇㄠ']);
  });

  test('roundConfig：每組注音一種方塊（accepts 是對到的選項），選項照選擇區的順序', () => {
    const a = analyzeSetup(WORDS_ZHUYIN, WORDS_OPTIONS);
    const r = roundConfig(a);
    assert.deepEqual(r.options, ['你好', '火車', '蘋果', '小貓', '大象', '汽車']);
    assert.deepEqual(r.entries[0], { zhuyin: `ㄋㄧ${T3} ㄏㄠ${T3}`, accepts: ['你好'] });
    assert.equal(r.entries.length, 4);
  });
});
