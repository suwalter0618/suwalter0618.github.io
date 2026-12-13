import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  COLS,
  FALL_SECONDS,
  FULL_SPAWN_HEIGHT,
  ROWS,
  buildSequence,
  clampFallSeconds,
  createGame,
  defaultTotal,
} from '../src/game.js';
import { mulberry32 } from '../src/rng.js';

/** 一組注音和選了算對的選項。 */
const E = (zhuyin, ...accepts) => ({ zhuyin, accepts });
const CAT = E('ㄇㄠ', '貓');
const DOG = E('ㄍㄡˇ', '狗');
const PIG = E('ㄓㄨ', '豬');

/** 沒有指定 options 時，選項就是每組注音的答案（不重複）。 */
function makeGame(config = {}) {
  const events = [];
  const entries = config.entries ?? [CAT];
  const options = config.options ?? [...new Set(entries.flatMap((e) => e.accepts))];
  const game = createGame({ rng: mulberry32(1), onEvent: (e) => events.push(e), ...config, entries, options });
  return { game, events };
}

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
    const { game, events } = makeGame({ totalBlocks: 3 });
    assert.deepEqual(types(events), ['spawn']);
    const s = game.getState();
    assert.equal(s.phase, 'playing');
    assert.equal(s.blocks.length, 1);
    assert.equal(s.blocks[0].y, 0);
    assert.equal(s.blocks[0].state, 'falling');
    assert.equal(s.blocks[0].zhuyin, 'ㄇㄠ');
    assert.deepEqual(s.blocks[0].accepts, ['貓']);
    assert.equal(s.stats.spawned, 1);
    assert.equal(s.stats.remaining, 3);
    assert.equal(s.cols, 4);
    assert.equal(s.rows, 6);
  });

  test('落下時間：預設 12 秒，出現間隔是落下時間的一半', () => {
    assert.deepEqual(FALL_SECONDS, { min: 3, max: 30, step: 0.5, default: 12 });
    assert.deepEqual(makeGame().game.getState().timing, { fallMs: 12000, spawnMs: 6000 });
    assert.deepEqual(makeGame({ fallMs: 7500 }).game.getState().timing, { fallMs: 7500, spawnMs: 3750 });
    assert.deepEqual(makeGame({ fallMs: 0 }).game.getState().timing, { fallMs: 12000, spawnMs: 6000 });
  });

  for (const seconds of [3, 7.5, 12, 30]) {
    const fallMs = seconds * 1000;
    const spawnMs = fallMs / 2;
    test(`落下時間 ${seconds} 秒：出現間隔 ${spawnMs}ms`, () => {
      const { game } = makeGame({ totalBlocks: 5, fallMs });
      game.step(spawnMs - 50);
      assert.equal(game.getState().stats.spawned, 1);
      game.step(50);
      assert.equal(game.getState().stats.spawned, 2);
      game.step(spawnMs);
      assert.equal(game.getState().stats.spawned, 3);
    });

    test(`落下時間 ${seconds} 秒：空欄從頂到底剛好 ${fallMs}ms`, () => {
      const { game, events } = makeGame({ totalBlocks: 1, fallMs });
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

  test('clampFallSeconds：限制在 3–30 秒、取到 0.5 秒；不是數字時是 null', () => {
    const cases = [[3, 3], [2, 3], [31, 30], [12.3, 12.5], [12.2, 12], [12.25, 12.5], ['7.5', 7.5], [-5, 3]];
    for (const [input, expected] of cases) assert.equal(clampFallSeconds(input), expected, String(input));
    for (const bad of ['', 'abc', null, undefined, true, NaN, Infinity, {}]) assert.equal(clampFallSeconds(bad), null, String(bad));
  });

  test('出現的欄只會選最上面兩列沒有落下中方塊的欄；都沒有就等', () => {
    const { game, events } = makeGame({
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
    const { game, events } = makeGame({ totalBlocks: 40, fallMs: 1000, spawnMs: 600, rng: () => 0.999 });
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
    // 每個方塊（包括讓人輸的最後那一個）都至少在畫面上落下了一列的時間，來得及選
    const lifetimes = new Map();
    for (const e of events) {
      if (e.type === 'spawn') lifetimes.set(e.block.id, -e.time);
      if (e.type === 'land') lifetimes.set(e.block.id, lifetimes.get(e.block.id) + e.time);
    }
    const short = [...lifetimes].filter(([, ms]) => ms < 1000 / (ROWS - 1) - 1);
    assert.deepEqual(short, []);
    assert.equal(lifetimes.get(lastSpawn.block.id), 1000 / (ROWS - 1));
  });

  test('每一欄都疊到 5 個時，從上面滑進來的方塊選對就不會輸', () => {
    const { game } = makeGame({ totalBlocks: 22, fallMs: 1000, spawnMs: 600, rng: () => 0 });
    assert.ok(stepUntil(game, (s) => s.heights.every((h) => h === FULL_SPAWN_HEIGHT) && s.blocks.some((b) => b.state === 'falling')));
    const [top] = falling(game);
    assert.ok(top.y < 0, `y ${top.y}`);
    assert.deepEqual(types(game.choose('貓')), ['fly']);
    assert.equal(game.getState().phase, 'playing');
    assert.ok(stepUntil(game, (s) => s.phase !== 'playing'));
    assert.equal(game.getState().phase, 'lost');
    assert.equal(game.getState().stats.correct, 1);
  });

  test('有空間的欄暫時不能出現時，寧可等也不放進疊到 5 個的欄', () => {
    const { game, events } = makeGame({ totalBlocks: 40, fallMs: 1000, spawnMs: 600, rng: () => 0 });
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

  test('欄位與選項順序隨機但可重現：同一個 seed 得到一樣的結果', () => {
    const run = (seed) => {
      const { game, events } = makeGame({ entries: [CAT, DOG, PIG], totalBlocks: 12, fallMs: 5000, shuffleOptions: true, rng: mulberry32(seed) });
      for (let i = 0; i < 400; i += 1) game.step(97);
      return JSON.stringify({ state: game.getState(), events });
    };
    assert.equal(run(42), run(42));
    assert.notEqual(run(42), run(43));
  });

  test('一次很大的 dt 會切成小步驟，結果和逐步推進一樣', () => {
    const config = { entries: [CAT, DOG], totalBlocks: 8, fallMs: 5000 };
    const a = makeGame({ ...config, rng: mulberry32(9) }).game;
    const b = makeGame({ ...config, rng: mulberry32(9) }).game;
    a.step(30000);
    for (let i = 0; i < 600; i += 1) b.step(50);
    assert.deepEqual(a.getState(), b.getState());
  });

  test('方塊順序：每一輪都把所有的注音洗牌一次，次數平均', () => {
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

  test('方塊總數預設 max(10, 注音組數×2)，最多 99', () => {
    assert.equal(defaultTotal(1), 10);
    assert.equal(defaultTotal(5), 10);
    assert.equal(defaultTotal(7), 14);
    assert.equal(defaultTotal(80), 99);
    assert.equal(makeGame().game.getState().stats.total, 10);
    assert.equal(makeGame({ totalBlocks: 500 }).game.getState().stats.total, 99);
    assert.equal(makeGame({ totalBlocks: 1 }).game.getState().stats.total, 1);
  });

  test('資料不合理時 createGame 丟出錯誤', () => {
    assert.throws(() => createGame({ entries: [], options: ['貓'] }), /至少需要一組注音/);
    assert.throws(() => createGame({ entries: [CAT], options: [] }), /至少需要一個選項/);
    assert.throws(() => createGame({ entries: [E('ㄇㄠ')], options: ['貓'] }), /沒有對應的選項/);
    assert.throws(() => createGame({ entries: [E('  ', '貓')], options: ['貓'] }), /沒有注音/);
    assert.throws(() => createGame({ entries: [CAT], options: ['狗'] }), /「貓」不在選項裡/);
  });
});

describe('選項順序', () => {
  const options = ['你好', '火車', '蘋果', '小貓', '大象', '汽車'];
  const entries = [E('ㄋㄧˇ ㄏㄠˇ', '你好')];

  test('固定：照選擇區的順序；一樣的選項只留一個', () => {
    assert.deepEqual(makeGame({ entries, options }).game.getState().options, options);
    assert.deepEqual(makeGame({ entries, options: ['你好', '火車', '你好'] }).game.getState().options, ['你好', '火車']);
  });

  test('每局打亂：同樣的選項換個順序（由 rng 決定，可以重現）', () => {
    const orders = new Set();
    for (let seed = 1; seed <= 20; seed += 1) {
      const order = makeGame({ entries, options, shuffleOptions: true, rng: mulberry32(seed) }).game.getState().options;
      assert.deepEqual(order.slice().sort(), options.slice().sort());
      orders.add(order.join());
    }
    assert.ok(orders.size > 10, `only ${orders.size} different orders`);
    const a = makeGame({ entries, options, shuffleOptions: true, rng: mulberry32(5) }).game.getState().options;
    const b = makeGame({ entries, options, shuffleOptions: true, rng: mulberry32(5) }).game.getState().options;
    assert.deepEqual(a, b);
  });
});

describe('落地與輸贏', () => {
  test('落在同一欄的方塊往上疊，疊到 6 個立刻輸；之後什麼都不會變', () => {
    const { game, events } = makeGame({ totalBlocks: 40, fallMs: 1000, spawnMs: 600, rng: () => 0 });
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
    const before = JSON.stringify(game.getState());
    assert.deepEqual(game.step(5000), []);
    assert.deepEqual(game.choose('貓'), []);
    assert.deepEqual(game.pause(), []);
    assert.equal(JSON.stringify(game.getState()), before);
  });

  test('全部出現完、每個都飛走或鎖住而且沒有輸：贏；正確率 = 答對 ÷（答對 + 漏掉 + 選錯）', () => {
    const { game, events } = makeGame({ entries: [CAT], options: ['貓', '狗'], totalBlocks: 3, fallMs: 2000, spawnMs: 1000 });
    game.choose('貓');
    game.choose('狗');
    assert.ok(stepUntil(game, (s) => s.phase !== 'playing'));
    const s = game.getState();
    assert.equal(s.phase, 'won');
    assert.deepEqual([s.stats.correct, s.stats.missed, s.stats.wrong, s.stats.accuracy], [1, 2, 1, 25]);
    const win = events.find((e) => e.type === 'win');
    assert.deepEqual([win.stats.correct, win.stats.missed, win.stats.wrong, win.stats.accuracy], [1, 2, 1, 25]);
    // 結束後選了也不算
    assert.deepEqual(game.choose('貓'), []);
    assert.equal(game.getState().stats.wrong, 1);
  });

  test('正確率四捨五入到整數 %；還沒有任何結果時是 0', () => {
    const { game } = makeGame({ entries: [CAT], options: ['貓', '狗'], totalBlocks: 3, fallMs: 12000, spawnMs: 1000 });
    assert.equal(game.getState().stats.accuracy, 0);
    game.step(1000);
    game.choose('貓');
    game.choose('貓');
    game.choose('狗');
    assert.deepEqual([game.getState().stats.correct, game.getState().stats.wrong, game.getState().stats.accuracy], [2, 1, 67]);
  });

  test('最後一個方塊選對飛走時，在 choose() 裡就贏', () => {
    const { game } = makeGame({ totalBlocks: 1 });
    assert.deepEqual(types(game.choose('貓')), ['fly', 'win']);
    assert.equal(game.getState().phase, 'won');
    assert.equal(game.getState().stats.accuracy, 100);
  });

  test('剩餘 = 還沒出現 + 正在落下', () => {
    const { game } = makeGame({ totalBlocks: 5, fallMs: 12000, spawnMs: 1000 });
    game.step(2000);
    assert.equal(game.getState().stats.remaining, 5);
    game.choose('貓');
    assert.equal(game.getState().stats.remaining, 4);
    assert.equal(game.getState().stats.spawned, 3);
  });
});

describe('選擇', () => {
  test('選對：方塊立刻飛走（邏輯上馬上移除）、答對 +1，事件帶著方塊和選項', () => {
    const { game } = makeGame({ totalBlocks: 3 });
    const evs = game.choose('貓');
    assert.deepEqual(types(evs), ['fly']);
    assert.equal(evs[0].option, '貓');
    assert.equal(evs[0].block.zhuyin, 'ㄇㄠ');
    const s = game.getState();
    assert.equal(s.blocks.length, 0);
    assert.deepEqual([s.stats.correct, s.stats.wrong], [1, 0]);
  });

  test('選錯（干擾選項、或沒有落下中的方塊）：選錯 +1、送出 wrong 事件，沒有別的處罰', () => {
    const { game } = makeGame({ entries: [CAT], options: ['貓', '狗'], totalBlocks: 3 });
    const evs = game.choose('狗');
    assert.deepEqual(evs.map((e) => [e.type, e.option]), [['wrong', '狗']]);
    let s = game.getState();
    assert.deepEqual([s.stats.correct, s.stats.wrong, s.stats.missed], [0, 1, 0]);
    assert.equal(s.blocks.length, 1);
    // 飛走之後畫面上沒有方塊：選什麼都算選錯
    game.choose('貓');
    assert.deepEqual(types(game.choose('貓')), ['wrong']);
    s = game.getState();
    assert.deepEqual([s.stats.correct, s.stats.wrong], [1, 2]);
  });

  test('不是選項的文字不算（不會選錯 +1）', () => {
    const { game } = makeGame({ entries: [CAT], options: ['貓', '狗'] });
    for (const x of ['豬', '', null, undefined, 3]) assert.deepEqual(game.choose(x), [], String(x));
    assert.equal(game.getState().stats.wrong, 0);
  });

  test('一組注音有好幾個答案（同音字、注音=國字）：選哪一個都算對', () => {
    const { game } = makeGame({ entries: [E('ㄒㄧㄥˊ', '行', '形')], options: ['行', '形', '狗'], totalBlocks: 3, fallMs: 12000, spawnMs: 1000 });
    game.step(1000);
    assert.deepEqual(types(game.choose('形')), ['fly']);
    assert.deepEqual(types(game.choose('行')), ['fly']);
    assert.deepEqual(types(game.choose('狗')), ['wrong']);
  });

  test('同一個選項對到好幾個方塊：最靠近落地的那個飛走', () => {
    const { game } = makeGame({ totalBlocks: 3, fallMs: 12000, spawnMs: 3000 });
    game.step(6000);
    assert.equal(falling(game).length, 3);
    assert.equal(game.choose('貓')[0].block.id, 1);
    assert.deepEqual(falling(game).map((b) => b.id), [2, 3]);
  });

  test('不同的注音對到同一個選項（ㄏㄤˊ 和 ㄒㄧㄥˊ 都可以是 行）：也是最靠近落地的那個', () => {
    const { game } = makeGame({
      entries: [E('ㄒㄧㄥˊ', '行'), E('ㄏㄤˊ', '行', '航')],
      totalBlocks: 2,
      fallMs: 12000,
      spawnMs: 3000,
      rng: () => 0,
    });
    game.step(3000);
    const [first, second] = falling(game);
    assert.ok(first.y > second.y);
    const evs = game.choose('行');
    assert.equal(evs[0].block.id, first.id);
    assert.deepEqual(falling(game).map((b) => b.id), [second.id]);
  });

  test('只對到比較高的方塊時，飛走的是那一個（不是最低的方塊）', () => {
    const { game } = makeGame({ entries: [CAT, DOG], totalBlocks: 2, fallMs: 12000, spawnMs: 3000, rng: () => 0 });
    game.step(3000);
    const [low, high] = falling(game);
    const answer = high.accepts[0];
    assert.notDeepEqual(low.accepts, high.accepts);
    assert.equal(game.choose(answer)[0].block.id, high.id);
    assert.deepEqual(falling(game).map((b) => b.id), [low.id]);
  });

  test('「最低」是指最靠近落地的方塊（考慮下面已經疊了多少）', () => {
    // 第 0 欄先疊 3 個；第 4 個方塊出現在第 1 欄（比較低），第 5 個出現在第 0 欄（比較高但比較接近落地）
    const { game } = makeGame({ totalBlocks: 5, fallMs: 2000, spawnMs: 1000, rng: scripted([0, 0, 0, 0.3, 0]) });
    game.step(4000);
    const s = game.getState();
    assert.deepEqual(s.heights, [3, 0, 0, 0]);
    const [b4, b5] = s.blocks.filter((b) => b.state === 'falling');
    assert.equal(b4.col, 1);
    assert.equal(b5.col, 0);
    assert.ok(b4.y > b5.y, '第 4 個比較低');
    assert.equal(game.choose('貓')[0].block.id, b5.id);
  });

  test('鎖住的方塊永遠對不到：選它的答案算選錯', () => {
    const { game, events } = makeGame({ totalBlocks: 2, fallMs: 1000, spawnMs: 5000 });
    game.step(1000);
    assert.equal(game.getState().blocks[0].state, 'locked');
    assert.ok(events.some((e) => e.type === 'land'));
    assert.deepEqual(types(game.choose('貓')), ['wrong']);
    const s = game.getState();
    assert.deepEqual([s.stats.correct, s.stats.missed, s.stats.wrong], [0, 1, 1]);
    assert.equal(s.blocks[0].state, 'locked');
  });
});

describe('暫停', () => {
  test('暫停時時間不走、選擇不算；繼續後恢復', () => {
    const { game, events } = makeGame({ totalBlocks: 3 });
    game.step(1000);
    const y = game.getState().blocks[0].y;
    assert.deepEqual(types(game.pause()), ['pause']);
    assert.equal(game.getState().phase, 'paused');
    assert.deepEqual(game.step(60000), []);
    assert.deepEqual(game.choose('貓'), []);
    assert.equal(game.getState().stats.correct, 0);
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
    const { game } = makeGame({ entries: [E('ㄏㄤˊ', '行', '航')] });
    const s = game.getState();
    s.blocks[0].y = 99;
    s.heights[0] = 99;
    s.blocks[0].accepts.push('x');
    s.options.push('x');
    s.sequence.push(5);
    const t = game.getState();
    assert.equal(t.blocks[0].y, 0);
    assert.equal(t.heights[0], 0);
    assert.deepEqual(t.blocks[0].accepts, ['行', '航']);
    assert.deepEqual(t.options, ['行', '航']);
    assert.equal(t.sequence.length, 10);
    assert.equal(t.blocks[0].zhuyin, 'ㄏㄤˊ');
  });

  test('每一局互相獨立', () => {
    const a = makeGame().game;
    a.choose('貓');
    a.step(10000);
    const b = makeGame().game;
    const s = b.getState();
    assert.equal(s.stats.correct, 0);
    assert.equal(s.time, 0);
    assert.equal(s.blocks.length, 1);
  });
});
