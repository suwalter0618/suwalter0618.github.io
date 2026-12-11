import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { BUFFER_LIMIT_MIN, BUFFER_SLACK, COLS, FULL_SPAWN_HEIGHT, ROWS, SPEEDS, buildSequence, createGame, defaultTotal } from '../src/game.js';
import { mulberry32 } from '../src/rng.js';
import { parseWordList } from '../src/zhuyin.js';

const T2 = '\u02CA';
const T3 = '\u02C7';
const T4 = '\u02CB';
const T0 = '\u02D9';
const T1 = '\u02C9';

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
    const { game, events } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 3 });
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
    assert.equal(makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }] }).game.getState().speed, 'slow');
  });

  for (const [speed, { fallMs, spawnMs }] of Object.entries(SPEEDS)) {
    test(`${speed}：出現間隔 ${spawnMs}ms`, () => {
      const { game } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 5, speed });
      game.step(spawnMs - 50);
      assert.equal(game.getState().stats.spawned, 1);
      game.step(50);
      assert.equal(game.getState().stats.spawned, 2);
      game.step(spawnMs);
      assert.equal(game.getState().stats.spawned, 3);
    });

    test(`${speed}：空欄從頂到底剛好 ${fallMs}ms`, () => {
      const { game, events } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 1, speed });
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
      entries: [{ zhuyin: 'ㄇㄠ' }],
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
      entries: [{ zhuyin: 'ㄇㄠ' }],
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
    const { game } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 22, fallMs: 1000, spawnMs: 600, rng: () => 0 });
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
      entries: [{ zhuyin: 'ㄇㄠ' }],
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
        entries: [{ zhuyin: 'ㄇㄠ' }, { zhuyin: 'ㄍㄡ' + T3 }, { zhuyin: 'ㄓㄨ' }],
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
    const config = { entries: [{ zhuyin: 'ㄇㄠ' }, { zhuyin: 'ㄍㄡ' }], totalBlocks: 8, speed: 'fast' };
    const a = makeGame({ ...config, rng: mulberry32(9) }).game;
    const b = makeGame({ ...config, rng: mulberry32(9) }).game;
    a.step(30000);
    for (let i = 0; i < 600; i += 1) b.step(50);
    assert.deepEqual(a.getState(), b.getState());
  });

  test('方塊順序：每一輪都把所有詞語洗牌一次，次數平均', () => {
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

  test('方塊總數預設 max(10, 詞語數×2)，最多 99', () => {
    assert.equal(defaultTotal(1), 10);
    assert.equal(defaultTotal(5), 10);
    assert.equal(defaultTotal(7), 14);
    assert.equal(defaultTotal(80), 99);
    assert.equal(makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }] }).game.getState().stats.total, 10);
    assert.equal(makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 500 }).game.getState().stats.total, 99);
    assert.equal(makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 1 }).game.getState().stats.total, 1);
  });

  test('沒有詞語時 createGame 丟出錯誤', () => {
    assert.throws(() => createGame({ entries: [] }));
  });
});

describe('落地與輸贏', () => {
  test('落在同一欄的方塊往上疊，疊到 6 個立刻輸', () => {
    const { game, events } = makeGame({
      entries: [{ zhuyin: 'ㄇㄠ' }],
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
    const { game, events } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 2, fallMs: 1000, spawnMs: 5000 });
    game.step(1000);
    assert.equal(game.getState().blocks[0].state, 'locked');
    const evs = typeAll(game, 'ㄇ');
    assert.deepEqual(types(evs), ['wrong']);
    assert.equal(game.getState().stats.correct, 0);
    assert.ok(events.some((e) => e.type === 'land'));
  });

  test('全部出現完、每個都飛走或鎖住而且沒有輸：贏', () => {
    const { game, events } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 3, fallMs: 2000, spawnMs: 1000 });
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
    const { game } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 1 });
    const evs = typeAll(game, 'ㄇㄠ');
    assert.deepEqual(types(evs), ['fly', 'win']);
    assert.equal(game.getState().phase, 'won');
    assert.equal(game.getState().stats.accuracy, 100);
  });

  test('剩餘 = 還沒出現 + 正在落下', () => {
    const { game } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 5, fallMs: 12000, spawnMs: 1000 });
    game.step(2000);
    assert.equal(game.getState().stats.remaining, 5);
    typeAll(game, 'ㄇㄠ');
    assert.equal(game.getState().stats.remaining, 4);
    assert.equal(game.getState().stats.spawned, 3);
  });
});

describe('打字', () => {
  test('完全打對：方塊立刻飛走（邏輯上馬上移除）、輸入清空、答對 +1', () => {
    const { game } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 3 });
    assert.deepEqual(game.press('ㄇ'), []);
    let s = game.getState();
    assert.equal(s.buffer, 'ㄇ');
    assert.equal(s.bufferStatus, 'partial');
    assert.equal(s.blocks[0].match, true);
    const evs = game.press('ㄠ');
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.answer, 'ㄇㄠ');
    s = game.getState();
    assert.equal(s.blocks.length, 0);
    assert.equal(s.buffer, '');
    assert.equal(s.bufferStatus, 'empty');
    assert.equal(s.stats.correct, 1);
  });

  test('打錯：輸入變紅（wrong）、送出 wrong 事件、不會自動清掉', () => {
    const { game } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }] });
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

  test('只有符合開頭的落下中方塊會被標示', () => {
    const { game } = makeGame({
      entries: [{ zhuyin: 'ㄇㄠ' }, { zhuyin: 'ㄇㄚ' }, { zhuyin: 'ㄋㄧ' + T3 }],
      totalBlocks: 3,
      fallMs: 12000,
      spawnMs: 10,
    });
    game.step(30);
    assert.equal(falling(game).length, 3);
    game.press('ㄇ');
    const marks = Object.fromEntries(game.getState().blocks.map((b) => [b.answer, b.match]));
    assert.deepEqual(marks, { 'ㄇㄠ': true, 'ㄇㄚ': true, ['ㄋㄧ' + T3]: false });
  });

  test('打完一個答案但也是另一個答案的開頭：等下一個鍵或按確定', () => {
    const setup = () => {
      const g = makeGame({ entries: [{ zhuyin: 'ㄇㄚ' }, { zhuyin: 'ㄇㄚ' + T2 }], totalBlocks: 2, fallMs: 12000, spawnMs: 10 }).game;
      g.step(20);
      assert.equal(falling(g).length, 2);
      return g;
    };
    // 按確定：選完全相同的那個
    let game = setup();
    assert.deepEqual(typeAll(game, 'ㄇㄚ'), []);
    let s = game.getState();
    assert.equal(s.bufferStatus, 'pending');
    assert.deepEqual(s.blocks.filter((b) => b.exact).map((b) => b.answer), ['ㄇㄚ']);
    let evs = game.confirm();
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.answer, 'ㄇㄚ');
    assert.deepEqual(falling(game).map((b) => b.answer), ['ㄇㄚ' + T2]);
    // 下一個鍵延伸成較長的答案
    game = setup();
    typeAll(game, 'ㄇㄚ');
    evs = game.press(T2);
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.answer, 'ㄇㄚ' + T2);
    assert.deepEqual(falling(game).map((b) => b.answer), ['ㄇㄚ']);
  });

  test('輕聲的另一種打法（˙ 先打）不算「別的答案的開頭」：嗎 ㄇㄚ˙ 和 媽媽 ㄇㄚ ㄇㄚ˙ 一起落下時 ㄇㄚ˙ 立刻飛走', () => {
    for (const [one, two] of [
      [{ label: '嗎', zhuyin: `ㄇㄚ${T0}` }, { label: '媽媽', zhuyin: `ㄇㄚ ㄇㄚ${T0}` }],
      [{ label: '個', zhuyin: `ㄍㄜ${T0}` }, { label: '哥哥', zhuyin: `ㄍㄜ ㄍㄜ${T0}` }],
    ]) {
      const g = makeGame({ entries: [one, two], totalBlocks: 2, fallMs: 12000, spawnMs: 10 }).game;
      g.step(20);
      assert.equal(falling(g).length, 2);
      const short = one.zhuyin;
      assert.deepEqual(typeAll(g, short.slice(0, -1)), []);
      assert.equal(g.getState().bufferStatus, 'partial');
      const evs = g.press(T0);
      assert.deepEqual(types(evs), ['fly'], one.label);
      assert.equal(evs[0].block.label, one.label);
      assert.equal(g.getState().buffer, '');
      // 另一個詞還是可以用兩種打法打完
      const base = short.slice(0, -1);
      assert.deepEqual(types(typeAll(g, `${base}${base}${T0}`)), ['fly', 'win'], two.label);
    }
    // 雙音節詞也可以照 ˙ 先打的方式打（ㄇㄚ˙ㄇㄚ），只是 嗎 不在場時才不會被搶走
    const g = makeGame({ entries: [{ label: '媽媽', zhuyin: `ㄇㄚ ㄇㄚ${T0}` }] }).game;
    assert.deepEqual(types(typeAll(g, `ㄇㄚ${T0}ㄇㄚ`)), ['fly']);
  });

  test('輸入正規化後是另一個答案的開頭時還是要等（˙ㄉㄜ 和 ㄉㄜ˙ㄇㄚ）', () => {
    const g = makeGame({ entries: [{ zhuyin: `ㄉㄜ${T0}` }, { zhuyin: `ㄉㄜ${T0} ㄇㄚ` }], totalBlocks: 2, fallMs: 12000, spawnMs: 10 }).game;
    g.step(20);
    assert.deepEqual(typeAll(g, `${T0}ㄉㄜ`), []);
    assert.equal(g.getState().bufferStatus, 'pending');
    let evs = g.confirm();
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.answer, `ㄉㄜ${T0}`);
    // 繼續打就是較長的那個（˙ㄉㄜㄇㄚ 是 ㄉㄜ˙ㄇㄚ 的另一種打法）
    const h = makeGame({ entries: [{ zhuyin: `ㄉㄜ${T0}` }, { zhuyin: `ㄉㄜ${T0} ㄇㄚ` }], totalBlocks: 2, fallMs: 12000, spawnMs: 10 }).game;
    h.step(20);
    evs = typeAll(h, `${T0}ㄉㄜㄇㄚ`);
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].block.answer, `ㄉㄜ${T0}ㄇㄚ`);
  });

  test('一聲 ˉ 後面緊接 ˙ 的詞語（媽媽=ㄇㄚˉ˙ㄇㄚ）照一般打法 ㄇㄚㄇㄚ˙ 就能打對', () => {
    const { entries, warnings } = parseWordList(`媽媽=ㄇㄚ\u02C9${T0}ㄇㄚ`);
    assert.deepEqual(warnings, []);
    const g = makeGame({ entries }).game;
    assert.equal(g.getState().blocks[0].answer, `ㄇㄚㄇㄚ${T0}`);
    assert.deepEqual(types(typeAll(g, `ㄇㄚㄇㄚ${T0}`)), ['fly']);
    assert.equal(g.getState().stats.correct, 1);
  });

  test('沒有空格的 媽媽=ㄇㄚ˙ㄇㄚ：ㄇㄚㄇㄚ˙ 和 ㄇㄚ˙ㄇㄚ 兩種打法都能打對', () => {
    const { entries } = parseWordList(`媽媽=ㄇㄚ${T0}ㄇㄚ`);
    for (const typed of [`ㄇㄚㄇㄚ${T0}`, `ㄇㄚ${T0}ㄇㄚ`]) {
      const g = makeGame({ entries, totalBlocks: 1 }).game;
      assert.equal(g.getState().blocks[0].zhuyin, `ㄇㄚ ㄇㄚ${T0}`);
      const evs = typeAll(g, typed);
      assert.deepEqual(types(evs), ['fly', 'win'], typed);
      assert.equal(g.getState().stats.wrongPresses, 0, typed);
    }
  });

  test('確定：輸入還不完整時搖一下（wrong/incomplete），不清掉', () => {
    const { game } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }] });
    game.press('ㄇ');
    const evs = game.confirm();
    assert.deepEqual(types(evs), ['wrong']);
    assert.equal(evs[0].reason, 'incomplete');
    assert.equal(game.getState().buffer, 'ㄇ');
    assert.deepEqual(makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }] }).game.confirm(), []);
  });

  test('同一個答案有好幾個方塊：先移除最低的那個', () => {
    const { game } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 3, fallMs: 12000, spawnMs: 3000 });
    game.step(6000);
    assert.equal(falling(game).length, 3);
    const evs = typeAll(game, 'ㄇㄠ');
    assert.equal(evs[0].block.id, 1);
    assert.deepEqual(falling(game).map((b) => b.id), [2, 3]);
  });

  test('「最低」是指最靠近落地的方塊（考慮下面已經疊了多少）', () => {
    // 第 0 欄先疊 3 個；第 4 個方塊出現在第 1 欄（比較低），第 5 個出現在第 0 欄（比較高但比較接近落地）
    const { game } = makeGame({
      entries: [{ zhuyin: 'ㄇㄠ' }],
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
    const { game } = makeGame({ entries: [{ zhuyin: `ㄋㄧ${T3} ㄏㄠ${T3}` }] });
    assert.deepEqual(types(typeAll(game, 'ㄋㄧㄏ')), ['wrong']);
    game.clear();
    assert.deepEqual(types(typeAll(game, `ㄋㄧ${T3}ㄏㄠ${T3}`)), ['fly']);
  });

  test('不需要聲調：ˊˇˋ˙ 比對時都忽略', () => {
    const a = makeGame({ entries: [{ zhuyin: `ㄋㄧ${T3} ㄏㄠ${T3}` }], requireTones: false }).game;
    assert.deepEqual(types(typeAll(a, 'ㄋㄧㄏㄠ')), ['fly']);
    const b = makeGame({ entries: [{ zhuyin: `ㄋㄧ${T3} ㄏㄠ${T3}` }], requireTones: false }).game;
    assert.deepEqual(types(typeAll(b, `ㄋㄧ${T2}ㄏㄠ`)), ['fly']);
    assert.equal(b.getState().requireTones, false);
  });

  test('輕聲先打或後打都可以', () => {
    const a = makeGame({ entries: [{ zhuyin: `ㄏㄠ${T3} ${T0}ㄉㄜ` }] }).game;
    assert.deepEqual(types(typeAll(a, `ㄏㄠ${T3}${T0}ㄉㄜ`)), ['fly']);
    const b = makeGame({ entries: [{ zhuyin: `ㄏㄠ${T3} ${T0}ㄉㄜ` }] }).game;
    assert.deepEqual(types(typeAll(b, `ㄏㄠ${T3}ㄉㄜ${T0}`)), ['fly']);
  });

  test('一聲鍵：接受（顯示在輸入裡）但不影響比對', () => {
    const { game } = makeGame({ entries: [{ zhuyin: 'ㄇㄚ ㄇㄚ' }] });
    typeAll(game, 'ㄇㄚ');
    assert.deepEqual(game.press(T1), []);
    assert.equal(game.getState().buffer, `ㄇㄚ${T1}`);
    assert.equal(game.getState().bufferStatus, 'partial');
    assert.deepEqual(types(typeAll(game, 'ㄇㄚ')), ['fly']);
  });

  test('輸入是空的時候一聲 ˉ 不收：方塊飛走後才補按的一聲不會留在下一個詞前面', () => {
    const { game } = makeGame({ entries: [{ zhuyin: `ㄒㄧㄠ${T3} ㄇㄠ` }, { zhuyin: `ㄋㄧ${T3} ㄏㄠ${T3}` }], totalBlocks: 4, spawnMs: 100 });
    game.step(300);
    assert.deepEqual(game.press(T1), []);
    assert.equal(game.getState().buffer, '');
    assert.equal(game.getState().bufferStatus, 'empty');
    assert.deepEqual(types(typeAll(game, `ㄒㄧㄠ${T3}ㄇㄠ`)), ['fly']);
    game.press(T1); // IME 習慣：一聲的音節後面按空白鍵
    assert.equal(game.getState().buffer, '');
    typeAll(game, 'ㄋㄧ');
    assert.equal(game.getState().buffer, 'ㄋㄧ');
    assert.equal(game.getState().bufferStatus, 'partial');
    // 中間的一聲還是照樣收（顯示在輸入裡）
    game.press(T1);
    assert.equal(game.getState().buffer, `ㄋㄧ${T1}`);
  });

  test('不需要聲調時，空的輸入不收聲調：ㄋㄧˇㄏㄠˇ 在 ㄠ 飛走後補打的 ˇ 不會留下來', () => {
    const { game } = makeGame({ entries: [{ zhuyin: `ㄋㄧ${T3} ㄏㄠ${T3}` }], totalBlocks: 3, spawnMs: 100, requireTones: false });
    game.step(300);
    assert.deepEqual(types(typeAll(game, `ㄋㄧ${T3}ㄏㄠ`)), ['fly']);
    for (const t of [T3, T2, T4, T0, T1]) {
      assert.deepEqual(game.press(t), []);
      assert.equal(game.getState().buffer, '', `tone ${t}`);
    }
    typeAll(game, `ㄋ`);
    game.press(T3); // 打到一半的聲調照樣顯示（比對時忽略）
    assert.equal(game.getState().buffer, `ㄋ${T3}`);
    assert.equal(game.getState().bufferStatus, 'partial');
    // 需要聲調時，空的輸入打 ˙ 還是收（輕聲可以先打）
    const { game: g2 } = makeGame({ entries: [{ zhuyin: `ㄉㄜ${T0}` }] });
    g2.press(T0);
    assert.equal(g2.getState().buffer, T0);
    assert.equal(g2.getState().bufferStatus, 'partial');
  });

  test('相似字元也接受；不是注音的字元忽略', () => {
    const { game } = makeGame({ entries: [{ zhuyin: 'ㄧㄚ' + T2 }] });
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
    const { game } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }] });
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

  test('超過 24 個符號的長詞語也打得完（中華人民共和國，25 個符號）', () => {
    const zhuyin = `ㄓㄨㄥ ㄏㄨㄚ${T2} ㄖㄣ${T2} ㄇㄧㄣ${T2} ㄍㄨㄥ${T4} ㄏㄜ${T2} ㄍㄨㄛ${T2}`;
    const { entries, errors } = parseWordList(`中華人民共和國=${zhuyin}`);
    assert.deepEqual(errors, []);
    const answer = entries[0].key;
    assert.equal(Array.from(answer).length, 25);
    // 每個一聲音節後面都按一聲鍵也沒關係
    const typed = `ㄓㄨㄥ${T1}ㄏㄨㄚ${T2}ㄖㄣ${T2}ㄇㄧㄣ${T2}ㄍㄨㄥ${T4}ㄏㄜ${T2}ㄍㄨㄛ${T2}`;
    for (const text of [answer, typed]) {
      const { game } = makeGame({ entries });
      assert.equal(game.getState().bufferLimit, 25 + BUFFER_SLACK);
      const evs = typeAll(game, text);
      assert.deepEqual(types(evs), ['fly'], text);
      assert.equal(game.getState().stats.correct, 1);
    }
    // 打錯幾個再用 ⌫ 修改也還在上限內
    const { game } = makeGame({ entries });
    typeAll(game, answer.slice(0, -1));
    typeAll(game, 'ㄅㄅㄅ');
    for (let i = 0; i < 3; i += 1) game.backspace();
    assert.deepEqual(types(game.press(answer.slice(-1))), ['fly']);
    // 不需要聲調時，玩家照樣打聲調也放得下
    const loose = makeGame({ entries, requireTones: false }).game;
    assert.equal(loose.getState().bufferLimit, 25 + BUFFER_SLACK);
    assert.deepEqual(types(typeAll(loose, answer)), ['fly']);
  });

  test('目標方塊落地鎖住後，原本的輸入變成不符合（不送事件）', () => {
    const { game } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 2, fallMs: 1000, spawnMs: 5000 });
    game.press('ㄇ');
    assert.equal(game.getState().bufferStatus, 'partial');
    const evs = game.step(1000);
    assert.deepEqual(types(evs), ['land']);
    assert.equal(game.getState().bufferStatus, 'wrong');
  });
});

describe('暫停', () => {
  test('暫停時時間不走、輸入不算；繼續後恢復', () => {
    const { game, events } = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }], totalBlocks: 3 });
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
    const { game } = makeGame({ entries: [{ label: '貓', zhuyin: 'ㄇㄠ' }] });
    const s = game.getState();
    s.blocks[0].y = 99;
    s.heights[0] = 99;
    s.blocks[0].syllables.push('x');
    const t = game.getState();
    assert.equal(t.blocks[0].y, 0);
    assert.equal(t.heights[0], 0);
    assert.deepEqual(t.blocks[0].syllables, ['ㄇㄠ']);
    assert.equal(t.blocks[0].label, '貓');
    assert.equal(t.blocks[0].zhuyin, 'ㄇㄠ');
    assert.equal(COLS, 4);
  });

  test('每一局互相獨立', () => {
    const a = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }] }).game;
    typeAll(a, 'ㄇㄠ');
    a.step(10000);
    const b = makeGame({ entries: [{ zhuyin: 'ㄇㄠ' }] }).game;
    const s = b.getState();
    assert.equal(s.stats.correct, 0);
    assert.equal(s.time, 0);
    assert.equal(s.blocks.length, 1);
  });
});
