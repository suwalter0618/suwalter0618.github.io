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
  moeStyle,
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
 * 輸入長度上限（一聲 ˉ 不算）：至少 BUFFER_LIMIT_MIN，而且比最長的讀音多 BUFFER_SLACK，
 * 所以一定打得完，還可以多打幾個錯字再用 ⌫ 修改。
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
 * 方塊順序：每一輪都是全部的字重新洗牌，輪流接下去，所以每個字出現的次數最多差 1。
 * 輪與輪的交界如果剛好同一個字連續出現，就和這一輪的另一個字交換。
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

const unique = (list) => [...new Set(list)];

/** 標準寫法的讀音（輕聲在後、沒有空格）→ 顯示用的教育部寫法（輕聲在前、音節之間空格）。 */
const display = (answer) => splitSyllables(answer).map(moeStyle).join(' ');

/**
 * 建立一局遊戲。
 * config: { entries: [{ char, readings: ['ㄒㄧㄥˊ', 'ㄏㄤˊ'] }]（第一個讀音是預設讀音，注音提示用），
 *           totalBlocks?, speed?: 'slow'|'medium'|'fast', requireTones?: boolean, rng?: () => number,
 *           onEvent?: (event) => void, fallMs?, spawnMs?（覆寫速度，測試用） }
 * 每個方塊是一個字，打出它任何一個可以接受的讀音就飛走。
 * 每個動作都回傳這次產生的事件陣列，同時也會依序呼叫 onEvent。
 * 事件種類：spawn、fly、land、wrong、win、lose、pause、resume。
 */
export function createGame(config = {}) {
  const rawEntries = Array.isArray(config.entries) ? config.entries : [];
  if (rawEntries.length === 0) throw new Error('createGame: 至少需要一個字');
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
    const char = String(e.char ?? '');
    const list = (Array.isArray(e.readings) ? e.readings : [e.readings])
      .map((r) => splitSyllables(r))
      .filter((syllables) => syllables.length > 0);
    if (list.length === 0) throw new Error(`createGame: 「${char}」沒有讀音`);
    /** 標準寫法的讀音（輕聲在音節後），第一個是預設讀音。 */
    const answers = unique(list.map((syllables) => syllables.join('')));
    /** 比對用的答案（不需要聲調時拿掉聲調）→ 可以接受的打法（輕聲可以先打）。 */
    const variantsByKey = new Map();
    /** 比對用的答案 → 音節分界的位置（每個音節結尾的長度），判斷「打完一個音節之後還有別的音節」用。 */
    const boundariesByKey = new Map();
    for (const syllables of list) {
      const parts = requireTones ? syllables : syllables.map(stripTones);
      const key = parts.join('');
      variantsByKey.set(key, unique([...(variantsByKey.get(key) ?? []), ...answerVariants(syllables, requireTones)]));
      let end = 0;
      boundariesByKey.set(key, new Set(parts.map((p) => (end += p.length))));
    }
    return {
      index,
      char,
      answers,
      readings: answers.map(display),
      keys: [...variantsByKey.keys()],
      variantsByKey,
      boundariesByKey,
      variants: unique([...variantsByKey.values()].flat()),
    };
  });
  const sequence = buildSequence(entries.length, total, rng);
  // 用含聲調的讀音長度：不需要聲調時玩家還是可能打聲調。
  const longest = Math.max(...entries.flatMap((e) => e.answers.map((a) => Array.from(a).length)));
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
  /** 剛剛打完就飛走的方塊（還沒打下一個鍵）：{ entryIndex, key }，見 press() 的「補打」。 */
  let justFlew = null;
  /**
   * 輸入的第一個符號可能是剛飛走的字的補打（啊 ㄚ 飛走後的 ˙、思 ㄙ 飛走後的 ㄞ），
   * 只因為它也是另一個落下中方塊讀音的開頭才收進輸入。之後打錯了，或按確定、一聲時輸入只有它，就當成補打拿掉。
   */
  let leadIsExtra = false;
  const blocks = [];
  const heights = Array(COLS).fill(0);

  const falling = () => blocks.filter((b) => b.state === 'falling');
  const landingY = (b) => ROWS - 1 - heights[b.col];

  function snapshot(b) {
    const e = entries[b.entryIndex];
    return {
      id: b.id,
      entryIndex: b.entryIndex,
      char: e.char,
      /** 可以接受的讀音（顯示用，教育部寫法），第一個是預設讀音。 */
      readings: e.readings.slice(),
      /** 注音提示：預設讀音。 */
      hint: e.readings[0],
      /** 預設讀音的標準寫法（輕聲在後），照著打一定對。 */
      answer: e.answers[0],
      answers: e.answers.slice(),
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
   * exact：輸入是這個方塊某個讀音的一種打法；longer：輸入是某種打法嚴格的開頭（還沒打完，方塊會發亮）。
   * target：完全相同時要飛走的方塊（pickExact）。
   * blocking：和 target 不是同一個字的落下中方塊，有讀音的標準寫法（輕聲在後）以「輸入對到的讀音」為嚴格開頭，
   * 玩家可能還要繼續打它，所以完全相同時也要先等。同一個字的其他讀音（中 ㄓㄨㄥ／ㄓㄨㄥˋ）不算：
   * 繼續打也是讓同一個方塊（最低的那個 中）飛走，所以 中 單獨落下時打 ㄓㄨㄥ 就飛走。
   * closed：輸入最後是聲調（包括一聲 ˉ），這個音節已經打完；只在同一個音節裡變長的讀音
   * （ㄒㄧ → ㄒㄧㄢ、ㄇㄚ → ㄇㄚˊ）就不算 blocking，後面還有別的音節的才算。
   */
  function analyze(key, closed = false) {
    const exact = [];
    const longer = [];
    const blocking = [];
    let target = null;
    if (key) {
      const list = falling();
      for (const b of list) {
        const r = compareToAnswer(key, entries[b.entryIndex].variants);
        if (r === 'exact') exact.push(b);
        else if (r === 'prefix') longer.push(b);
      }
      if (exact.length) {
        target = pickExact(key, exact);
        const meanings = new Set();
        for (const b of exact) {
          for (const [k, variants] of entries[b.entryIndex].variantsByKey) if (variants.includes(key)) meanings.add(k);
        }
        const longerReading = (e, k) => [...meanings].some((m) => k.length > m.length && k.startsWith(m)
          && (!closed || e.boundariesByKey.get(k).has(m.length)));
        for (const b of list) {
          const e = entries[b.entryIndex];
          if (b.entryIndex !== target.entryIndex && e.keys.some((k) => longerReading(e, k))) blocking.push(b);
        }
      }
    }
    return { exact, longer, blocking, target };
  }

  /** 輸入最後是聲調（ˉˊˇˋ˙）：這個音節打完了。 */
  const isClosed = (text) => {
    const last = Array.from(text).pop();
    return last === FIRST_TONE || isToneMark(last ?? '');
  };

  /** 有沒有落下中的方塊，某個讀音的某種打法以 key 開頭（或剛好等於 key）。 */
  const startsReading = (key) => Boolean(key)
    && falling().some((b) => compareToAnswer(key, entries[b.entryIndex].variants) !== 'none');

  /** 輸入只有補打的那個符號（一聲 ˉ 不算）。 */
  const onlyExtraLead = () => leadIsExtra && countSymbols(buffer) === 1;

  /** 完全相同的方塊裡，優先選照標準寫法打的（輕聲在後），再選最低的。 */
  function pickExact(key, exact) {
    const literal = exact.filter((b) => entries[b.entryIndex].keys.includes(key));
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
    justFlew = null;
    leadIsExtra = false;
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
      const flew = justFlew;
      justFlew = null;
      if (sym === FIRST_TONE) {
        // 一聲：不影響比對、不佔輸入長度；連按好幾下只留一個。
        // 輸入是空的時候不收（例如方塊打完飛走後才補按一聲），不會留在下一個字的前面。
        if (!buffer || buffer.endsWith(FIRST_TONE)) return events;
        // 一聲表示這個音節打完了：完全相同而在等（媽 ㄇㄚ 和 麻 ㄇㄚˊ）時，按一聲就選 媽。
        const key = normalizeTyped(buffer + sym, requireTones);
        const result = analyze(key, true);
        if (result.exact.length && !result.blocking.length) {
          flyAway(result.target, events);
        } else if (!result.exact.length && onlyExtraLead()) {
          // 輸入只有補打的符號（啊 ㄚ˙ 之後按一聲）：這個音節是剛飛走的字的，清掉。
          buffer = '';
          leadIsExtra = false;
        } else {
          buffer += sym;
        }
        return events;
      }
      // 不需要聲調時，空的輸入也不收聲調（例如 好 ㄏㄠˇ 在 ㄠ 就飛走了，後面補打的 ˇ）。
      if (!requireTones && !buffer && isToneMark(sym)) return events;
      // 補打：中 ㄓㄨㄥ 單獨落下時打到 ㄓㄨㄥ 就飛走了；要打 ㄓㄨㄥˋ 的人接著打的 ˋ 不算打錯、也不留在輸入。
      // 這個符號如果也是另一個落下中方塊讀音的開頭（啊 ㄚ 飛走後 的 ˙ㄉㄜ 的 ˙、思 ㄙ 飛走後 愛 ㄞˋ 的 ㄞ），
      // 就照常收進輸入（見 leadIsExtra）。
      const extra = !buffer && Boolean(flew) && entries[flew.entryIndex].variants.includes(flew.key + sym);
      if (extra && !startsReading(normalizeTyped(sym, requireTones))) return events;
      if (countSymbols(buffer) >= bufferLimit) {
        wrongPresses += 1;
        emit(events, { type: 'wrong', buffer, reason: 'full' });
        return events;
      }
      buffer += sym;
      if (extra) leadIsExtra = true;
      let key = normalizeTyped(buffer, requireTones);
      if (!key) return events;
      let result = analyze(key, isClosed(buffer));
      if (leadIsExtra && !result.exact.length && !result.longer.length) {
        // 開頭的符號原來是補打的（啊 ㄚ˙ 之後打 他 的 ㄊ）：拿掉它再比一次。
        const rest = Array.from(buffer).slice(1).join('').replace(/^\u02C9+/u, '');
        const restKey = normalizeTyped(rest, requireTones);
        const retry = restKey ? analyze(restKey, isClosed(rest)) : null;
        if (retry && (retry.exact.length || retry.longer.length)) {
          buffer = rest;
          key = restKey;
          result = retry;
          leadIsExtra = false;
        }
      }
      if (result.exact.length && !result.blocking.length) {
        const { target } = result;
        flyAway(target, events);
        justFlew = { entryIndex: target.entryIndex, key };
      } else if (!result.exact.length && !result.longer.length) {
        wrongPresses += 1;
        emit(events, { type: 'wrong', buffer, reason: 'mismatch' });
      }
      return events;
    },

    backspace() {
      if (phase !== 'playing') return [];
      justFlew = null;
      leadIsExtra = false;
      if (buffer) buffer = Array.from(buffer).slice(0, -1).join('');
      return [];
    },

    clear() {
      if (phase !== 'playing') return [];
      justFlew = null;
      leadIsExtra = false;
      buffer = '';
      return [];
    },

    /**
     * 確定：輸入剛好等於某個讀音（即使也是別的讀音的開頭）就讓它飛走。
     * 輸入只有補打的符號（啊 ㄚ˙ 之後按確定）時清掉，不算錯。
     */
    confirm() {
      const events = [];
      if (phase !== 'playing') return events;
      justFlew = null;
      const key = normalizeTyped(buffer, requireTones);
      if (key) {
        const result = analyze(key);
        if (result.exact.length) flyAway(result.target, events);
        else if (onlyExtraLead()) buffer = '';
        else emit(events, { type: 'wrong', buffer, reason: result.longer.length ? 'incomplete' : 'mismatch' });
      }
      leadIsExtra = false;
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
      const result = analyze(key, isClosed(buffer));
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
