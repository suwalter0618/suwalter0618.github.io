/**
 * 注音方塊雨的遊戲狀態機。純邏輯，不碰 DOM。
 * 時間只由 step(dtMs) 推進、亂數由 config.rng 注入，所以同樣的輸入一定得到同樣的結果。
 *
 * 座標：4 欄 × 6 列；方塊的 y 是方塊上緣所在的列（0 = 最上面，可以是小數），
 * 新方塊在 y = 0 出現，空欄從上到下（y 0 → 5）剛好花「落下時間」。
 * 例外：每一欄都疊到 5 個時，新方塊從方塊區上面（y = -1）滑進最上面一列，玩家還有一列的時間可以打。
 */
import {
  FIRST_TONE,
  answerVariants,
  compareToAnswer,
  isFirstToneMark,
  isLetter,
  isToneMark,
  mapChars,
  normalizeTyped,
  splitSyllables,
  stripTones,
} from './zhuyin.js';

export const COLS = 4;
export const ROWS = 6;
/** 落下時間（空欄從頂到底）與出現間隔，單位毫秒。 */
export const SPEEDS = Object.freeze({
  slow: Object.freeze({ fallMs: 12000, spawnMs: 6000 }),
  medium: Object.freeze({ fallMs: 8000, spawnMs: 4000 }),
  fast: Object.freeze({ fallMs: 5000, spawnMs: 2500 }),
});
/** 新方塊只會出現在最上面兩列沒有落下中方塊的欄。 */
export const SPAWN_CLEAR_ROWS = 2;
/**
 * 已經疊到這麼高的欄，在 y = 0 出現的新方塊會馬上落地鎖住，玩家根本來不及打。
 * 所以只要還有別的欄沒疊到這麼高，就不選它；那些欄暫時不能出現時就等。
 * 每一欄都疊到這麼高時才會選它，而且方塊從上面一列（y = -1）滑進來，沒打掉就輸。
 */
export const FULL_SPAWN_HEIGHT = ROWS - 1;
/**
 * 輸入長度上限（一聲 ˉ 不算）：至少 BUFFER_LIMIT_MIN，而且比最長的答案多 BUFFER_SLACK，
 * 所以再長的詞語都打得完，還可以多打幾個錯字再用 ⌫ 修改。
 */
export const BUFFER_LIMIT_MIN = 24;
export const BUFFER_SLACK = 8;
export const MIN_TOTAL = 1;
export const MAX_TOTAL = 99;
const SUBSTEP_MS = 50;
const LAND_EPSILON = 1e-9;

export function defaultTotal(entryCount) {
  return Math.min(MAX_TOTAL, Math.max(10, entryCount * 2));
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
 * 方塊順序：每一輪都是全部詞語重新洗牌，輪流接下去，所以每個詞出現的次數最多差 1。
 * 輪與輪的交界如果剛好同一個詞連續出現，就和這一輪的另一個詞交換。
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

/** 輸入裡佔長度的符號數（一聲 ˉ 不算）。 */
function countSymbols(buffer) {
  let n = 0;
  for (const ch of buffer) if (ch !== FIRST_TONE) n += 1;
  return n;
}

function positive(n) {
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * 建立一局遊戲。
 * config: { entries: [{ label?, zhuyin?, syllables? }], totalBlocks?, speed?: 'slow'|'medium'|'fast',
 *           requireTones?: boolean, rng?: () => number, onEvent?: (event) => void,
 *           fallMs?, spawnMs?（覆寫速度，測試用） }
 * 每個動作都回傳這次產生的事件陣列，同時也會依序呼叫 onEvent。
 * 事件種類：spawn、fly、land、wrong、win、lose、pause、resume。
 */
export function createGame(config = {}) {
  const rawEntries = Array.isArray(config.entries) ? config.entries : [];
  if (rawEntries.length === 0) throw new Error('createGame: 至少需要一個詞語');
  const rng = typeof config.rng === 'function' ? config.rng : Math.random;
  const onEvent = typeof config.onEvent === 'function' ? config.onEvent : null;
  const requireTones = config.requireTones !== false;
  const speed = Object.hasOwn(SPEEDS, config.speed) ? config.speed : 'slow';
  const fallMs = positive(config.fallMs) ?? SPEEDS[speed].fallMs;
  const spawnMs = positive(config.spawnMs) ?? SPEEDS[speed].spawnMs;
  const requested = Math.round(Number(config.totalBlocks));
  const total = Number.isFinite(requested) && requested >= MIN_TOTAL
    ? Math.min(MAX_TOTAL, requested)
    : defaultTotal(rawEntries.length);

  const entries = rawEntries.map((e, index) => {
    const syllables = Array.isArray(e.syllables) && e.syllables.length ? e.syllables.slice() : splitSyllables(e.zhuyin ?? '');
    const answer = syllables.join('');
    return {
      index,
      label: e.label ?? '',
      zhuyin: syllables.join(' '),
      syllables,
      answer,
      /** 比對用的標準答案（輕聲在音節後；不需要聲調時拿掉聲調）。 */
      key: requireTones ? answer : stripTones(answer),
      /** 可以接受的打法（輕聲可以先打）。 */
      variants: answerVariants(syllables, requireTones),
    };
  });
  const sequence = buildSequence(entries.length, total, rng);
  // 用含聲調的答案長度：不需要聲調時玩家還是可能打聲調。
  const longest = Math.max(...entries.map((e) => Array.from(e.answer).length));
  const bufferLimit = Math.max(BUFFER_LIMIT_MIN, longest + BUFFER_SLACK);

  let phase = 'playing';
  let time = 0;
  let nextId = 1;
  let spawned = 0;
  let correct = 0;
  let missed = 0;
  let wrongPresses = 0;
  let spawnTimer = 0;
  let buffer = '';
  const blocks = [];
  const heights = Array(COLS).fill(0);

  const falling = () => blocks.filter((b) => b.state === 'falling');
  const landingY = (b) => ROWS - 1 - heights[b.col];

  function snapshot(b) {
    const e = entries[b.entryIndex];
    return {
      id: b.id,
      entryIndex: b.entryIndex,
      label: e.label,
      zhuyin: e.zhuyin,
      syllables: e.syllables.slice(),
      answer: e.answer,
      col: b.col,
      y: b.y,
      row: b.row,
      state: b.state,
    };
  }

  function stats() {
    const fallingCount = falling().length;
    const resolved = correct + missed;
    return {
      total,
      spawned,
      falling: fallingCount,
      remaining: total - spawned + fallingCount,
      correct,
      missed,
      wrongPresses,
      accuracy: resolved > 0 ? Math.round((100 * correct) / resolved) : 0,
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

  /**
   * exact：輸入是這個方塊的一種打法；longer：輸入是某種打法嚴格的開頭（還沒打完，方塊會發亮）。
   * blocking：別的方塊的標準答案以「輸入正規化後的答案」為嚴格開頭，所以完全相同時也要先等。
   * 只看標準答案（輕聲在後），所以 嗎 ㄇㄚ˙ 不會因為 媽媽 也可以打成 ㄇㄚ˙ㄇㄚ 而要等。
   */
  function analyze(key) {
    const exact = [];
    const longer = [];
    const blocking = [];
    if (key) {
      const list = falling();
      for (const b of list) {
        const r = compareToAnswer(key, entries[b.entryIndex].variants);
        if (r === 'exact') exact.push(b);
        else if (r === 'prefix') longer.push(b);
      }
      const meanings = new Set(exact.map((b) => entries[b.entryIndex].key));
      for (const b of list) {
        const answer = entries[b.entryIndex].key;
        if ([...meanings].some((m) => answer.length > m.length && answer.startsWith(m))) blocking.push(b);
      }
    }
    return { exact, longer, blocking };
  }

  /** 完全相同的方塊裡，優先選照標準寫法打的（輕聲在後），再選最低的。 */
  function pickExact(key, exact) {
    const literal = exact.filter((b) => entries[b.entryIndex].key === key);
    return pickLowest(literal.length ? literal : exact);
  }

  /** 最靠近落地的那一個（同距離時取比較低的、再取比較早出現的）。 */
  function pickLowest(list) {
    return list
      .slice()
      .sort((a, b) => (landingY(a) - a.y) - (landingY(b) - b.y) || b.y - a.y || a.id - b.id)[0];
  }

  function flyAway(block, events) {
    blocks.splice(blocks.indexOf(block), 1);
    correct += 1;
    buffer = '';
    emit(events, { type: 'fly', block: snapshot(block) });
    checkWin(events);
  }

  function bufferStatus(key, { exact, longer, blocking }) {
    if (!key) return 'empty';
    if (exact.length) return blocking.length ? 'pending' : 'exact';
    return longer.length ? 'partial' : 'wrong';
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

    press(symbol) {
      const events = [];
      if (phase !== 'playing') return events;
      const raw = String(symbol ?? '');
      const sym = isFirstToneMark(raw) ? FIRST_TONE : mapChars(raw);
      if (sym !== FIRST_TONE && !(sym.length === 1 && (isLetter(sym) || isToneMark(sym)))) return events;
      if (sym === FIRST_TONE) {
        // 一聲：接受但不影響比對、不佔輸入長度；連按好幾下只留一個。
        // 輸入是空的時候不收（例如方塊打完飛走後才補按一聲），不會留在下一個詞的前面。
        if (buffer && !buffer.endsWith(FIRST_TONE)) buffer += sym;
        return events;
      }
      // 不需要聲調時，空的輸入也不收聲調（例如 ㄋㄧˇㄏㄠˇ 在 ㄠ 就飛走了，後面補打的 ˇ）。
      if (!requireTones && !buffer && isToneMark(sym)) return events;
      if (countSymbols(buffer) >= bufferLimit) {
        wrongPresses += 1;
        emit(events, { type: 'wrong', buffer, reason: 'full' });
        return events;
      }
      buffer += sym;
      const key = normalizeTyped(buffer, requireTones);
      if (!key) return events;
      const result = analyze(key);
      if (result.exact.length && !result.blocking.length) {
        flyAway(pickExact(key, result.exact), events);
      } else if (!result.exact.length && !result.longer.length) {
        wrongPresses += 1;
        emit(events, { type: 'wrong', buffer, reason: 'mismatch' });
      }
      return events;
    },

    backspace() {
      if (phase !== 'playing' || !buffer) return [];
      buffer = Array.from(buffer).slice(0, -1).join('');
      return [];
    },

    clear() {
      if (phase !== 'playing') return [];
      buffer = '';
      return [];
    },

    /** 確定：輸入剛好等於某個答案（即使也是別的答案的開頭）就讓它飛走。 */
    confirm() {
      const events = [];
      if (phase !== 'playing') return events;
      const key = normalizeTyped(buffer, requireTones);
      if (!key) return events;
      const result = analyze(key);
      if (result.exact.length) flyAway(pickExact(key, result.exact), events);
      else emit(events, { type: 'wrong', buffer, reason: result.longer.length ? 'incomplete' : 'mismatch' });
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
      const key = normalizeTyped(buffer, requireTones);
      const result = analyze(key);
      const matchIds = new Set([...result.exact, ...result.longer].map((b) => b.id));
      const exactIds = new Set(result.exact.map((b) => b.id));
      return {
        phase,
        time,
        cols: COLS,
        rows: ROWS,
        speed,
        requireTones,
        timing: { fallMs, spawnMs },
        buffer,
        bufferKey: key,
        bufferLimit,
        bufferStatus: bufferStatus(key, result),
        blocks: blocks.map((b) => ({ ...snapshot(b), match: matchIds.has(b.id), exact: exactIds.has(b.id) })),
        heights: heights.slice(),
        nextSpawnIn: spawned < total ? Math.max(0, spawnTimer) : null,
        sequence: sequence.slice(),
        stats: stats(),
      };
    },
  };
}
