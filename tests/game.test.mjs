import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import { BUFFER_LIMIT_MIN, BUFFER_SLACK, COLS, FULL_SPAWN_HEIGHT, ROWS, SPEEDS, buildSequence, createGame, defaultTotal } from '../src/game.js';
import { lookupReadings } from '../src/hanzi.js';
import { mulberry32 } from '../src/rng.js';
import { answerVariants, splitSyllables, stripTones } from '../src/zhuyin.js';

const T2 = '\u02CA';
const T3 = '\u02C7';
const T4 = '\u02CB';
const T0 = '\u02D9';
const T1 = '\u02C9';

/** 一個字和它可以接受的讀音（第一個是預設讀音）。 */
const E = (char, ...readings) => ({ char, readings });
const CAT = E('貓', 'ㄇㄠ');

function makeGame(config) {
  const events = [];
  const game = createGame({ rng: mulberry32(1), onEvent: (e) => events.push(e), ...config });
  return { game, events };
}

const typeAll = (game, text) => Array.from(text).flatMap((ch) => game.press(ch));
const types = (events) => events.map((e) => e.type);
const falling = (game) => game.getState().blocks.filter((b) => b.state === 'falling');

/** 一直往前推，直到條件成立（每次 50ms，最多 maxMs）。 */
function stepUntil(game, cond, maxMs = 600000) {
  for (let t = 0; t < maxMs; t += 50) {
    if (cond(game.getState())) return true;
    game.step(50);
  }
  return cond(game.getState());
}

/** 依序回傳指定的亂數，用完之後一直回傳 0。 */
function scripted(values) {
  const queue = values.slice();
  return () => (queue.length ? queue.shift() : 0);
}

describe('開始與出現', () => {
  test('第一個方塊立刻出現（在 createGame 裡就送出 spawn 事件）', () => {
    const { game, events } = makeGame({ entries: [CAT], totalBlocks: 3 });
    assert.deepEqual(types(events), ['spawn']);
    const s = game.getState();
    assert.equal(s.phase, 'playing');
    assert.equal(s.blocks.length, 1);
    assert.equal(s.blocks[0].y, 0);
    assert.equal(s.blocks[0].state, 'falling');
    assert.equal(s.stats.spawned, 1);
    assert.equal(s.stats.remaining, 3);
    assert.equal(s.cols, 4);
    assert.equal(s.rows, 6);
  });

  test('速度預設值：慢 12s/6s、中 8s/4s、快 5s/2.5s，預設是慢', () => {
    assert.deepEqual(SPEEDS.slow, { fallMs: 12000, spawnMs: 6000 });
    assert.deepEqual(SPEEDS.medium, { fallMs: 8000, spawnMs: 4000 });
    assert.deepEqual(SPEEDS.fast, { fallMs: 5000, spawnMs: 2500 });
    assert.equal(makeGame({ entries: [CAT] }).game.getState().speed, 'slow');
  });

  for (const [speed, { fallMs, spawnMs }] of Object.entries(SPEEDS)) {
    test(`${speed}：出現間隔 ${spawnMs}ms`, () => {
      const { game } = makeGame({ entries: [CAT], totalBlocks: 5, speed });
      game.step(spawnMs - 50);
      assert.equal(game.getState().stats.spawned, 1);
      game.step(50);
      assert.equal(game.getState().stats.spawned, 2);
      game.step(spawnMs);
      assert.equal(game.getState().stats.spawned, 3);
    });

    test(`${speed}：空欄從頂到底剛好 ${fallMs}ms`, () => {
      const { game, events } = makeGame({ entries: [CAT], totalBlocks: 1, speed });
      game.step(fallMs - 50);
      assert.equal(game.getState().blocks[0].state, 'falling');
      assert.ok(game.getState().blocks[0].y < ROWS - 1);
      game.step(50);
      const b = game.getState().blocks[0];
      assert.equal(b.state, 'locked');
      assert.equal(b.row, ROWS - 1);
      assert.deepEqual(types(events), ['spawn', 'land', 'win']);
    });
  }

  test('出現的欄只會選最上面兩列沒有落下中方塊的欄；都沒有就等', () => {
    const { game, events } = makeGame({
      entries: [CAT],
      totalBlocks: 6,
      fallMs: 12000,
      spawnMs: 1000,
      rng: () => 0, // 永遠選第一個可以的欄
    });
    game.step(3000);
    assert.deepEqual(game.getState().blocks.map((b) => b.col), [0, 1, 2, 3]);
    game.step(1000); // t=4000：四欄最上面兩列都有方塊
    assert.equal(game.getState().stats.spawned, 4);
    assert.equal(game.getState().nextSpawnIn, 0);
    game.step(750); // t=4750：第一個方塊 y≈1.98，還不行
    assert.equal(game.getState().stats.spawned, 4);
    game.step(100); // t=4850：第一個方塊 y≥2，第 0 欄空出來
    const s = game.getState();
    assert.equal(s.stats.spawned, 5);
    const fifth = events.filter((e) => e.type === 'spawn')[4];
    assert.equal(fifth.block.col, 0);
    assert.ok(fifth.time >= 4800 && fifth.time <= 4850, `spawn time ${fifth.time}`);
    // 延後之後，下一個間隔從實際出現的時間開始算
    game.step(900);
    assert.equal(game.getState().stats.spawned, 5);
  });

  test('疊到 5 個的欄（新方塊會一出現就鎖住）只有在每一欄都疊到 5 個時才會被選到', () => {
    // 用 rng 每次都選最後一個可以的欄，讓第 3 欄先疊到 5 個
    const { game, events } = makeGame({
      entries: [CAT],
      totalBlocks: 40,
      fallMs: 1000,
      spawnMs: 600,
      rng: () => 0.999,
    });
    assert.ok(stepUntil(game, (s) => s.heights[3] === FULL_SPAWN_HEIGHT));
    const spawnsBefore = events.filter((e) => e.type === 'spawn').length;
    assert.ok(stepUntil(game, (s) => s.phase !== 'playing'));
    const later = events.filter((e) => e.type === 'spawn').slice(spawnsBefore);
    const lastSpawn = later.at(-1);
    // 第 3 欄疊到 5 個之後，只有最後那一個（每一欄都滿到 5 個時）會出現在第 3 欄
    assert.deepEqual(later.filter((e) => e.block.col === 3).map((e) => e.block.id), [lastSpawn.block.id]);
    assert.equal(game.getState().phase, 'lost');
    assert.deepEqual(game.getState().heights, [FULL_SPAWN_HEIGHT, FULL_SPAWN_HEIGHT, FULL_SPAWN_HEIGHT, ROWS]);
    assert.ok(later.length > 1, 'other columns keep filling after column 3 reaches 5');
    // 最後那一個從方塊區上面（y = -1）滑進最上面一列
    assert.equal(lastSpawn.block.y, -1);
    // 每個方塊（包括讓人輸的最後那一個）都至少在畫面上落下了一列的時間，來得及打
    const lifetimes = new Map();
    for (const e of events) {
      if (e.type === 'spawn') lifetimes.set(e.block.id, -e.time);
      if (e.type === 'land') lifetimes.set(e.block.id, lifetimes.get(e.block.id) + e.time);
    }
    const short = [...lifetimes].filter(([, ms]) => ms < 1000 / (ROWS - 1) - 1);
    assert.deepEqual(short, []);
    assert.equal(lifetimes.get(lastSpawn.block.id), 1000 / (ROWS - 1));
  });

  test('每一欄都疊到 5 個時，從上面滑進來的方塊打掉就不會輸', () => {
    const { game } = makeGame({ entries: [CAT], totalBlocks: 22, fallMs: 1000, spawnMs: 600, rng: () => 0 });
    assert.ok(stepUntil(game, (s) => s.heights.every((h) => h === FULL_SPAWN_HEIGHT) && s.blocks.some((b) => b.state === 'falling')));
    const [top] = falling(game);
    assert.ok(top.y < 0, `y ${top.y}`);
    assert.deepEqual(types(typeAll(game, 'ㄇㄠ')), ['fly']);
    assert.equal(game.getState().phase, 'playing');
    assert.ok(stepUntil(game, (s) => s.phase !== 'playing'));
    assert.equal(game.getState().phase, 'lost');
    assert.equal(game.getState().stats.correct, 1);
  });

  test('有空間的欄暫時不能出現時，寧可等也不放進疊到 5 個的欄', () => {
    const { game, events } = makeGame({
      entries: [CAT],
      totalBlocks: 40,
      fallMs: 1000,
      spawnMs: 600,
      rng: () => 0,
    });
    // 第 0、1、2 欄疊到 5 個，第 3 欄剛出現一個方塊（還在最上面兩列）
    assert.ok(stepUntil(game, (s) => s.heights.slice(0, 3).every((h) => h === FULL_SPAWN_HEIGHT) && s.blocks.some((b) => b.state === 'falling' && b.col === 3)));
    for (let t = 0; t < 3000 && game.getState().phase === 'playing'; t += 10) {
      const evs = game.step(10);
      for (const e of evs.filter((x) => x.type === 'spawn')) {
        const s = game.getState();
        if (s.heights.some((h) => h < FULL_SPAWN_HEIGHT)) assert.equal(e.block.col, 3, `spawned into full column at ${e.time}`);
      }
    }
    assert.ok(events.some((e) => e.type === 'spawn' && e.block.col === 3));
  });

  test('欄位隨機但可重現：同一個 seed 得到一樣的結果', () => {
    const run = (seed) => {
      const { game, events } = makeGame({
        entries: [CAT, E('狗', 'ㄍㄡ' + T3), E('豬', 'ㄓㄨ')],
        totalBlocks: 12,
        speed: 'fast',
        rng: mulberry32(seed),
      });
      for (let i = 0; i < 400; i += 1) game.step(97);
      return JSON.stringify({ state: game.getState(), events });
    };
    assert.equal(run(42), run(42));
    assert.notEqual(run(42), run(43));
  });

  test('一次很大的 dt 會切成小步驟，結果和逐步推進一樣', () => {
    const config = { entries: [CAT, E('狗', 'ㄍㄡ' + T3)], totalBlocks: 8, speed: 'fast' };
    const a = makeGame({ ...config, rng: mulberry32(9) }).game;
    const b = makeGame({ ...config, rng: mulberry32(9) }).game;
    a.step(30000);
    for (let i = 0; i < 600; i += 1) b.step(50);
    assert.deepEqual(a.getState(), b.getState());
  });

  test('方塊順序：每一輪都把所有的字洗牌一次，次數平均', () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const rng = mulberry32(seed);
      const seq = buildSequence(4, 10, rng);
      assert.equal(seq.length, 10);
      assert.deepEqual(seq.slice(0, 4).sort(), [0, 1, 2, 3]);
      assert.deepEqual(seq.slice(4, 8).sort(), [0, 1, 2, 3]);
      const counts = [0, 0, 0, 0];
      for (const i of seq) counts[i] += 1;
      assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, `counts ${counts}`);
      for (let i = 1; i < seq.length; i += 1) assert.notEqual(seq[i], seq[i - 1], `seed ${seed} 相鄰重複`);
    }
    assert.deepEqual(buildSequence(1, 3, mulberry32(1)), [0, 0, 0]);
  });

  test('方塊總數預設 max(10, 字數×2)，最多 99', () => {
    assert.equal(defaultTotal(1), 10);
    assert.equal(defaultTotal(5), 10);
    assert.equal(defaultTotal(7), 14);
    assert.equal(defaultTotal(80), 99);
    assert.equal(makeGame({ entries: [CAT] }).game.getState().stats.total, 10);
    assert.equal(makeGame({ entries: [CAT], totalBlocks: 500 }).game.getState().stats.total, 99);
    assert.equal(makeGame({ entries: [CAT], totalBlocks: 1 }).game.getState().stats.total, 1);
  });

  test('沒有字、或字沒有讀音時 createGame 丟出錯誤', () => {
    assert.throws(() => createGame({ entries: [] }));
    assert.throws(() => createGame({ entries: [E('貓')] }), /沒有讀音/);
    assert.throws(() => createGame({ entries: [E('貓', '  ')] }), /沒有讀音/);
  });
});

describe('落地與輸贏', () => {
  test('落在同一欄的方塊往上疊，疊到 6 個立刻輸', () => {
    const { game, events } = makeGame({
      entries: [CAT],
      totalBlocks: 40,
      fallMs: 1000,
      spawnMs: 600,
      rng: () => 0,
    });
    assert.ok(stepUntil(game, (s) => s.phase !== 'playing'));
    const s = game.getState();
    assert.equal(s.phase, 'lost');
    assert.deepEqual(s.heights, [ROWS, ROWS - 1, ROWS - 1, ROWS - 1]);
    const lands = events.filter((e) => e.type === 'land');
    // 每一欄先疊到 5 個（第 6 個會一出現就鎖住），全部疊到 5 個之後才有一欄疊到 6 個
    const perCol = [0, 1, 2, 3].map((col) => lands.filter((e) => e.block.col === col).map((e) => e.block.row));
    assert.deepEqual(perCol, [[5, 4, 3, 2, 1, 0], [5, 4, 3, 2, 1], [5, 4, 3, 2, 1], [5, 4, 3, 2, 1]]);
    assert.equal(lands.at(-1).block.col, 0);
    assert.equal(events.at(-1).type, 'lose');
    assert.equal(events.at(-1).col, 0);
    assert.equal(events.at(-1).stats.missed, COLS * FULL_SPAWN_HEIGHT + 1);
    assert.equal(s.stats.spawned, COLS * FULL_SPAWN_HEIGHT + 1);
    // 結束後不再有任何變化
    const before = JSON.stringify(game.getState());
    assert.deepEqual(game.step(5000), []);
    assert.deepEqual(game.press('ㄇ'), []);
    assert.deepEqual(game.confirm(), []);
    assert.equal(JSON.stringify(game.getState()), before);
  });

  test('鎖住的方塊不能再打', () => {
    const { game, events } = makeGame({ entries: [CAT], totalBlocks: 2, fallMs: 1000, spawnMs: 5000 });
    game.step(1000);
    assert.equal(game.getState().blocks[0].state, 'locked');
    const evs = typeAll(game, 'ㄇ');
    assert.deepEqual(types(evs), ['wrong']);
    assert.equal(game.getState().stats.correct, 0);
    assert.ok(events.some((e) => e.type === 'land'));
  });

  test('全部出現完、每個都飛走或鎖住而且沒有輸：贏', () => {
    const { game, events } = makeGame({ entries: [CAT], totalBlocks: 3, fallMs: 2000, spawnMs: 1000 });
    typeAll(game, 'ㄇㄠ');
    assert.ok(stepUntil(game, (s) => s.phase !== 'playing'));
    const s = game.getState();
    assert.equal(s.phase, 'won');
    assert.equal(s.stats.correct, 1);
    assert.equal(s.stats.missed, 2);
    assert.equal(s.stats.accuracy, 33);
    const win = events.find((e) => e.type === 'win');
    assert.deepEqual({ correct: win.stats.correct, missed: win.stats.missed, accuracy: win.stats.accuracy }, { correct: 1, missed: 2, accuracy: 33 });
  });

  test('最後一個方塊打對飛走時，在 press() 裡就贏', () => {
    const { game } = makeGame({ entries: [CAT], totalBlocks: 1 });
    const evs = typeAll(game, 'ㄇㄠ');
    assert.deepEqual(types(evs), ['fly', 'win']);
    assert.equal(game.getState().phase, 'won');
    assert.equal(game.getState().stats.accuracy, 100);
  });

  test('剩餘 = 還沒出現 + 正在落下', () => {
    const { game } = makeGame({ entries: [CAT], totalBlocks: 5, fallMs: 12000, spawnMs: 1000 });
    game.step(2000);
    assert.equal(game.getState().stats.remaining, 5);
    typeAll(game, 'ㄇㄠ');
    assert.equal(game.getState().stats.remaining, 4);
    assert.equal(game.getState().stats.spawned, 3);
  });
});

describe('打字', () => {
  test('完全打對：方塊立刻飛走（邏輯上馬上移除）、輸入清空、答對 +1', () => {
    const { game } = makeGame({ entries: [CAT], totalBlocks: 3 });
    assert.deepEqual(game.press('ㄇ'), []);
    let s = game.getState();
    assert.equal(s.buffer, 'ㄇ');
    assert.equal(s.bufferStatus, 'partial');
    assert.equal(s.blocks[0].match, true);
    const evs = game.press('ㄠ');
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.char, '貓');
    assert.equal(evs[0].block.answer, 'ㄇㄠ');
    s = game.getState();
    assert.equal(s.blocks.length, 0);
    assert.equal(s.buffer, '');
    assert.equal(s.bufferStatus, 'empty');
    assert.equal(s.stats.correct, 1);
  });

  test('打錯：輸入變紅（wrong）、送出 wrong 事件、不會自動清掉', () => {
    const { game } = makeGame({ entries: [CAT] });
    const evs = game.press('ㄅ');
    assert.deepEqual(types(evs), ['wrong']);
    assert.equal(evs[0].reason, 'mismatch');
    let s = game.getState();
    assert.equal(s.buffer, 'ㄅ');
    assert.equal(s.bufferStatus, 'wrong');
    assert.equal(s.stats.wrongPresses, 1);
    assert.deepEqual(types(game.press('ㄆ')), ['wrong']);
    assert.equal(game.getState().buffer, 'ㄅㄆ');
    assert.deepEqual(game.backspace(), []);
    assert.equal(game.getState().buffer, 'ㄅ');
    game.backspace();
    s = game.getState();
    assert.equal(s.buffer, '');
    assert.equal(s.bufferStatus, 'empty');
    typeAll(game, 'ㄅㄆ');
    game.clear();
    assert.equal(game.getState().buffer, '');
  });

  test('只有讀音開頭符合的落下中方塊會被標示（多音字的任何一個讀音都算）', () => {
    const { game } = makeGame({
      entries: [CAT, E('媽', 'ㄇㄚ'), E('你', `ㄋㄧ${T3}`), E('行', `ㄒㄧㄥ${T2}`, `ㄏㄤ${T2}`)],
      totalBlocks: 4,
      fallMs: 12000,
      spawnMs: 10,
    });
    game.step(40);
    assert.equal(falling(game).length, 4);
    const marks = () => Object.fromEntries(game.getState().blocks.map((b) => [b.char, b.match]));
    game.press('ㄇ');
    assert.deepEqual(marks(), { 貓: true, 媽: true, 你: false, 行: false });
    game.clear();
    game.press('ㄏ');
    assert.deepEqual(marks(), { 貓: false, 媽: false, 你: false, 行: true });
    game.clear();
    game.press('ㄒ');
    assert.deepEqual(marks(), { 貓: false, 媽: false, 你: false, 行: true });
  });

  test('多音字：打出任何一個可以接受的讀音都飛走', () => {
    for (const reading of [`ㄒㄧㄥ${T2}`, `ㄏㄤ${T2}`]) {
      const { game } = makeGame({ entries: [E('行', `ㄒㄧㄥ${T2}`, `ㄏㄤ${T2}`)], totalBlocks: 1 });
      assert.deepEqual(types(typeAll(game, reading)), ['fly', 'win'], reading);
    }
    // 沒有收的讀音不算
    const { game } = makeGame({ entries: [E('行', `ㄏㄤ${T2}`)], totalBlocks: 1 });
    assert.deepEqual(types(typeAll(game, 'ㄒ')), ['wrong']);
    const s = game.getState();
    assert.deepEqual(s.blocks[0].readings, [`ㄏㄤ${T2}`]);
    assert.equal(s.blocks[0].hint, `ㄏㄤ${T2}`);
  });

  test('方塊資料：讀音照教育部寫法顯示（輕聲在前），answer 是預設讀音的標準寫法', () => {
    const { game } = makeGame({ entries: [E('的', `${T0}ㄉㄜ`, `ㄉㄧ${T4}`, `ㄉㄧ${T2}`)] });
    const [b] = game.getState().blocks;
    assert.equal(b.char, '的');
    assert.deepEqual(b.readings, [`${T0}ㄉㄜ`, `ㄉㄧ${T4}`, `ㄉㄧ${T2}`]);
    assert.equal(b.hint, `${T0}ㄉㄜ`);
    assert.equal(b.answer, `ㄉㄜ${T0}`);
    assert.deepEqual(b.answers, [`ㄉㄜ${T0}`, `ㄉㄧ${T4}`, `ㄉㄧ${T2}`]);
  });

  test('打完一個讀音但也是另一個方塊讀音的開頭：等下一個鍵或按確定', () => {
    const setup = () => {
      const g = makeGame({ entries: [E('媽', 'ㄇㄚ'), E('麻', `ㄇㄚ${T2}`)], totalBlocks: 2, fallMs: 12000, spawnMs: 10 }).game;
      g.step(20);
      assert.equal(falling(g).length, 2);
      return g;
    };
    // 按確定：選完全相同的那個
    let game = setup();
    assert.deepEqual(typeAll(game, 'ㄇㄚ'), []);
    let s = game.getState();
    assert.equal(s.bufferStatus, 'pending');
    assert.deepEqual(s.blocks.filter((b) => b.exact).map((b) => b.char), ['媽']);
    let evs = game.confirm();
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.char, '媽');
    assert.deepEqual(falling(game).map((b) => b.char), ['麻']);
    // 下一個鍵延伸成較長的讀音
    game = setup();
    typeAll(game, 'ㄇㄚ');
    evs = game.press(T2);
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.char, '麻');
    assert.deepEqual(falling(game).map((b) => b.char), ['媽']);
  });

  test('同一個字的讀音互為開頭（中 ㄓㄨㄥ／ㄓㄨㄥˋ）：只有這個字在落下時，打 ㄓㄨㄥ 就飛走', () => {
    const zhong = E('中', 'ㄓㄨㄥ', `ㄓㄨㄥ${T4}`);
    let { game } = makeGame({ entries: [zhong], totalBlocks: 1 });
    assert.deepEqual(types(typeAll(game, 'ㄓㄨㄥ')), ['fly', 'win']);
    ({ game } = makeGame({ entries: [zhong], totalBlocks: 1 }));
    assert.deepEqual(types(typeAll(game, `ㄓㄨㄥ${T4}`)), ['fly', 'win']);
    assert.equal(game.getState().stats.wrongPresses, 0);
    // 兩個 中 一起落下：也是馬上移除最低的那個（繼續打 ˋ 也是它）
    ({ game } = makeGame({ entries: [zhong], totalBlocks: 2, fallMs: 12000, spawnMs: 3000 }));
    game.step(3000);
    const [low, high] = falling(game);
    const evs = typeAll(game, 'ㄓㄨㄥ');
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.id, low.id);
    assert.deepEqual(falling(game).map((b) => b.id), [high.id]);
    // 不需要聲調時兩個讀音一樣，打完就飛走
    ({ game } = makeGame({ entries: [zhong], totalBlocks: 1, requireTones: false }));
    assert.deepEqual(types(typeAll(game, 'ㄓㄨㄥ')), ['fly', 'win']);
  });

  test('補打的聲調：中 在 ㄓㄨㄥ 飛走後接著打的 ˋ 不算打錯、不留在輸入；不是 中 的讀音的聲調照樣算錯', () => {
    const zhong = E('中', 'ㄓㄨㄥ', `ㄓㄨㄥ${T4}`);
    const setup = () => {
      const g = makeGame({ entries: [zhong, CAT], totalBlocks: 4, fallMs: 12000, spawnMs: 100, rng: () => 0 }).game;
      g.step(300);
      return g;
    };
    let game = setup();
    assert.deepEqual(types(typeAll(game, 'ㄓㄨㄥ')), ['fly']);
    assert.deepEqual(game.press(T4), []);
    let s = game.getState();
    assert.equal(s.buffer, '');
    assert.equal(s.stats.wrongPresses, 0);
    assert.deepEqual(types(typeAll(game, 'ㄇㄠ')), ['fly']);
    // 只有緊接著的那一個鍵：再打一次 ˋ 就是錯的
    game = setup();
    typeAll(game, 'ㄓㄨㄥ');
    game.press(T4);
    assert.deepEqual(types(game.press(T4)), ['wrong']);
    // ㄓㄨㄥˊ 不是 中 的讀音：照樣算錯
    game = setup();
    typeAll(game, 'ㄓㄨㄥ');
    assert.deepEqual(types(game.press(T2)), ['wrong']);
    assert.equal(game.getState().buffer, T2);
    // 中間按過 ⌫ 或打了別的鍵，就不算補打
    game = setup();
    typeAll(game, 'ㄓㄨㄥ');
    game.backspace();
    assert.deepEqual(types(game.press(T4)), ['wrong']);
    // 補打的也可以是字母：思 ㄙ／ㄙㄞ 在 ㄙ 飛走後接著打的 ㄞ（沒有別的方塊的讀音是 ㄞ 開頭）
    const si = makeGame({ entries: [E('思', 'ㄙ', 'ㄙㄞ'), CAT], totalBlocks: 4, fallMs: 12000, spawnMs: 100, rng: () => 0 }).game;
    si.step(300);
    assert.deepEqual(types(typeAll(si, 'ㄙ')), ['fly']);
    assert.deepEqual(si.press('ㄞ'), []);
    assert.equal(si.getState().buffer, '');
    assert.equal(si.getState().stats.wrongPresses, 0);
  });

  test('補打的符號也是另一個落下中方塊讀音的開頭：照常收進輸入，那個方塊照樣打得掉', () => {
    const cases = [
      // [說明, 字, 需要聲調, 打的鍵, 依序飛走的字]
      ['思 ㄙ 之後 愛 ㄞˋ', [E('思', 'ㄙ', 'ㄙㄞ'), E('愛', `ㄞ${T4}`)], true, `ㄙㄞ${T4}`, '思愛'],
      ['不需要聲調：思 ㄙ 之後 愛 ㄞ', [E('思', 'ㄙ', 'ㄙㄞ'), E('愛', `ㄞ${T4}`)], false, 'ㄙㄞ', '思愛'],
      ['不需要聲調：洗 ㄒㄧ 之後 安 ㄢ', [E('洗', `ㄒㄧ${T3}`, `ㄒㄧㄢ${T3}`), E('安', 'ㄢ')], false, 'ㄒㄧㄢ', '洗安'],
      ['不需要聲調：什 ㄕ 之後 恩 ㄣ', [E('什', `ㄕㄣ${T2}`, `ㄕ${T2}`), E('恩', 'ㄣ')], false, 'ㄕㄣ', '什恩'],
      ['啊 ㄚ 之後 的 ˙ㄉㄜ（教育部寫法，˙ 先打）', [E('啊', `${T0}ㄚ`, 'ㄚ'), E('的', `${T0}ㄉㄜ`, `ㄉㄧ${T4}`)], true, `ㄚ${T0}ㄉㄜ`, '啊的'],
      ['吧 ㄅㄚ 之後 了 ˙ㄌㄜ', [E('吧', `${T0}ㄅㄚ`, 'ㄅㄚ'), E('了', `${T0}ㄌㄜ`, `ㄌㄧㄠ${T3}`)], true, `ㄅㄚ${T0}ㄌㄜ`, '吧了'],
      ['啦 ㄌㄚ 之後 們 ˙ㄇㄣ（照注音提示打）', [E('啦', 'ㄌㄚ', `${T0}ㄌㄚ`), E('們', `${T0}ㄇㄣ`, `ㄇㄣ${T2}`)], true, `ㄌㄚ${T0}ㄇㄣ`, '啦們'],
      // 他 ㄊㄚ 沒有 ˙ㄊㄚ：本來就不會補打
      ['他 ㄊㄚ 之後 的 ˙ㄉㄜ', [E('他', 'ㄊㄚ'), E('的', `${T0}ㄉㄜ`, `ㄉㄧ${T4}`)], true, `ㄊㄚ${T0}ㄉㄜ`, '他的'],
    ];
    for (const [name, entries, requireTones, keys, order] of cases) {
      const g = makeGame({ entries, totalBlocks: 2, fallMs: 60000, spawnMs: 1000, requireTones, rng: () => 0 }).game;
      g.step(1001);
      assert.equal(falling(g).length, 2, name);
      const flown = typeAll(g, keys).filter((e) => e.type === 'fly').map((e) => e.block.char).join('');
      assert.equal(flown, order, name);
      assert.equal(g.getState().stats.wrongPresses, 0, name);
      assert.equal(g.getState().phase, 'won', name);
    }
  });

  test('內建注音表：常用字 X 打完飛走後，照注音提示打 Y（開頭剛好是 X 的補打符號）一定打得掉', () => {
    const common = Array.from(readFileSync(new URL('./fixtures/moe4808.txt', import.meta.url), 'utf8').trim());
    let games = 0;
    const bad = [];
    for (const requireTones of [true, false]) {
      const typed = (r) => (requireTones ? r : stripTones(r));
      // 注音提示（預設讀音）的第一個符號 → 字
      const byFirst = new Map();
      for (const y of common) {
        const first = Array.from(typed(lookupReadings(y)[0]))[0];
        byFirst.set(first, [...(byFirst.get(first) ?? []), y]);
      }
      for (const x of common) {
        const readings = lookupReadings(x);
        const variants = readings.flatMap((r) => answerVariants(splitSyllables(r), requireTones));
        // X 的某種打法再多一個符號就是另一種打法：那個符號就是補打符號（中 ㄓㄨㄥ 的 ˋ、啦 ㄌㄚ 的 ˙）
        const extra = new Set();
        for (const a of variants) {
          for (const b of variants) if (Array.from(b).length === Array.from(a).length + 1 && b.startsWith(a)) extra.add(Array.from(b).pop());
        }
        for (const sym of extra) {
          for (const y of byFirst.get(sym) ?? []) {
            if (y === x) continue;
            for (const xr of readings) {
              const g = createGame({
                entries: [E(x, ...readings), E(y, ...lookupReadings(y))],
                totalBlocks: 2, requireTones, rng: () => 0, fallMs: 600000, spawnMs: 10,
              });
              g.step(20);
              typeAll(g, typed(xr));
              if (falling(g).some((b) => b.char === x)) continue; // Y 的讀音以 xr 開頭：X 先等，不是這裡要測的
              games += 1;
              typeAll(g, typed(lookupReadings(y)[0]));
              const { stats } = g.getState();
              if (stats.correct !== 2 || stats.wrongPresses !== 0) bad.push(`${requireTones ? '要' : '不要'}聲調：${x} ${xr} → ${y}`);
            }
          }
        }
      }
    }
    assert.ok(games > 100, `只測了 ${games} 局`);
    assert.deepEqual(bad, []);
  });

  test('收進輸入的補打符號原來是補打的：之後打錯、或按確定／一聲時只有它，就拿掉，不算錯', () => {
    const setup = () => {
      const g = makeGame({
        entries: [E('啊', `${T0}ㄚ`, 'ㄚ'), E('的', `${T0}ㄉㄜ`), E('他', 'ㄊㄚ')],
        totalBlocks: 3, fallMs: 60000, spawnMs: 1000, rng: () => 0,
      }).game;
      g.step(2001);
      assert.deepEqual(falling(g).map((b) => b.char).sort(), ['他', '啊', '的'].sort());
      assert.deepEqual(types(typeAll(g, 'ㄚ')), ['fly']);
      assert.deepEqual(g.press(T0), []);
      assert.equal(g.getState().buffer, T0);
      assert.equal(g.getState().bufferStatus, 'partial');
      return g;
    };
    // 啊 打成 ㄚ˙，接著打 他 ㄊㄚ：˙ㄊ 對不上任何讀音，拿掉 ˙ 再比
    let g = setup();
    assert.deepEqual(g.press('ㄊ'), []);
    assert.equal(g.getState().buffer, 'ㄊ');
    assert.equal(g.getState().bufferStatus, 'partial');
    assert.equal(g.press('ㄚ')[0].block.char, '他');
    assert.equal(g.getState().stats.wrongPresses, 0);
    // ㄚ˙ 之後按確定或一聲：清掉，不搖、不算錯
    for (const finish of [(x) => x.confirm(), (x) => x.press(T1)]) {
      g = setup();
      assert.deepEqual(finish(g), []);
      assert.equal(g.getState().buffer, '');
      assert.equal(g.getState().stats.wrongPresses, 0);
      assert.equal(typeAll(g, `${T0}ㄉㄜ`)[0].block.char, '的');
    }
    // 拿掉也對不上時照常變紅（保留打的符號）
    g = setup();
    assert.deepEqual(types(g.press('ㄗ')), ['wrong']);
    assert.equal(g.getState().buffer, `${T0}ㄗ`);
    // 按過 ⌫ 之後就不再當成補打
    g = setup();
    g.press('ㄉ');
    g.backspace();
    assert.deepEqual(types(g.confirm()), ['wrong']);
    assert.equal(g.getState().buffer, T0);
  });

  test('不同的字：中 ㄓㄨㄥ 和 種 ㄓㄨㄥˇ 一起落下時 ㄓㄨㄥ 先等；ˇ 是 種、確定或一聲是 中', () => {
    const setup = () => {
      const g = makeGame({ entries: [E('中', 'ㄓㄨㄥ', `ㄓㄨㄥ${T4}`), E('種', `ㄓㄨㄥ${T3}`)], totalBlocks: 2, fallMs: 12000, spawnMs: 10 }).game;
      g.step(20);
      assert.equal(falling(g).length, 2);
      return g;
    };
    let g = setup();
    assert.deepEqual(typeAll(g, 'ㄓㄨㄥ'), []);
    assert.equal(g.getState().bufferStatus, 'pending');
    assert.equal(g.press(T3)[0].block.char, '種');
    g = setup();
    typeAll(g, 'ㄓㄨㄥ');
    assert.equal(g.confirm()[0].block.char, '中');
    g = setup();
    typeAll(g, 'ㄓㄨㄥ');
    const evs = g.press(T1);
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.char, '中');
    assert.equal(g.getState().buffer, '');
    // 一聲之後補按的 ˋ（中 ㄓㄨㄥˋ）不算補打：一聲已經說這個音節打完了
    assert.deepEqual(types(g.press(T4)), ['wrong']);
  });

  test('會飛走的是最低的那個；比它高的另一個字有更長的讀音時才先等', () => {
    const entries = [E('忠', 'ㄓㄨㄥ'), E('中', 'ㄓㄨㄥ', `ㄓㄨㄥ${T4}`)];
    const setup = (lowChar) => {
      // 洗牌的第一個亂數決定哪個字先出現（先出現的比較低）
      const g = makeGame({ entries, totalBlocks: 2, fallMs: 12000, spawnMs: 3000, rng: scripted([lowChar === '忠' ? 0.9 : 0]) }).game;
      g.step(3000);
      assert.equal(falling(g)[0].char, lowChar);
      assert.ok(falling(g)[0].y > falling(g)[1].y);
      return g;
    };
    // 最低的是 中：忠 沒有更長的讀音，馬上飛走
    let g = setup('中');
    let evs = typeAll(g, 'ㄓㄨㄥ');
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.char, '中');
    // 最低的是 忠：比較高的 中 還有 ㄓㄨㄥˋ，先等；確定選 忠，繼續打 ˋ 是 中
    g = setup('忠');
    assert.deepEqual(typeAll(g, 'ㄓㄨㄥ'), []);
    assert.equal(g.getState().bufferStatus, 'pending');
    assert.deepEqual(g.getState().blocks.filter((b) => b.exact).map((b) => b.char).sort(), ['中', '忠']);
    assert.equal(g.press(T4)[0].block.char, '中');
    g = setup('忠');
    typeAll(g, 'ㄓㄨㄥ');
    evs = g.confirm();
    assert.equal(evs[0].block.char, '忠');
  });

  test('輕聲：先打 ˙ 或最後打 ˙ 都可以（的 ˙ㄉㄜ）', () => {
    for (const typed of [`${T0}ㄉㄜ`, `ㄉㄜ${T0}`]) {
      const { game } = makeGame({ entries: [E('的', `${T0}ㄉㄜ`, `ㄉㄧ${T4}`)], totalBlocks: 1 });
      assert.deepEqual(types(typeAll(game, typed)), ['fly', 'win'], typed);
    }
    // 寫成 ㄉㄜ˙ 的讀音也一樣
    const { game } = makeGame({ entries: [E('的', `ㄉㄜ${T0}`)], totalBlocks: 1 });
    assert.deepEqual(types(typeAll(game, `${T0}ㄉㄜ`)), ['fly', 'win']);
  });

  test('媽 ㄇㄚ 和 嗎 ˙ㄇㄚ 一起落下：ㄇㄚ 先等；˙ 在後是 嗎、確定是 媽；˙ 先打的 ˙ㄇㄚ 立刻是 嗎', () => {
    const setup = () => {
      const g = makeGame({ entries: [E('媽', 'ㄇㄚ'), E('嗎', `${T0}ㄇㄚ`)], totalBlocks: 2, fallMs: 12000, spawnMs: 10 }).game;
      g.step(20);
      assert.equal(falling(g).length, 2);
      return g;
    };
    let g = setup();
    assert.deepEqual(typeAll(g, 'ㄇㄚ'), []);
    assert.equal(g.getState().bufferStatus, 'pending');
    let evs = g.press(T0);
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.char, '嗎');
    g = setup();
    typeAll(g, 'ㄇㄚ');
    evs = g.confirm();
    assert.equal(evs[0].block.char, '媽');
    g = setup();
    evs = typeAll(g, `${T0}ㄇㄚ`);
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.char, '嗎');
    assert.equal(g.getState().buffer, '');
  });

  test('確定：輸入還不完整時搖一下（wrong/incomplete），不清掉', () => {
    const { game } = makeGame({ entries: [CAT] });
    game.press('ㄇ');
    const evs = game.confirm();
    assert.deepEqual(types(evs), ['wrong']);
    assert.equal(evs[0].reason, 'incomplete');
    assert.equal(game.getState().buffer, 'ㄇ');
    assert.deepEqual(makeGame({ entries: [CAT] }).game.confirm(), []);
  });

  test('同一個讀音有好幾個方塊：先移除最低的那個', () => {
    const { game } = makeGame({ entries: [CAT], totalBlocks: 3, fallMs: 12000, spawnMs: 3000 });
    game.step(6000);
    assert.equal(falling(game).length, 3);
    const evs = typeAll(game, 'ㄇㄠ');
    assert.equal(evs[0].block.id, 1);
    assert.deepEqual(falling(game).map((b) => b.id), [2, 3]);
  });

  test('不同的字有一樣的讀音（行 ㄏㄤˊ 和 航 ㄏㄤˊ）：也是先移除最低的那個', () => {
    const { game } = makeGame({
      entries: [E('行', `ㄒㄧㄥ${T2}`, `ㄏㄤ${T2}`), E('航', `ㄏㄤ${T2}`)],
      totalBlocks: 2,
      fallMs: 12000,
      spawnMs: 3000,
      rng: () => 0,
    });
    game.step(3000);
    const [first, second] = falling(game);
    assert.ok(first.y > second.y);
    const evs = typeAll(game, `ㄏㄤ${T2}`);
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.id, first.id);
    assert.deepEqual(falling(game).map((b) => b.id), [second.id]);
  });

  test('「最低」是指最靠近落地的方塊（考慮下面已經疊了多少）', () => {
    // 第 0 欄先疊 3 個；第 4 個方塊出現在第 1 欄（比較低），第 5 個出現在第 0 欄（比較高但比較接近落地）
    const { game } = makeGame({
      entries: [CAT],
      totalBlocks: 5,
      fallMs: 2000,
      spawnMs: 1000,
      rng: scripted([0, 0, 0, 0.3, 0]),
    });
    game.step(4000);
    const s = game.getState();
    assert.deepEqual(s.heights, [3, 0, 0, 0]);
    const [b4, b5] = s.blocks.filter((b) => b.state === 'falling');
    assert.equal(b4.col, 1);
    assert.equal(b5.col, 0);
    assert.ok(b4.y > b5.y, '第 4 個比較低');
    const evs = typeAll(game, 'ㄇㄠ');
    assert.equal(evs[0].block.id, b5.id);
  });

  test('需要輸入聲調：少打聲調不算對', () => {
    const { game } = makeGame({ entries: [E('你', `ㄋㄧ${T3}`)] });
    assert.deepEqual(types(typeAll(game, 'ㄋㄧㄏ')), ['wrong']);
    game.clear();
    assert.deepEqual(types(typeAll(game, `ㄋㄧ${T2}`)), ['wrong']);
    game.clear();
    assert.deepEqual(types(typeAll(game, `ㄋㄧ${T3}`)), ['fly']);
  });

  test('不需要聲調：ˊˇˋ˙ 比對時都忽略', () => {
    const a = makeGame({ entries: [E('你', `ㄋㄧ${T3}`)], requireTones: false }).game;
    assert.deepEqual(types(typeAll(a, 'ㄋㄧ')), ['fly']);
    const b = makeGame({ entries: [E('的', `${T0}ㄉㄜ`)], requireTones: false }).game;
    assert.deepEqual(types(typeAll(b, 'ㄉㄜ')), ['fly']);
    assert.equal(b.getState().requireTones, false);
  });

  test('一聲鍵：還沒打完時只顯示在輸入裡，不影響比對', () => {
    const { game } = makeGame({ entries: [E('麻', `ㄇㄚ${T2}`)] });
    typeAll(game, 'ㄇㄚ');
    assert.deepEqual(game.press(T1), []);
    assert.equal(game.getState().buffer, `ㄇㄚ${T1}`);
    assert.equal(game.getState().bufferStatus, 'partial');
    assert.deepEqual(types(game.press(T2)), ['fly']);
  });

  test('一聲鍵：完全相同而在等時，按一聲就飛走（媽 ㄇㄚ 和 麻 ㄇㄚˊ）', () => {
    const g = makeGame({ entries: [E('媽', 'ㄇㄚ'), E('麻', `ㄇㄚ${T2}`)], totalBlocks: 2, fallMs: 12000, spawnMs: 10 }).game;
    g.step(20);
    typeAll(g, 'ㄇㄚ');
    assert.equal(g.getState().bufferStatus, 'pending');
    const evs = g.press(T1);
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.char, '媽');
    assert.equal(g.getState().buffer, '');
    assert.deepEqual(falling(g).map((b) => b.char), ['麻']);
  });

  test('聲調表示音節打完了：不需要聲調時，西 ㄒㄧ 和 先 ㄒㄧㄢ 一起落下，ㄒㄧ 先等，接著打一聲或任何聲調就是 西', () => {
    for (const tone of [T1, T2, T4, T0]) {
      const g = makeGame({ entries: [E('西', 'ㄒㄧ'), E('先', 'ㄒㄧㄢ')], totalBlocks: 2, fallMs: 12000, spawnMs: 10, requireTones: false }).game;
      g.step(20);
      typeAll(g, 'ㄒㄧ');
      assert.equal(g.getState().bufferStatus, 'pending');
      const evs = g.press(tone);
      assert.deepEqual(types(evs), ['fly'], tone);
      assert.equal(evs[0].block.char, '西', tone);
    }
    // 繼續打 ㄢ 是 先
    const g = makeGame({ entries: [E('西', 'ㄒㄧ'), E('先', 'ㄒㄧㄢ')], totalBlocks: 2, fallMs: 12000, spawnMs: 10, requireTones: false }).game;
    g.step(20);
    assert.equal(typeAll(g, 'ㄒㄧㄢ')[0].block.char, '先');
  });

  test('一聲鍵只結束這個音節：另一個讀音後面還有別的音節時照樣先等（遊戲邏輯也接受好幾個音節的讀音）', () => {
    const g = makeGame({ entries: [E('中', 'ㄓㄨㄥ'), E('華', `ㄓㄨㄥ ㄏㄨㄚ${T2}`)], totalBlocks: 2, fallMs: 12000, spawnMs: 10 }).game;
    g.step(20);
    typeAll(g, 'ㄓㄨㄥ');
    assert.deepEqual(g.press(T1), []);
    assert.equal(g.getState().bufferStatus, 'pending');
    const evs = typeAll(g, `ㄏㄨㄚ${T2}`);
    assert.equal(evs[0].block.char, '華');
  });

  test('輸入是空的時候一聲 ˉ 不收：方塊飛走後才補按的一聲不會留在下一個字前面', () => {
    const { game } = makeGame({ entries: [E('貓', 'ㄇㄠ'), E('你', `ㄋㄧ${T3}`)], totalBlocks: 4, spawnMs: 100 });
    game.step(300);
    assert.deepEqual(game.press(T1), []);
    assert.equal(game.getState().buffer, '');
    assert.equal(game.getState().bufferStatus, 'empty');
    assert.deepEqual(types(typeAll(game, 'ㄇㄠ')), ['fly']);
    game.press(T1); // IME 習慣：一聲的音節後面按空白鍵
    assert.equal(game.getState().buffer, '');
    typeAll(game, 'ㄋㄧ');
    assert.equal(game.getState().buffer, 'ㄋㄧ');
    assert.equal(game.getState().bufferStatus, 'partial');
    // 打到一半的一聲還是照樣收（顯示在輸入裡）
    game.press(T1);
    assert.equal(game.getState().buffer, `ㄋㄧ${T1}`);
  });

  test('不需要聲調時，空的輸入不收聲調：好 ㄏㄠˇ 在 ㄠ 飛走後補打的 ˇ 不會留下來', () => {
    const { game } = makeGame({ entries: [E('好', `ㄏㄠ${T3}`)], totalBlocks: 3, spawnMs: 100, requireTones: false });
    game.step(300);
    assert.deepEqual(types(typeAll(game, 'ㄏㄠ')), ['fly']);
    for (const t of [T3, T2, T4, T0, T1]) {
      assert.deepEqual(game.press(t), []);
      assert.equal(game.getState().buffer, '', `tone ${t}`);
    }
    typeAll(game, 'ㄏ');
    game.press(T3); // 打到一半的聲調照樣顯示（比對時忽略）
    assert.equal(game.getState().buffer, `ㄏ${T3}`);
    assert.equal(game.getState().bufferStatus, 'partial');
    // 需要聲調時，空的輸入打 ˙ 還是收（輕聲可以先打）
    const { game: g2 } = makeGame({ entries: [E('的', `${T0}ㄉㄜ`)] });
    g2.press(T0);
    assert.equal(g2.getState().buffer, T0);
    assert.equal(g2.getState().bufferStatus, 'partial');
  });

  test('相似字元也接受；不是注音的字元忽略', () => {
    const { game } = makeGame({ entries: [E('牙', `ㄧㄚ${T2}`)] });
    assert.deepEqual(game.press('a'), []);
    assert.deepEqual(game.press(''), []);
    assert.deepEqual(game.press('ㄅㄆ'), []);
    assert.equal(game.getState().buffer, '');
    game.press('一');
    assert.equal(game.getState().buffer, 'ㄧ');
    game.press('ㄚ');
    assert.deepEqual(types(game.press('\u00B4')), ['fly']);
  });

  test('輸入長度有上限（一聲 ˉ 不算；連按 ˉ 只留一個）', () => {
    const { game } = makeGame({ entries: [CAT] });
    assert.equal(game.getState().bufferLimit, BUFFER_LIMIT_MIN);
    game.press('ㄇ');
    for (let i = 0; i < 5; i += 1) game.press(T1);
    assert.equal(game.getState().buffer, `ㄇ${T1}`, '連按一聲只留一個');
    game.clear();
    for (let i = 0; i < BUFFER_LIMIT_MIN; i += 1) {
      game.press('ㄅ');
      game.press(T1);
    }
    const evs = game.press('ㄅ');
    assert.deepEqual(types(evs), ['wrong']);
    assert.equal(evs[0].reason, 'full');
    const buf = Array.from(game.getState().buffer);
    assert.equal(buf.filter((c) => c !== T1).length, BUFFER_LIMIT_MIN);
    assert.equal(buf.length, BUFFER_LIMIT_MIN * 2);
  });

  test('輸入長度上限比最長的讀音多 8 個符號（遊戲邏輯也接受好幾個音節的讀音）', () => {
    const long = `ㄓㄨㄥ ㄏㄨㄚ${T2} ㄖㄣ${T2} ㄇㄧㄣ${T2} ㄍㄨㄥ${T4} ㄏㄜ${T2} ㄍㄨㄛ${T2}`;
    const { game } = makeGame({ entries: [E('國', long)] });
    assert.equal(game.getState().bufferLimit, 25 + BUFFER_SLACK);
    assert.deepEqual(types(typeAll(game, long.replace(/ /g, ''))), ['fly']);
  });

  test('目標方塊落地鎖住後，原本的輸入變成不符合（不送事件）', () => {
    const { game } = makeGame({ entries: [CAT], totalBlocks: 2, fallMs: 1000, spawnMs: 5000 });
    game.press('ㄇ');
    assert.equal(game.getState().bufferStatus, 'partial');
    const evs = game.step(1000);
    assert.deepEqual(types(evs), ['land']);
    assert.equal(game.getState().bufferStatus, 'wrong');
  });
});

describe('暫停', () => {
  test('暫停時時間不走、輸入不算；繼續後恢復', () => {
    const { game, events } = makeGame({ entries: [CAT], totalBlocks: 3 });
    game.step(1000);
    const y = game.getState().blocks[0].y;
    assert.deepEqual(types(game.pause()), ['pause']);
    assert.equal(game.getState().phase, 'paused');
    assert.deepEqual(game.step(60000), []);
    assert.deepEqual(game.press('ㄇ'), []);
    assert.equal(game.getState().buffer, '');
    assert.equal(game.getState().blocks[0].y, y);
    assert.equal(game.getState().time, 1000);
    assert.deepEqual(game.pause(), []);
    assert.deepEqual(types(game.resume()), ['resume']);
    assert.deepEqual(game.resume(), []);
    game.step(1000);
    assert.ok(game.getState().blocks[0].y > y);
    assert.deepEqual(types(events), ['spawn', 'pause', 'resume']);
  });
});

describe('getState', () => {
  test('回傳的是複本，改它不會影響遊戲', () => {
    const { game } = makeGame({ entries: [E('行', `ㄒㄧㄥ${T2}`, `ㄏㄤ${T2}`)] });
    const s = game.getState();
    s.blocks[0].y = 99;
    s.heights[0] = 99;
    s.blocks[0].readings.push('x');
    s.blocks[0].answers.push('x');
    const t = game.getState();
    assert.equal(t.blocks[0].y, 0);
    assert.equal(t.heights[0], 0);
    assert.deepEqual(t.blocks[0].readings, [`ㄒㄧㄥ${T2}`, `ㄏㄤ${T2}`]);
    assert.deepEqual(t.blocks[0].answers, [`ㄒㄧㄥ${T2}`, `ㄏㄤ${T2}`]);
    assert.equal(t.blocks[0].char, '行');
    assert.equal(COLS, 4);
  });

  test('每一局互相獨立', () => {
    const a = makeGame({ entries: [CAT] }).game;
    typeAll(a, 'ㄇㄠ');
    a.step(10000);
    const b = makeGame({ entries: [CAT] }).game;
    const s = b.getState();
    assert.equal(s.stats.correct, 0);
    assert.equal(s.time, 0);
    assert.equal(s.blocks.length, 1);
  });
});
