/**
 * 注音方塊雨的遊戲狀態機。純邏輯，不碰 DOM。
 * 時間只由 step(dtMs) 推進、亂數由 config.rng 注入，所以同樣的輸入一定得到同樣的結果。
 *
 * 座標：4 欄 × 6 列；方塊的 y 是方塊上緣所在的列（0 = 最上面，可以是小數），
 * 新方塊在 y = 0 出現，空欄從上到下（y 0 → 5）剛好花「落下時間」。
 * 例外：每一欄都疊到 5 個時，新方塊從方塊區上面（y = -1）滑進最上面一列，玩家還有一列的時間可以選。
 */

export const COLS = 4;
export const ROWS = 6;
/** 落下時間（空欄從頂到底）的範圍，單位秒；出現間隔是落下時間的一半。 */
export const FALL_SECONDS = Object.freeze({ min: 3, max: 30, step: 0.5, default: 12 });
/** 新方塊只會出現在最上面兩列沒有落下中方塊的欄。 */
export const SPAWN_CLEAR_ROWS = 2;
/**
 * 已經疊到這麼高的欄，在 y = 0 出現的新方塊會馬上落地鎖住，玩家根本來不及選。
 * 所以只要還有別的欄沒疊到這麼高，就不選它；那些欄暫時不能出現時就等。
 * 每一欄都疊到這麼高時才會選它，而且方塊從上面一列（y = -1）滑進來，沒選對就輸。
 */
export const FULL_SPAWN_HEIGHT = ROWS - 1;
export const MIN_TOTAL = 1;
export const MAX_TOTAL = 99;
const SUBSTEP_MS = 50;
const LAND_EPSILON = 1e-9;

export function defaultTotal(entryCount) {
  return Math.min(MAX_TOTAL, Math.max(10, entryCount * 2));
}

/** 落下時間（秒）：限制在 3–30 之間、取到 0.5 秒；不是數字時回傳 null。 */
export function clampFallSeconds(value) {
  if (value === null || value === undefined || typeof value === 'boolean' || String(value).trim() === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const snapped = Math.round(n / FALL_SECONDS.step) * FALL_SECONDS.step;
  return Math.min(FALL_SECONDS.max, Math.max(FALL_SECONDS.min, snapped));
}

export function shuffle(list, rng) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.min(i, Math.floor(rng() * (i + 1)));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * 方塊順序：每一輪都是全部的注音重新洗牌，輪流接下去，所以每組注音出現的次數最多差 1。
 * 輪與輪的交界如果剛好同一組連續出現，就和這一輪的另一組交換。
 */
export function buildSequence(entryCount, total, rng) {
  const seq = [];
  const indexes = Array.from({ length: entryCount }, (_, i) => i);
  while (seq.length < total) {
    const round = shuffle(indexes, rng);
    if (entryCount > 1 && seq.length > 0 && round[0] === seq[seq.length - 1]) {
      const j = 1 + Math.min(entryCount - 2, Math.floor(rng() * (entryCount - 1)));
      [round[0], round[j]] = [round[j], round[0]];
    }
    seq.push(...round);
  }
  return seq.slice(0, total);
}

function positive(n) {
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * 建立一局遊戲。
 * config: { entries: [{ zhuyin: 'ㄋㄧˇ ㄏㄠˇ', accepts: ['你好'] }]（一組注音一種方塊；accepts 是選了算對的選項）,
 *           options: ['你好', '火車', …]（選擇區的按鈕）, shuffleOptions?: boolean（每局打亂選項順序）,
 *           totalBlocks?, fallMs?（空欄從頂到底的時間，預設 12 秒）, spawnMs?（出現間隔，預設落下時間的一半）,
 *           rng?: () => number, onEvent?: (event) => void }
 * 每個動作都回傳這次產生的事件陣列，同時也會依序呼叫 onEvent。
 * 事件種類：spawn、fly、land、wrong、win、lose、pause、resume。
 */
export function createGame(config = {}) {
  const rawEntries = Array.isArray(config.entries) ? config.entries : [];
  if (rawEntries.length === 0) throw new Error('createGame: 至少需要一組注音');
  const options = [...new Set((Array.isArray(config.options) ? config.options : []).map((o) => String(o ?? '')).filter(Boolean))];
  if (options.length === 0) throw new Error('createGame: 至少需要一個選項');
  const optionSet = new Set(options);
  const rng = typeof config.rng === 'function' ? config.rng : Math.random;
  const onEvent = typeof config.onEvent === 'function' ? config.onEvent : null;
  const fallMs = positive(config.fallMs) ?? FALL_SECONDS.default * 1000;
  const spawnMs = positive(config.spawnMs) ?? fallMs / 2;
  const requested = Math.round(Number(config.totalBlocks));
  const total = Number.isFinite(requested) && requested >= MIN_TOTAL
    ? Math.min(MAX_TOTAL, requested)
    : defaultTotal(rawEntries.length);

  const entries = rawEntries.map((e, index) => {
    const zhuyin = String(e?.zhuyin ?? '').trim();
    if (!zhuyin) throw new Error(`createGame: 第 ${index + 1} 組沒有注音`);
    const accepts = [...new Set((Array.isArray(e.accepts) ? e.accepts : []).map(String))];
    if (accepts.length === 0) throw new Error(`createGame: 「${zhuyin}」沒有對應的選項`);
    const unknown = accepts.find((a) => !optionSet.has(a));
    if (unknown !== undefined) throw new Error(`createGame: 「${zhuyin}」的答案「${unknown}」不在選項裡`);
    return { index, zhuyin, accepts, acceptSet: new Set(accepts) };
  });
  const sequence = buildSequence(entries.length, total, rng);
  const optionOrder = config.shuffleOptions ? shuffle(options, rng) : options.slice();

  let phase = 'playing';
  let time = 0;
  let nextId = 1;
  let spawned = 0;
  let correct = 0;
  let missed = 0;
  let wrong = 0;
  let spawnTimer = 0;
  const blocks = [];
  const heights = Array(COLS).fill(0);

  const falling = () => blocks.filter((b) => b.state === 'falling');
  const landingY = (b) => ROWS - 1 - heights[b.col];

  function snapshot(b) {
    const e = entries[b.entryIndex];
    return {
      id: b.id,
      entryIndex: b.entryIndex,
      /** 方塊上顯示的注音（教育部寫法，音節之間空格）。 */
      zhuyin: e.zhuyin,
      /** 選了算對的選項。 */
      accepts: e.accepts.slice(),
      col: b.col,
      y: b.y,
      row: b.row,
      state: b.state,
    };
  }

  function stats() {
    const fallingCount = falling().length;
    const answered = correct + missed + wrong;
    return {
      total,
      spawned,
      falling: fallingCount,
      remaining: total - spawned + fallingCount,
      correct,
      missed,
      wrong,
      /** 正確率：答對 ÷（答對 + 漏掉 + 選錯），四捨五入到整數 %。 */
      accuracy: answered > 0 ? Math.round((100 * correct) / answered) : 0,
    };
  }

  function emit(events, event) {
    const full = { ...event, time };
    events.push(full);
    if (onEvent) onEvent(full);
  }

  function trySpawn(events) {
    const hasRoom = (col) => heights[col] < FULL_SPAWN_HEIGHT;
    const anyRoom = heights.some((h) => h < FULL_SPAWN_HEIGHT);
    const open = [];
    for (let col = 0; col < COLS; col += 1) {
      if (anyRoom && !hasRoom(col)) continue;
      if (!blocks.some((b) => b.state === 'falling' && b.col === col && b.y < SPAWN_CLEAR_ROWS)) open.push(col);
    }
    if (open.length === 0) return false;
    const col = open[Math.min(open.length - 1, Math.floor(rng() * open.length))];
    const startY = Math.min(0, landingY({ col }) - 1);
    const block = { id: nextId, entryIndex: sequence[spawned], col, y: startY, startY, row: null, state: 'falling', spawnedAt: time };
    nextId += 1;
    spawned += 1;
    blocks.push(block);
    emit(events, { type: 'spawn', block: snapshot(block) });
    return true;
  }

  function checkWin(events) {
    if (phase === 'playing' && spawned === total && falling().length === 0) {
      phase = 'won';
      emit(events, { type: 'win', stats: stats() });
    }
  }

  function advance(dt, events) {
    time += dt;
    // 由下往上處理，上面的方塊才會看到下面剛鎖住的高度。
    // y 由經過的時間直接算出來（不是一點一點累加），整數毫秒時不會有浮點誤差。
    for (const b of falling().sort((a, c) => c.y - a.y)) {
      const land = landingY(b);
      b.y = Math.min(b.startY + ((time - b.spawnedAt) * (ROWS - 1)) / fallMs, land);
      if (b.y >= land - LAND_EPSILON) {
        b.y = land;
        b.row = land;
        b.state = 'locked';
        heights[b.col] += 1;
        missed += 1;
        emit(events, { type: 'land', block: snapshot(b), height: heights[b.col] });
        if (heights[b.col] >= ROWS) {
          phase = 'lost';
          emit(events, { type: 'lose', col: b.col, stats: stats() });
          return;
        }
      }
    }
    spawnTimer -= dt;
    while (spawnTimer <= 0 && spawned < total) {
      if (!trySpawn(events)) {
        spawnTimer = 0; // 沒有可以出現的欄：等到有為止
        break;
      }
      spawnTimer += spawnMs;
    }
    checkWin(events);
  }

  /** 最靠近落地的那一個（同距離時取比較低的、再取比較早出現的）。 */
  function pickLowest(list) {
    return list
      .slice()
      .sort((a, b) => (landingY(a) - a.y) - (landingY(b) - b.y) || b.y - a.y || a.id - b.id)[0];
  }

  // 第一個方塊立刻出現。
  {
    const events = [];
    trySpawn(events);
    spawnTimer = spawnMs;
  }

  return {
    step(dtMs) {
      const events = [];
      if (phase !== 'playing' || !(dtMs > 0)) return events;
      let remaining = dtMs;
      while (remaining > 1e-9 && phase === 'playing') {
        const d = Math.min(remaining, SUBSTEP_MS);
        advance(d, events);
        remaining -= d;
      }
      return events;
    },

    /**
     * 選一個選項：對到某個落下中（還沒鎖住）的方塊時，最靠近落地的那個飛走、答對 +1（fly 事件）；
     * 都對不到時選錯 +1（wrong 事件），沒有別的處罰。不是選項的文字不算。
     */
    choose(option) {
      const events = [];
      if (phase !== 'playing') return events;
      const text = String(option ?? '');
      if (!optionSet.has(text)) return events;
      const targets = falling().filter((b) => entries[b.entryIndex].acceptSet.has(text));
      if (targets.length === 0) {
        wrong += 1;
        emit(events, { type: 'wrong', option: text });
        return events;
      }
      const block = pickLowest(targets);
      blocks.splice(blocks.indexOf(block), 1);
      correct += 1;
      emit(events, { type: 'fly', block: snapshot(block), option: text });
      checkWin(events);
      return events;
    },

    pause() {
      const events = [];
      if (phase === 'playing') {
        phase = 'paused';
        emit(events, { type: 'pause' });
      }
      return events;
    },

    resume() {
      const events = [];
      if (phase === 'paused') {
        phase = 'playing';
        emit(events, { type: 'resume' });
      }
      return events;
    },

    getState() {
      return {
        phase,
        time,
        cols: COLS,
        rows: ROWS,
        timing: { fallMs, spawnMs },
        /** 選擇區的按鈕，照畫面上的順序（每局打亂時已經打亂）。 */
        options: optionOrder.slice(),
        blocks: blocks.map(snapshot),
        heights: heights.slice(),
        nextSpawnIn: spawned < total ? Math.max(0, spawnTimer) : null,
        sequence: sequence.slice(),
        stats: stats(),
      };
    },
  };
}
