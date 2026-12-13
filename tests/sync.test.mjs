import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { DEFAULT_OPTIONS, DEFAULT_SETTINGS, DEFAULT_ZHUYIN, MAX_TEXT, PREVIOUS_DEFAULTS, STORAGE_KEY, loadSaved } from '../src/storage.js';
import {
  BASED_ON_HEADER,
  CARRIED_TIME,
  FIELDS,
  LEGACY_SYNC_KEY,
  LOAD_TIMEOUT_MS,
  MAX_BODY_BYTES,
  MAX_TIME,
  NEVER_EDITED_TIME,
  OLD_FILL_TIME,
  OLD_TAB_KEY,
  REFUSED_RETRY_MS,
  SAVE_DELAY_MS,
  SAVE_TIMEOUT_MS,
  SEEN_KEY,
  STATE_URL,
  STATE_VERSION,
  SYNC_MESSAGES,
  UNKNOWN_EDIT_TIME,
  createSync,
  formatTime,
  fromFields,
  mergeText,
  parseServerState,
  parseTime,
  pickEntry,
  sameState,
  settles,
  toFields,
} from '../src/sync.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));
async function settle() {
  for (let i = 0; i < 10; i += 1) await flush();
}

const T0 = Date.UTC(2026, 11, 12, 1, 0, 0);

/** 假的時鐘：計時器和現在的時間（同一個「世界」裡的分頁、瀏覽器和 server 共用一個）。 */
function fakeClock(start = T0) {
  let now = start;
  let id = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      id += 1;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(t) {
      timers.delete(t);
    },
    /** 時間往前走 ms：到期的計時器照順序執行。 */
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await settle();
      }
      now = end;
      await settle();
    },
    /** 時鐘被調回去（例如 NTP 校時）。 */
    setBack(ms) {
      now -= ms;
    },
    get pending() {
      return timers.size;
    },
  };
}

/** localStorage 的替身（同一個瀏覽器的分頁共用一個）。 */
function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
    data,
  };
}

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
const SETTINGS = { fallSeconds: 7.5, totalBlocks: 7, sound: false, optionOrder: 'fixed' };
const DEFAULTS = { zhuyin: DEFAULT_ZHUYIN, options: DEFAULT_OPTIONS, settings: { ...DEFAULT_SETTINGS } };

/** server.py 的存檔格式：六個欄位的內容和修改時間。 */
function makeRecord(state, times, updatedAt) {
  const f = toFields(state);
  return {
    version: 2,
    updatedAt: formatTime(updatedAt),
    ...fromFields(f),
    changedAt: Object.fromEntries(FIELDS.map((k) => [k, formatTime(typeof times === 'number' ? times : times[k] ?? 0)])),
  };
}
const valuesOf = (record) => toFields(record);
/** 存檔的修改時間（version 1 的存檔沒有 changedAt：和 server.py 一樣當成 1970 年）。 */
const timesOf = (record) => Object.fromEntries(FIELDS.map((k) => [k, record.changedAt?.[k] === undefined ? 0 : parseTime(record.changedAt[k])]));
/** 存檔的內容（不含時間）。 */
const content = (record) => fromFields(toFields(record));

/**
 * 和 server.py 一樣行為的假 server（記錄每個請求）。down = true 時連不到，getStatus／putStatus 指定錯誤回應碼，
 * hold／holdGets／holdPuts：Promise，等它 resolve 才回應。
 * 合併和 server.py 一樣：比存檔新、或一樣新但內容不一樣才換；處理過的修改（handled）不再存一次，那個欄位的時間改成比它新一點。
 * PUT 的回應和 server.py 一樣帶 X-Zhuyin-Drop-Based-On（合併進去的那一份的 updatedAt；整份收下時沒有）。
 * strict = true：前一版的 server.py（只收比較新的，一樣新的不收；不記處理過的修改；沒有 X-Zhuyin-Drop-Based-On）。
 */
function fakeServer(clock, initial = null) {
  const srv = {
    record: initial,
    handled: new Set(),
    strict: false,
    calls: [],
    down: false,
    getStatus: 200,
    putStatus: 200,
    hold: null,
    holdGets: null,
    holdPuts: null,
    async fetch(url, init) {
      const body = init.body === undefined ? undefined : JSON.parse(init.body);
      srv.calls.push({ url, init, body });
      if (srv.hold) await srv.hold;
      if (srv.holdGets && init.method === 'GET') await srv.holdGets;
      if (srv.holdPuts && init.method === 'PUT') await srv.holdPuts;
      if (srv.down) throw new TypeError('Failed to fetch');
      if (init.method === 'GET') {
        if (srv.getStatus !== 200) return json({ error: 'x' }, srv.getStatus);
        return srv.record ? json(srv.record) : new Response(null, { status: 204 });
      }
      if (srv.putStatus !== 200) return json({ error: 'x' }, srv.putStatus);
      assert.equal(body.version, 2);
      assert.deepEqual(Object.keys(body.changedAt).sort(), [...FIELDS].sort());
      const putValues = toFields(body);
      const putTimes = Object.fromEntries(FIELDS.map((k) => [k, parseTime(body.changedAt[k])]));
      const keys = body.edited.map((k) => JSON.stringify([k, putTimes[k], putValues[k]]));
      const previous = srv.record;
      if (!previous) {
        srv.record = makeRecord(fromFields(putValues), putTimes, clock.now());
      } else {
        const values = valuesOf(previous);
        const times = timesOf(previous);
        body.edited.forEach((k, i) => {
          if (times[k] > putTimes[k] || (times[k] === putTimes[k] && (srv.strict || values[k] === putValues[k]))) return;
          if (srv.handled.has(keys[i]) && !srv.strict) {
            times[k] = Math.max(times[k], Math.min(putTimes[k] + 1, MAX_TIME - 1));
          } else {
            values[k] = putValues[k];
            times[k] = putTimes[k];
          }
        });
        const unchanged = FIELDS.every((k) => values[k] === valuesOf(previous)[k] && times[k] === timesOf(previous)[k]);
        if (!unchanged) srv.record = makeRecord(fromFields(values), times, Math.max(clock.now(), Date.parse(previous.updatedAt) + 1));
      }
      for (const key of keys) srv.handled.add(key);
      return json(srv.record, 200, previous && !srv.strict ? { [BASED_ON_HEADER]: previous.updatedAt } : {});
    },
    /** 別的瀏覽器（或別台電腦）改了幾個欄位，修改的時間是 at（預設是現在）。 */
    writeFromElsewhere(patch, at = clock.now()) {
      const prev = srv.record ?? makeRecord(DEFAULTS, 0, 0);
      const values = valuesOf(prev);
      const times = timesOf(prev);
      for (const [k, v] of Object.entries(toFlatPatch(patch))) {
        values[k] = v;
        times[k] = at;
      }
      srv.record = makeRecord(fromFields(values), times, Math.max(clock.now(), Date.parse(prev.updatedAt) + 1));
    },
    gets: () => srv.calls.filter((c) => c.init.method === 'GET').length,
    puts: () => srv.calls.filter((c) => c.init.method === 'PUT'),
  };
  return srv;
}

/** { zhuyin?, options?, settings?: {...} } → 有給的欄位。 */
function toFlatPatch(patch) {
  const out = {};
  if ('zhuyin' in patch) out.zhuyin = patch.zhuyin;
  if ('options' in patch) out.options = patch.options;
  for (const [k, v] of Object.entries(patch.settings ?? {})) out[k] = v;
  return out;
}

/** 設定畫面的替身：一打開時和真的設定畫面一樣從 localStorage 讀（loadSaved）。 */
function fakeSetup(storage, state = null) {
  const saved = state ? toFields(state) : toFields(loadSaved(storage));
  const ui = {
    state: fromFields(saved),
    applied: [],
    editing: null,
    composing: false,
    read: () => structuredClone(ui.state),
    apply: (s) => {
      ui.state = structuredClone(s);
      ui.applied.push(structuredClone(s));
    },
  };
  return ui;
}

/**
 * 打開一個分頁。storage：同一個瀏覽器（重新打開、別的分頁）傳同一個；clock：同一個世界傳同一個。
 * ui 不給：和真的一樣從 storage 讀。
 */
function openTab({ clock = fakeClock(), server = fakeServer(clock), storage = memoryStorage(), ui, fetch, hasServer, pageUrl } = {}) {
  const setup = ui ?? fakeSetup(storage);
  const statuses = [];
  const asked = [];
  const sync = createSync({
    fetch: fetch ?? ((url, init) => server.fetch(url, init)),
    storage,
    clock,
    read: setup.read,
    apply: setup.apply,
    editing: () => setup.editing,
    composing: () => setup.composing,
    onStatus: (key, text) => statuses.push([key, text]),
    onConflicts: (info) => asked.push(info),
    ...(hasServer === undefined ? {} : { server: hasServer }),
    ...(pageUrl === undefined ? {} : { pageUrl }),
  });
  /** 使用者改了設定畫面。 */
  const edit = (patch) => {
    setup.state = { ...setup.state, ...patch, settings: { ...setup.state.settings, ...(patch.settings ?? {}) } };
    sync.changed();
  };
  return { sync, server, ui: setup, clock, storage, statuses, asked, edit, status: () => statuses.at(-1)?.[0] };
}

const stored = (storage) => JSON.parse(storage.data.get(STORAGE_KEY));
const pendingIn = (storage) => stored(storage).sync.pending;

// 有東西卡住（例如逾時沒有作用）時失敗，不要一直等。
describe('遊戲資料夾的存檔（sync）', { timeout: 10_000 }, () => {
  test('一打開：200 → 用存檔的內容、寫進 localStorage，狀態「已存到遊戲資料夾」，不會 PUT', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock, makeRecord({ zhuyin: 'ㄇㄠ', options: '貓', settings: SETTINGS }, T0 - 5000, T0 - 5000));
    const t = openTab({ clock, server });
    await t.sync.start();
    assert.deepEqual(t.ui.state, { zhuyin: 'ㄇㄠ', options: '貓', settings: SETTINGS });
    const v3 = stored(t.storage);
    assert.deepEqual({ zhuyin: v3.zhuyin, options: v3.options, settings: v3.settings }, { zhuyin: 'ㄇㄠ', options: '貓', settings: SETTINGS });
    assert.deepEqual(v3.sync, { times: Object.fromEntries(FIELDS.map((k) => [k, T0 - 5000])), revs: Object.fromEntries(FIELDS.map((k) => [k, 1])), pending: [] });
    assert.deepEqual(t.statuses, [['shared', '已存到遊戲資料夾，這台電腦的所有瀏覽器共用']]);
    assert.equal(server.puts().length, 0);
    assert.deepEqual(t.sync.debug(), {
      mode: 'server', status: 'shared', lastApplied: T0 - 5000, pending: [], dirty: false, saving: false, stale: false,
      checkWhenDone: false, deferred: [], refused: false, gets: 1, puts: 0, applied: 1, pageChecks: 0,
    });
    assert.equal(t.clock.pending, 0, 'the timeout timer is cleared');
  });

  test('一打開：204 而且是預設內容 → 不 PUT；和預設內容不一樣 → PUT 一次（edited 是空的），第一個瀏覽器的內容變成大家的', async () => {
    let t = openTab();
    await t.sync.start();
    assert.equal(t.status(), 'shared');
    assert.equal(t.server.puts().length, 0);
    assert.equal(t.server.record, null);

    const mine = { zhuyin: 'ㄍㄡˇ', options: '狗', settings: SETTINGS };
    t = openTab({ ui: fakeSetup(null, mine) });
    await t.sync.start();
    assert.deepEqual(t.server.puts().map((c) => [c.body.edited, c.body.zhuyin]), [[[], 'ㄍㄡˇ']]);
    assert.deepEqual(content(t.server.record), mine);
    assert.equal(t.status(), 'shared');
    assert.equal(t.sync.debug().dirty, false);
    await t.clock.advance(10 * SAVE_DELAY_MS);
    assert.equal(t.server.puts().length, 1, 'only once');
    // 只差在設定也算不一樣
    t = openTab({ ui: fakeSetup(null, { ...DEFAULTS, settings: { ...DEFAULT_SETTINGS, sound: false } }) });
    await t.sync.start();
    assert.equal(t.server.puts().length, 1);
  });

  test('一打開時讀不到存檔：連不到、5xx、逾時 →「會再試一次」（修改、切回來、分頁隱藏時再送）；403、404、不是存檔 →「只存在這個瀏覽器」', async () => {
    const html = () => new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    const cases = {
      'network error': ['failed', async () => { throw new TypeError('Failed to fetch'); }],
      500: ['failed', async () => json({ error: 'x' }, 500)],
      503: ['failed', async () => new Response('busy', { status: 503 })],
      404: ['local', async () => new Response('not found', { status: 404, headers: { 'Content-Type': 'text/html' } })],
      403: ['local', async () => json({ error: 'forbidden' }, 403)],
      'HTML 200 (SPA fallback)': ['local', async () => html()],
      'broken JSON': ['local', async () => new Response('{oops', { status: 200, headers: { 'Content-Type': 'application/json' } })],
      'JSON array': ['local', async () => json([1, 2])],
      'version 3': ['local', async () => json({ ...makeRecord(DEFAULTS, 0, T0), version: 3 })],
      'no updatedAt': ['local', async () => json({ version: 2, zhuyin: '', options: '', settings: {} })],
    };
    for (const [name, [status, answer]] of Object.entries(cases)) {
      const calls = [];
      const t = openTab({ ui: fakeSetup(null, { zhuyin: 'ㄇㄠ', options: '貓', settings: SETTINGS }), fetch: (url, init) => { calls.push(init.method); return answer(); } });
      await t.sync.start();
      assert.deepEqual(t.statuses, [[status, SYNC_MESSAGES[status]]], name);
      assert.equal(t.sync.debug().mode, 'offline', name);
      assert.deepEqual(t.ui.applied, [], name);
      // 修改：記成 pending（localStorage），沒存進去也不會不見
      t.edit({ zhuyin: 'ㄍㄡˇ' });
      assert.deepEqual(pendingIn(t.storage), ['zhuyin'], name);
      await t.clock.advance(10 * SAVE_DELAY_MS);
      if (status === 'failed') {
        assert.deepEqual(calls, ['GET', 'PUT'], `${name}: retried after the change`);
        await t.sync.check();
        assert.deepEqual(calls, ['GET', 'PUT', 'PUT'], `${name}: retried on focus`);
        await t.sync.flush();
        assert.deepEqual(calls, ['GET', 'PUT', 'PUT', 'PUT'], `${name}: and when the tab is hidden or closed`);
      } else {
        // server.py 不接受這個網址：修改、分頁隱藏時不再問（每次都是一個 console 錯誤）；切回來時最多 30 秒問一次
        assert.deepEqual(calls, ['GET'], `${name}: not after every change`);
        await t.sync.flush();
        await t.sync.check();
        assert.deepEqual(calls, ['GET'], `${name}: not right away`);
        await t.clock.advance(REFUSED_RETRY_MS);
        await t.sync.check();
        await t.sync.check();
        assert.deepEqual(calls, ['GET', 'PUT'], `${name}: on focus after a while`);
      }
      assert.equal(t.status(), status, name);
      assert.deepEqual(pendingIn(t.storage), ['zhuyin'], name);
    }
    // 逾時：1.5 秒還沒回應就放棄
    const t = openTab({
      fetch: (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    });
    const started = t.sync.start();
    await t.clock.advance(LOAD_TIMEOUT_MS - 1);
    assert.equal(t.sync.debug().mode, 'pending');
    await t.clock.advance(1);
    await started;
    assert.equal(t.status(), 'failed');
  });

  test('server.py 的頁面打開時讀不到存檔（500）時改的：server 好了以後切回來、修改或再打開時存進去，別的瀏覽器改的欄位也留著', async () => {
    for (const how of ['focus', 'reopen', 'edit']) {
      const clock = fakeClock();
      const storage = memoryStorage();
      const server = fakeServer(clock);
      let t = openTab({ clock, server, storage });
      await t.sync.start();
      t.edit({ zhuyin: 'ㄇㄠ', options: '貓' });
      await clock.advance(SAVE_DELAY_MS);
      assert.equal(server.record.zhuyin, 'ㄇㄠ');
      // 重新打開：存檔被同步軟體鎖住（GET、PUT 都 500）
      server.getStatus = 500;
      server.putStatus = 500;
      t = openTab({ clock, server, storage });
      await t.sync.start();
      assert.equal(t.status(), 'failed');
      t.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ' });
      await clock.advance(SAVE_DELAY_MS);
      assert.equal(t.status(), 'failed');
      assert.deepEqual(pendingIn(storage), ['zhuyin']);
      // 這段時間別的瀏覽器改了設定（存檔又讀得到了）
      server.getStatus = 200;
      server.putStatus = 200;
      await clock.advance(1000);
      server.writeFromElsewhere({ settings: SETTINGS });
      if (how === 'reopen') {
        t = openTab({ clock, server, storage });
        await t.sync.start();
      } else if (how === 'focus') {
        await t.sync.check();
      } else {
        t.edit({ options: '貓，狗' });
        await clock.advance(SAVE_DELAY_MS);
      }
      const merged = { zhuyin: 'ㄇㄠ，ㄍㄡˇ', options: how === 'edit' ? '貓，狗' : '貓', settings: SETTINGS };
      assert.deepEqual(t.ui.state, merged, how);
      assert.deepEqual(content(server.record), merged, how);
      assert.deepEqual(pendingIn(storage), [], how);
      assert.equal(t.status(), 'shared');
      assert.equal(t.sync.debug().mode, 'server');
    }
  });

  test('修改：0.5 秒後 PUT（不用先 GET；連續修改只送最後一次），只有改過的欄位是 edited；失敗 → 「會再試一次」，下次修改時再試', async () => {
    const t = openTab();
    await t.sync.start();
    t.edit({ zhuyin: 'ㄇ' });
    await t.clock.advance(SAVE_DELAY_MS - 100);
    t.edit({ zhuyin: 'ㄇㄠ' });
    await t.clock.advance(SAVE_DELAY_MS - 1);
    assert.equal(t.server.puts().length, 0);
    await t.clock.advance(1);
    assert.deepEqual(t.server.puts().map((c) => [c.body.zhuyin, c.body.edited]), [['ㄇㄠ', ['zhuyin']]]);
    assert.deepEqual(t.server.calls.map((c) => c.init.method), ['GET', 'PUT'], 'no GET before the PUT');
    assert.equal(t.server.record.zhuyin, 'ㄇㄠ');
    assert.equal(parseTime(t.server.record.changedAt.zhuyin), T0 + SAVE_DELAY_MS - 100, 'the time of the edit');
    assert.equal(t.status(), 'shared');

    t.server.down = true;
    t.edit({ options: '貓' });
    await t.clock.advance(SAVE_DELAY_MS);
    assert.equal(t.status(), 'failed');
    assert.equal(SYNC_MESSAGES.failed, '存到遊戲資料夾失敗，會再試一次');
    assert.equal(t.sync.debug().dirty, true);
    await t.clock.advance(60_000);
    assert.equal(t.server.puts().length, 2, 'no automatic retry');
    t.server.down = false;
    t.server.putStatus = 500;
    t.edit({ options: '貓，狗' });
    await t.clock.advance(SAVE_DELAY_MS);
    assert.equal(t.status(), 'failed');
    t.server.putStatus = 200;
    t.edit({ settings: SETTINGS });
    await t.clock.advance(SAVE_DELAY_MS);
    assert.equal(t.status(), 'shared');
    assert.deepEqual(t.server.puts().at(-1).body.edited, ['options', 'fallSeconds', 'totalBlocks', 'sound', 'optionOrder']);
    assert.deepEqual(content(t.server.record), { zhuyin: 'ㄇㄠ', options: '貓，狗', settings: SETTINGS });
    assert.equal(t.sync.debug().dirty, false);
    assert.deepEqual(pendingIn(t.storage), []);
  });

  test('PUT 還沒回來又改了：等前一個完成再送最新的（一次只有一個請求，照順序）', async () => {
    const t = openTab();
    await t.sync.start();
    let release;
    t.server.holdPuts = new Promise((resolve) => { release = resolve; });
    t.edit({ zhuyin: 'ㄧ' });
    await t.clock.advance(SAVE_DELAY_MS);
    assert.equal(t.sync.debug().saving, true);
    t.edit({ zhuyin: 'ㄧㄦ' });
    await t.clock.advance(SAVE_DELAY_MS);
    t.edit({ zhuyin: 'ㄧㄦㄙ' });
    await t.clock.advance(SAVE_DELAY_MS);
    assert.equal(t.server.puts().length, 1);
    t.server.holdPuts = null;
    release();
    await settle();
    assert.deepEqual(t.server.puts().map((c) => c.body.zhuyin), ['ㄧ', 'ㄧㄦㄙ']);
    assert.equal(t.server.record.zhuyin, 'ㄧㄦㄙ');
    assert.equal(t.ui.state.zhuyin, 'ㄧㄦㄙ', 'the answer to the first PUT does not undo the newer edit');
    assert.equal(t.sync.debug().dirty, false);
  });

  test('PUT 逾時（5 秒）算失敗；修改還是 pending', async () => {
    let hang = false;
    const clock = fakeClock();
    const server = fakeServer(clock);
    const t = openTab({
      clock,
      server,
      fetch: (url, init) => (hang && init.method === 'PUT' ? new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(new Error('abort')))) : server.fetch(url, init)),
    });
    await t.sync.start();
    hang = true;
    t.edit({ zhuyin: 'ㄇ' });
    await t.clock.advance(SAVE_DELAY_MS + SAVE_TIMEOUT_MS - 1);
    assert.equal(t.status(), 'shared');
    await t.clock.advance(1);
    assert.equal(t.status(), 'failed');
    assert.deepEqual(pendingIn(t.storage), ['zhuyin']);
  });

  test('內容超過 64 KiB 不送，狀態「內容太長」；server 回 413 也一樣', async () => {
    const t = openTab();
    await t.sync.start();
    t.edit({ zhuyin: 'ㄇ'.repeat(MAX_TEXT), options: '貓'.repeat(MAX_TEXT) });
    await t.clock.advance(SAVE_DELAY_MS);
    assert.equal(t.server.puts().length, 0);
    assert.deepEqual(t.statuses.at(-1), ['tooLarge', '內容太長，存不到遊戲資料夾（只存在這個瀏覽器）']);
    assert.ok(MAX_BODY_BYTES < 3 * 2 * MAX_TEXT);
    await t.sync.flush();
    assert.equal(t.server.puts().length, 0);
    t.server.putStatus = 413;
    t.edit({ zhuyin: 'ㄇㄠ', options: '貓' });
    await t.clock.advance(SAVE_DELAY_MS);
    assert.equal(t.server.puts().length, 1);
    assert.equal(t.status(), 'tooLarge');
    await t.clock.advance(10 * SAVE_DELAY_MS);
    assert.equal(t.server.puts().length, 1, 'no retry loop');
  });

  test('切回來：存檔換過了才套用；一樣的、204 或連不到就不動，狀態也不變', async () => {
    const t = openTab();
    await t.sync.start();
    t.edit({ zhuyin: 'ㄇㄠ' });
    await t.clock.advance(SAVE_DELAY_MS);
    await t.sync.check();
    assert.deepEqual(t.ui.applied, [], 'our own save is not newer');
    t.server.writeFromElsewhere({ zhuyin: 'ㄍㄡˇ', options: '狗', settings: SETTINGS });
    await t.sync.check();
    assert.deepEqual(t.ui.state, { zhuyin: 'ㄍㄡˇ', options: '狗', settings: SETTINGS });
    const v3 = stored(t.storage);
    assert.deepEqual({ zhuyin: v3.zhuyin, options: v3.options, settings: v3.settings }, t.ui.state);
    assert.equal(t.ui.applied.length, 1);
    await t.sync.check();
    assert.equal(t.ui.applied.length, 1, 'same version is not applied again');
    t.server.down = true;
    await t.sync.check();
    assert.equal(t.ui.applied.length, 1);
    assert.equal(t.status(), 'shared', 'a failed check is not a failed save');
    assert.equal(t.server.puts().length, 1);
  });

  test('開著的頁面：saved-state.json 換成比較舊的檔案（從別台電腦複製、備份）→ 切回來時用它；之後只改一個欄位，其他的還是那個檔案的', async () => {
    for (const how of ['focus', 'save', 'hide']) {
      const t = openTab();
      await t.sync.start();
      t.edit({ zhuyin: 'ㄅ', options: '八' });
      await t.clock.advance(SAVE_DELAY_MS);
      // 從 A 電腦複製過來的檔案：A 比較早存的，每個欄位的時間都比這裡的舊
      const copied = { zhuyin: 'ㄇㄠ，ㄍㄡˇ', options: '貓，狗', settings: { fallSeconds: 20, totalBlocks: 5, sound: false, optionOrder: 'fixed' } };
      t.server.record = makeRecord(copied, T0 - 3_600_000, T0 - 60_000);
      if (how === 'focus') {
        await t.sync.check();
        assert.deepEqual(t.ui.state, copied, 'the copied file is shown');
      }
      // 只改了玩家選擇區：其他的是複製過來的
      t.edit({ options: '貓，狗，魚' });
      if (how === 'hide') await t.sync.flush();
      else await t.clock.advance(SAVE_DELAY_MS);
      const expected = { ...copied, options: '貓，狗，魚' };
      assert.deepEqual(content(t.server.record), expected, how);
      assert.deepEqual(t.ui.state, expected, how);
    }
  });

  test('切回來的 GET 比自己的 PUT 早送出、晚回來：比較舊的回應不蓋掉剛存的內容', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock);
    let gate = null;
    let release;
    const t = openTab({
      clock,
      server,
      fetch: async (url, init) => {
        const res = await server.fetch(url, init); // 回應的內容是送出時的存檔
        if (gate && init.method === 'GET') {
          const wait = gate;
          gate = null;
          await wait;
        }
        return res;
      },
    });
    await t.sync.start();
    t.edit({ zhuyin: 'ㄇㄠ' });
    await clock.advance(SAVE_DELAY_MS);
    gate = new Promise((resolve) => { release = resolve; });
    const checking = t.sync.check(); // 這個 GET 晚回來
    await settle();
    t.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ' });
    await t.sync.flush(); // 分頁隱藏：PUT 馬上送（不等 GET）
    assert.equal(server.record.zhuyin, 'ㄇㄠ，ㄍㄡˇ');
    release();
    await checking;
    await settle();
    assert.equal(t.ui.state.zhuyin, 'ㄇㄠ，ㄍㄡˇ', 'the late, older answer is ignored');
    assert.deepEqual(pendingIn(t.storage), []);
    assert.equal(stored(t.storage).zhuyin, 'ㄇㄠ，ㄍㄡˇ', 'localStorage keeps the new content too');
  });

  test('切回來時游標在打字的欄位裡：那個欄位也馬上換成存檔的；接著打的字接在新的內容上，不會用舊的內容蓋掉別的瀏覽器的修改', async () => {
    const t = openTab();
    await t.sync.start();
    t.server.writeFromElsewhere({ zhuyin: 'ㄍㄡˇ', options: '狗', settings: SETTINGS });
    t.ui.editing = 'zhuyin';
    await t.sync.check();
    assert.deepEqual(t.ui.state, { zhuyin: 'ㄍㄡˇ', options: '狗', settings: SETTINGS }, 'the field with the cursor too');
    assert.equal(t.sync.debug().checkWhenDone, false);
    assert.deepEqual(t.sync.debug().deferred, []);
    assert.equal(t.sync.fieldLeft(), undefined, 'nothing left to do when the field is left');

    // 游標一直在玩家選擇區（最後打的是這裡）：別的瀏覽器加了一個字，切回來以後接著打
    t.ui.editing = 'options';
    t.server.writeFromElsewhere({ zhuyin: 'ㄍㄡˇ，ㄇㄠ', options: '狗，貓' });
    await t.sync.check();
    assert.deepEqual([t.ui.state.zhuyin, t.ui.state.options], ['ㄍㄡˇ，ㄇㄠ', '狗，貓']);
    t.edit({ options: '狗，貓，魚' });
    await t.clock.advance(SAVE_DELAY_MS);
    assert.deepEqual([t.server.record.zhuyin, t.server.record.options], ['ㄍㄡˇ，ㄇㄠ', '狗，貓，魚'], 'the other browser\'s 貓 is kept');
    assert.equal(t.sync.debug().dirty, false);

    // 失敗過的修改也在切回來時再送一次
    t.ui.editing = null;
    t.server.down = true;
    t.edit({ options: '貓' });
    await t.clock.advance(SAVE_DELAY_MS);
    assert.equal(t.status(), 'failed');
    t.server.down = false;
    await t.sync.check();
    assert.equal(t.status(), 'shared');
    assert.equal(t.server.record.options, '貓');
  });

  test('GET 還沒回來就改了（或點進了另一個欄位）：改過的欄位留著自己的，其他的用存檔的，合併後送出', async () => {
    for (const where of ['check', 'start']) {
      const clock = fakeClock();
      const server = fakeServer(clock);
      if (where === 'start') server.writeFromElsewhere({ zhuyin: 'ㄍㄡˇ', options: '狗', settings: SETTINGS });
      const t = openTab({ clock, server });
      let release;
      let started;
      if (where === 'check') {
        await t.sync.start();
        server.writeFromElsewhere({ zhuyin: 'ㄍㄡˇ', options: '狗', settings: SETTINGS });
        server.hold = new Promise((resolve) => { release = resolve; });
        started = t.sync.check();
      } else {
        server.hold = new Promise((resolve) => { release = resolve; });
        started = t.sync.start();
      }
      await settle();
      await clock.advance(10);
      t.edit({ zhuyin: 'ㄇㄠ' });
      t.ui.editing = 'zhuyin';
      server.hold = null;
      release();
      await started;
      await clock.advance(SAVE_DELAY_MS);
      assert.deepEqual(t.ui.state, { zhuyin: 'ㄇㄠ', options: '狗', settings: SETTINGS }, where);
      assert.deepEqual(content(server.record), { zhuyin: 'ㄇㄠ', options: '狗', settings: SETTINGS }, where);
      assert.equal(t.sync.debug().dirty, false);
    }
  });

  test('分頁隱藏或關掉（flush）：馬上用 keepalive PUT、不先 GET；只送改過的欄位，之後才存進去的別的欄位不會被蓋掉', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock);
    const t = openTab({ clock, server });
    await t.sync.start();
    await t.sync.flush();
    assert.equal(server.puts().length, 0, 'nothing to send');
    t.edit({ zhuyin: 'ㄅㄚ', options: '八' });
    await clock.advance(SAVE_DELAY_MS);
    // 這個頁面最後一次看過存檔以後：別的瀏覽器改了玩家選擇區，另一台電腦同步過來的設定也到了（這個視窗一直在前面）
    await clock.advance(1000);
    server.writeFromElsewhere({ options: '八，貓', settings: { fallSeconds: 20, totalBlocks: 5, sound: false, optionOrder: 'fixed' } });
    t.edit({ zhuyin: 'ㄅㄚ，ㄇ' });
    const gets = server.gets();
    await t.sync.flush(); // 0.5 秒內就切到別的分頁或關掉
    assert.equal(server.gets(), gets, 'no GET: the page may be gone before it answers');
    const last = server.puts().at(-1);
    assert.equal(last.init.keepalive, true);
    assert.deepEqual(last.body.edited, ['zhuyin']);
    assert.equal(clock.pending, 0, 'the debounce timer is gone');
    const expected = { zhuyin: 'ㄅㄚ，ㄇ', options: '八，貓', settings: { fallSeconds: 20, totalBlocks: 5, sound: false, optionOrder: 'fixed' } };
    assert.deepEqual(content(server.record), expected);
    assert.deepEqual(t.ui.state, expected, 'the answer also brings the other edits');
    // visibilitychange 之後馬上 pagehide：同一份只送一次
    t.edit({ zhuyin: 'ㄅㄚ，ㄇㄚ' });
    const puts = server.puts().length;
    server.holdPuts = new Promise(() => {});
    t.sync.flush();
    t.sync.flush();
    await settle();
    assert.equal(server.puts().length, puts + 1);
  });

  test('讀存檔很慢（GET 超過 1.5 秒、或失敗）但存得進去：PUT 照樣只送改過的欄位，回應帶回別的瀏覽器改的', async () => {
    for (const getProblem of ['slow', 500, 503]) {
      const clock = fakeClock();
      const server = fakeServer(clock);
      let slow = false;
      const t = openTab({
        clock,
        server,
        fetch: (url, init) => {
          if (slow && init.method === 'GET') {
            if (getProblem === 'slow') return new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(new Error('abort'))));
            return Promise.resolve(json({ error: 'x' }, getProblem));
          }
          return server.fetch(url, init);
        },
      });
      await t.sync.start();
      t.edit({ zhuyin: 'ㄅㄚ', options: '八' });
      await clock.advance(SAVE_DELAY_MS);
      server.writeFromElsewhere({ options: '貓，狗' }); // 別的瀏覽器
      slow = true;
      const checking = t.sync.check(); // 切回來：GET 讀不到
      await clock.advance(LOAD_TIMEOUT_MS);
      await checking;
      assert.equal(t.ui.state.options, '八', getProblem);
      t.edit({ zhuyin: 'ㄇㄠ' });
      await clock.advance(SAVE_DELAY_MS);
      assert.deepEqual([server.record.zhuyin, server.record.options], ['ㄇㄠ', '貓，狗'], getProblem);
      assert.deepEqual([t.ui.state.zhuyin, t.ui.state.options], ['ㄇㄠ', '貓，狗'], getProblem);
      assert.equal(t.status(), 'shared');
    }
  });

  test('沒存進去的舊修改：同一個欄位後來在別的地方又改了 → 用比較晚改的；沒有人改的欄位照樣存進去', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock);
    const x = memoryStorage();
    let t = openTab({ clock, server, storage: x });
    await t.sync.start();
    t.edit({ zhuyin: 'ㄅ', options: '八' });
    await clock.advance(SAVE_DELAY_MS);
    // server 停了：X 改了掉方塊區和音效，關掉
    server.down = true;
    await clock.advance(60_000);
    t.edit({ zhuyin: 'ㄇㄠ', settings: { sound: false } });
    await clock.advance(SAVE_DELAY_MS);
    await t.sync.flush();
    assert.equal(t.status(), 'failed');
    // server 回來；Y 後來改了同一個區
    server.down = false;
    await clock.advance(60_000);
    const y = openTab({ clock, server });
    await y.sync.start();
    assert.equal(y.ui.state.zhuyin, 'ㄅ');
    y.edit({ zhuyin: 'ㄍㄡˇ' });
    await clock.advance(SAVE_DELAY_MS);
    // X 的瀏覽器再打開：Y 比較晚改的掉方塊區留著，X 的音效（沒有人改）存進去
    t = openTab({ clock, server, storage: x });
    await t.sync.start();
    assert.deepEqual([server.record.zhuyin, server.record.settings.sound], ['ㄍㄡˇ', false]);
    assert.deepEqual([t.ui.state.zhuyin, t.ui.state.settings.sound], ['ㄍㄡˇ', false]);
    assert.deepEqual(pendingIn(x), []);
    await y.sync.check();
    assert.deepEqual([y.ui.state.zhuyin, y.ui.state.settings.sound], ['ㄍㄡˇ', false]);
    // 反過來：X 的修改比較晚 → X 的
    server.down = true;
    await clock.advance(1000);
    y.edit({ options: '八，九' }); // Y 先改（存不進去，留在 Y）
    await clock.advance(SAVE_DELAY_MS);
    await clock.advance(1000);
    t.edit({ options: '八，貓' }); // X 後改
    await clock.advance(SAVE_DELAY_MS);
    server.down = false;
    await t.sync.check();
    await y.sync.check();
    assert.equal(server.record.options, '八，貓');
    assert.equal(y.ui.state.options, '八，貓');
  });

  test('server 停了時改的內容：關掉分頁再打開，存進去（別的瀏覽器改的其他欄位也留著）', async () => {
    const clock = fakeClock();
    const storage = memoryStorage();
    const server = fakeServer(clock);
    let t = openTab({ clock, server, storage });
    await t.sync.start();
    t.edit({ zhuyin: 'ㄇㄠ', options: '貓' });
    await clock.advance(SAVE_DELAY_MS);
    server.down = true;
    t.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ，ㄩˊ', options: '貓，狗，魚' });
    await clock.advance(SAVE_DELAY_MS);
    assert.equal(t.status(), 'failed');
    assert.deepEqual(pendingIn(storage), ['zhuyin', 'options']);
    const mine = structuredClone(t.ui.state);
    await t.sync.flush(); // pagehide：連不到
    // 關掉分頁；server 回來，別的瀏覽器只改了設定
    server.down = false;
    server.writeFromElsewhere({ settings: SETTINGS });
    t = openTab({ clock, server, storage });
    assert.deepEqual(t.ui.state, mine, 'localStorage has the edits');
    await t.sync.start();
    assert.deepEqual(t.ui.state, { ...mine, settings: SETTINGS });
    assert.deepEqual(content(server.record), { ...mine, settings: SETTINGS });
    assert.deepEqual(pendingIn(storage), []);
    assert.equal(t.status(), 'shared');
    // 沒有 pending 的修改時：一打開還是用存檔的（就算比較舊，例如從別台電腦複製過來的）
    server.record = makeRecord({ zhuyin: 'ㄅ', options: '八', settings: SETTINGS }, 0, T0 - 86_400_000);
    t = openTab({ clock, server, storage });
    await t.sync.start();
    assert.deepEqual([t.ui.state.zhuyin, t.ui.state.options], ['ㄅ', '八']);
  });

  test('PUT 還沒回來就要關掉分頁：最新的內容馬上用 keepalive 送；沒送到也會在下次打開時存進去', async () => {
    const clock = fakeClock();
    const storage = memoryStorage();
    const server = fakeServer(clock);
    let t = openTab({ clock, server, storage });
    await t.sync.start();
    let release;
    server.holdPuts = new Promise((resolve) => { release = resolve; });
    t.edit({ zhuyin: 'ㄇㄠ' });
    await clock.advance(SAVE_DELAY_MS);
    assert.equal(t.sync.debug().saving, true);
    t.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ' });
    t.sync.flush(); // pagehide
    await settle();
    assert.deepEqual(server.puts().map((c) => [c.body.zhuyin, c.init.keepalive ?? false]), [['ㄇㄠ', false], ['ㄇㄠ，ㄍㄡˇ', true]]);
    const atUnload = storage.data.get(STORAGE_KEY); // 頁面就停在這裡的話，localStorage 裡留下的
    assert.deepEqual(JSON.parse(atUnload).sync.pending, ['zhuyin']);
    server.holdPuts = null;
    release();
    await settle();
    assert.equal(server.record.zhuyin, 'ㄇㄠ，ㄍㄡˇ', 'the older PUT answered first does not win');
    assert.deepEqual(pendingIn(storage), []);

    // 頁面先關了，keepalive 的 PUT 也沒送到：server 只有前一次的內容（沒收過這個修改）。同一個瀏覽器再打開時存進去
    const other = fakeServer(clock, makeRecord({ ...DEFAULTS, zhuyin: 'ㄇㄠ' }, { zhuyin: T0 }, T0 + SAVE_DELAY_MS));
    storage.data.set(STORAGE_KEY, atUnload);
    t = openTab({ clock, server: other, storage });
    await t.sync.start();
    assert.equal(t.ui.state.zhuyin, 'ㄇㄠ，ㄍㄡˇ');
    assert.equal(other.record.zhuyin, 'ㄇㄠ，ㄍㄡˇ');
  });

  test('同一個瀏覽器的兩個分頁、server 停了：各改一個區，關掉的分頁改的也不會被另一個分頁蓋掉；另一個分頁也看得到', async () => {
    for (const restart of ['reopen', 'tab2 stays open', 'tab2 only presses start']) {
      const clock = fakeClock();
      const server = fakeServer(clock);
      const storage = memoryStorage();
      const tab1 = openTab({ clock, server, storage });
      await tab1.sync.start();
      tab1.edit({ zhuyin: 'ㄅㄚ', options: '八' });
      await clock.advance(SAVE_DELAY_MS);
      const tab2 = openTab({ clock, server, storage });
      await tab2.sync.start();
      server.down = true;
      tab1.edit({ zhuyin: 'ㄇㄠ' });
      await clock.advance(SAVE_DELAY_MS);
      assert.equal(tab1.status(), 'failed');
      tab2.sync.storageChanged(); // storage 事件
      assert.equal(tab2.ui.state.zhuyin, 'ㄇㄠ', 'tab 2 shows tab 1\'s edit');
      await tab1.sync.flush(); // 關掉分頁 1
      if (restart !== 'tab2 only presses start') {
        tab2.edit({ options: '貓' });
        await clock.advance(SAVE_DELAY_MS);
      }
      await tab2.sync.flush();
      const v3 = stored(storage);
      assert.equal(v3.zhuyin, 'ㄇㄠ', restart);
      server.down = false;
      const expected = restart === 'tab2 only presses start' ? ['ㄇㄠ', '八'] : ['ㄇㄠ', '貓'];
      if (restart === 'reopen') {
        const again = openTab({ clock, server, storage });
        await again.sync.start();
        assert.deepEqual([again.ui.state.zhuyin, again.ui.state.options], expected, restart);
      } else {
        await tab2.sync.check();
        assert.deepEqual([tab2.ui.state.zhuyin, tab2.ui.state.options], expected, restart);
      }
      assert.deepEqual([server.record.zhuyin, server.record.options], expected, restart);
      assert.deepEqual(pendingIn(storage), [], restart);
    }
  });

  test('兩個分頁幾乎同時寫 localStorage（還沒收到對方的 storage 事件）：收到事件時把自己還沒存進去的修改寫回去', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock);
    server.down = true;
    const storage = memoryStorage();
    const tab1 = openTab({ clock, server, storage });
    const tab2 = openTab({ clock, server, storage });
    await tab1.sync.start();
    await tab2.sync.start();
    // 分頁 2 寫的時候還看不到分頁 1 剛寫的（瀏覽器之間的 localStorage 是非同步的）
    const real = storage.getItem;
    tab1.edit({ zhuyin: 'ㄇㄠ' });
    const tab1Wrote = storage.data.get(STORAGE_KEY);
    const before = JSON.stringify({ ...JSON.parse(tab1Wrote), zhuyin: DEFAULT_ZHUYIN, sync: { ...JSON.parse(tab1Wrote).sync, pending: [], times: { ...JSON.parse(tab1Wrote).sync.times, zhuyin: 0 } } });
    storage.getItem = (k) => (k === STORAGE_KEY ? before : real(k));
    tab2.edit({ options: '貓' });
    storage.getItem = real;
    assert.equal(stored(storage).zhuyin, DEFAULT_ZHUYIN, 'tab 2 overwrote tab 1\'s write');
    tab1.sync.storageChanged();
    assert.deepEqual([stored(storage).zhuyin, stored(storage).options], ['ㄇㄠ', '貓'], 'tab 1 writes its edit back');
    assert.deepEqual(pendingIn(storage), ['zhuyin', 'options']);
    tab2.sync.storageChanged();
    assert.deepEqual([tab2.ui.state.zhuyin, tab2.ui.state.options], ['ㄇㄠ', '貓']);
    const text = storage.data.get(STORAGE_KEY);
    tab1.sync.storageChanged();
    assert.equal(storage.data.get(STORAGE_KEY), text, 'no ping-pong');
  });

  test('兩個分頁改同一個欄位：比較晚改的；時鐘被調回去時，新的修改還是比它取代的內容新', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock);
    const storage = memoryStorage();
    const tab1 = openTab({ clock, server, storage });
    const tab2 = openTab({ clock, server, storage });
    await tab1.sync.start();
    await tab2.sync.start();
    tab1.edit({ zhuyin: 'ㄅ' });
    tab2.sync.storageChanged();
    await clock.advance(10);
    tab2.edit({ zhuyin: 'ㄆ' });
    tab1.sync.storageChanged();
    assert.equal(tab1.ui.state.zhuyin, 'ㄆ');
    await clock.advance(SAVE_DELAY_MS);
    assert.equal(server.record.zhuyin, 'ㄆ');
    clock.setBack(3_600_000);
    tab1.sync.storageChanged();
    tab1.edit({ zhuyin: 'ㄇ' });
    await clock.advance(SAVE_DELAY_MS);
    assert.equal(server.record.zhuyin, 'ㄇ', 'an edit made after the clock went back still wins over what it replaced');
    assert.equal(tab1.ui.state.zhuyin, 'ㄇ');
  });

  test('saved-state.json 被刪掉（204）時開著的頁面：切回來時把自己的內容存回去', async () => {
    const t = openTab();
    await t.sync.start();
    t.edit({ zhuyin: 'ㄇㄠ', options: '貓，狗' });
    await t.clock.advance(SAVE_DELAY_MS);
    t.server.record = null;
    await t.sync.check();
    assert.deepEqual([t.server.record.zhuyin, t.server.record.options], ['ㄇㄠ', '貓，狗']);
  });

  test('不是 server.py 送的頁面（純靜態主機）：完全不連線；改的記成 pending，之後用 server.py 打開時存進去', async () => {
    const clock = fakeClock();
    const storage = memoryStorage();
    const server = fakeServer(clock);
    let t = openTab({ clock, server, storage });
    await t.sync.start();
    t.edit({ zhuyin: 'ㄇㄠ', options: '貓' });
    await clock.advance(SAVE_DELAY_MS);
    assert.equal(server.record.zhuyin, 'ㄇㄠ');
    // 同一個網址這次是靜態主機送的（例如舊的 python -m http.server）
    const calls = [];
    t = openTab({ clock, storage, hasServer: false, fetch: (url, init) => { calls.push(init.method); throw new Error('no fetch'); } });
    await t.sync.start();
    assert.deepEqual(t.statuses, [['local', SYNC_MESSAGES.local]]);
    t.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ' });
    await clock.advance(10 * SAVE_DELAY_MS);
    await t.sync.check();
    await t.sync.flush();
    assert.deepEqual(calls, []);
    assert.deepEqual(pendingIn(storage), ['zhuyin']);
    // 別的瀏覽器在這之間只改了設定；這個瀏覽器再用 server.py 打開
    server.writeFromElsewhere({ settings: SETTINGS });
    t = openTab({ clock, server, storage });
    await t.sync.start();
    const merged = { zhuyin: 'ㄇㄠ，ㄍㄡˇ', options: '貓', settings: SETTINGS };
    assert.deepEqual(t.ui.state, merged);
    assert.deepEqual(content(server.record), merged);
    assert.deepEqual(pendingIn(storage), []);
    // 靜態主機上沒有改：再打開時用存檔的
    t = openTab({ clock, storage, hasServer: false, fetch: () => { throw new Error('no fetch'); } });
    await t.sync.start();
    server.writeFromElsewhere({ zhuyin: 'ㄅ', options: '八' });
    t = openTab({ clock, server, storage });
    await t.sync.start();
    assert.deepEqual([t.ui.state.zhuyin, t.ui.state.options], ['ㄅ', '八']);
  });

  test('用輸入法組字時：欄位裡還沒選好的注音不算修改、不會送出，那個欄位也不會被換掉；選好字（changed）才送', async () => {
    const t = openTab();
    await t.sync.start();
    t.edit({ options: '你好' });
    await t.clock.advance(SAVE_DELAY_MS);
    assert.equal(t.server.record.options, '你好');
    // 打了一個「，」（0.5 秒後要存），馬上開始組字：欄位裡是「你好，ㄊㄚ」
    t.edit({ options: '你好，' });
    t.ui.composing = true;
    t.ui.editing = 'options';
    t.ui.state = { ...t.ui.state, options: '你好，ㄊㄚ' };
    await t.clock.advance(3 * SAVE_DELAY_MS);
    await t.sync.flush(); // 分頁隱藏
    t.sync.storageChanged();
    assert.equal(t.server.record.options, '你好，', 'the committed text is saved');
    assert.ok(t.server.puts().every((c) => !c.body.options.includes('ㄊ')), 'the unfinished 注音 never is');
    assert.equal(stored(t.storage).options, '你好，');
    // 別的瀏覽器改了掉方塊區：組字中的欄位不換，其他的換
    t.server.writeFromElsewhere({ zhuyin: 'ㄋㄧˇ ㄏㄠˇ' });
    await t.sync.check();
    assert.deepEqual([t.ui.state.zhuyin, t.ui.state.options], ['ㄋㄧˇ ㄏㄠˇ', '你好，ㄊㄚ']);
    // 選好字
    t.ui.composing = false;
    t.edit({ options: '你好，他' });
    await t.clock.advance(SAVE_DELAY_MS);
    assert.deepEqual([t.server.record.zhuyin, t.server.record.options], ['ㄋㄧˇ ㄏㄠˇ', '你好，他']);
  });

  test('瀏覽器快取裡的靜態頁面（以前的 python -m http.server 送的）：不用快取再讀一次這一頁，現在是 server.py 送的就連存檔', async () => {
    const page = (marker) => new Response(`<!doctype html><meta name="zhuyin-drop-state" content="${marker}"><title>x</title>`, { status: 200, headers: { 'Content-Type': 'text/html' } });
    const cases = {
      'server.py now': [async () => page('server'), 'server'],
      'still static': [async () => page('local'), 'local'],
      404: [async () => new Response('x', { status: 404 }), 'local'],
      'network error': [async () => { throw new TypeError('Failed to fetch'); }, 'local'],
    };
    for (const [name, [answer, mode]] of Object.entries(cases)) {
      const clock = fakeClock();
      const server = fakeServer(clock);
      const calls = [];
      const t = openTab({
        clock,
        server,
        ui: fakeSetup(null, { zhuyin: 'ㄇㄠ', options: '貓', settings: SETTINGS }),
        hasServer: false,
        pageUrl: '/game/',
        fetch: (url, init) => {
          calls.push([url, init]);
          return url === '/game/' ? answer() : server.fetch(url, init);
        },
      });
      await t.sync.start();
      assert.equal(t.sync.debug().mode, mode, name);
      assert.deepEqual(calls[0][0], '/game/', name);
      assert.equal(calls[0][1].method, 'GET');
      assert.equal(calls[0][1].cache, 'no-store', 'not the cached copy again');
      assert.equal(calls[0][1].mode, 'same-origin');
      assert.equal(calls[0][1].redirect, 'manual');
      assert.equal(t.sync.debug().pageChecks, 1);
      if (mode === 'server') {
        assert.equal(t.status(), 'shared');
        assert.deepEqual(calls.slice(1).map(([url, init]) => [url, init.method]), [['api/state', 'GET'], ['api/state', 'PUT']]);
        assert.deepEqual(content(server.record), { zhuyin: 'ㄇㄠ', options: '貓', settings: SETTINGS }, 'the first browser\'s content becomes the save');
      } else {
        assert.equal(t.status(), 'local');
        assert.equal(calls.length, 1, `${name}: never requests api/state`);
      }
    }
    // 逾時：當成靜態主機
    const t = openTab({ hasServer: false, pageUrl: '/', fetch: (_url, init) => new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(new Error('abort')))) });
    const started = t.sync.start();
    await t.clock.advance(LOAD_TIMEOUT_MS);
    await started;
    assert.equal(t.status(), 'local');
    // 不是快取裡的頁面（pageUrl 沒給）：不再讀一次
    const calls = [];
    const fresh = openTab({ hasServer: false, fetch: (url) => { calls.push(url); throw new Error('no fetch'); } });
    await fresh.sync.start();
    assert.deepEqual(calls, []);
    assert.equal(fresh.sync.debug().pageChecks, 0);
  });

  test('同時好幾個 check（focus 和 visibilitychange 一起來）只 GET 一次', async () => {
    const t = openTab();
    await t.sync.start();
    await Promise.all([t.sync.check(), t.sync.check(), t.sync.check()]);
    assert.equal(t.server.gets(), 2);
  });

  test('每個請求：同一個網站的 api/state、不帶 cookie、不快取、不跟著轉址；PUT 帶 X-Zhuyin-Drop、JSON 標頭和六個欄位的修改時間', async () => {
    const t = openTab();
    await t.sync.start();
    t.edit({ zhuyin: 'ㄇㄠ' });
    await t.clock.advance(SAVE_DELAY_MS);
    await t.sync.check();
    assert.equal(STATE_URL, 'api/state');
    assert.ok(t.server.calls.length >= 3);
    for (const { url, init, body } of t.server.calls) {
      assert.equal(url, 'api/state');
      assert.equal(init.mode, 'same-origin');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.cache, 'no-store');
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal instanceof AbortSignal);
      if (init.method === 'PUT') {
        assert.deepEqual(init.headers, { 'Content-Type': 'application/json', 'X-Zhuyin-Drop': '1' });
        assert.deepEqual(Object.keys(body), ['version', 'zhuyin', 'options', 'settings', 'changedAt', 'edited']);
        assert.equal(body.version, STATE_VERSION);
        // 沒改過的區：從來沒有人改過（1970-01-01T00:00:00.002Z）
        const never = formatTime(NEVER_EDITED_TIME);
        assert.deepEqual(body.changedAt, { zhuyin: formatTime(T0), options: never, fallSeconds: never, totalBlocks: never, sound: never, optionOrder: never });
        assert.deepEqual(body.edited, ['zhuyin']);
      } else {
        assert.equal(init.method, 'GET');
        assert.equal(init.body, undefined);
      }
    }
  });

  test('存檔的兩個區都是以前的預設內容：換成現在的預設內容並存回去；只有一區是：照原樣', async () => {
    const [old] = PREVIOUS_DEFAULTS;
    let clock = fakeClock();
    let server = fakeServer(clock, makeRecord({ zhuyin: old.zhuyin, options: old.options, settings: SETTINGS }, T0 - 5000, T0 - 5000));
    let t = openTab({ clock, server });
    await t.sync.start();
    assert.deepEqual(t.ui.state, { zhuyin: DEFAULT_ZHUYIN, options: DEFAULT_OPTIONS, settings: SETTINGS });
    assert.deepEqual([server.record.zhuyin, server.record.options], [DEFAULT_ZHUYIN, DEFAULT_OPTIONS]);
    assert.equal(server.puts().length, 1);
    clock = fakeClock();
    server = fakeServer(clock, makeRecord({ zhuyin: old.zhuyin, options: '貓', settings: SETTINGS }, T0 - 5000, T0 - 5000));
    t = openTab({ clock, server });
    await t.sync.start();
    assert.deepEqual([t.ui.state.zhuyin, t.ui.state.options], [old.zhuyin, '貓']);
    assert.equal(server.puts().length, 0);
    // 切回來時拿到的也一樣
    server.writeFromElsewhere({ zhuyin: old.zhuyin, options: old.options });
    await t.sync.check();
    await clock.advance(SAVE_DELAY_MS);
    assert.deepEqual([t.ui.state.zhuyin, server.record.zhuyin], [DEFAULT_ZHUYIN, DEFAULT_ZHUYIN]);
    // 使用者自己打的不換（打字的時候內容不會跳掉）
    t.edit({ zhuyin: old.zhuyin, options: old.options });
    await clock.advance(SAVE_DELAY_MS);
    assert.deepEqual([t.ui.state.zhuyin, t.ui.state.options], [old.zhuyin, old.options]);
    assert.deepEqual(server.puts().at(-1).body.edited, ['zhuyin', 'options']);
    assert.equal(server.puts().at(-1).body.zhuyin, old.zhuyin);
  });

  test('第一次用這一版：localStorage 的內容照用；上一版記著「還沒存進去」的修改變成 pending（存進去，不會被存檔蓋掉）', async () => {
    const clock = fakeClock();
    // 上一版的 server.py 寫的存檔（version 1：每個欄位當成 1970 年改的）
    const server = fakeServer(clock, makeRecord({ zhuyin: 'ㄅ', options: '八', settings: SETTINGS }, 0, T0 - 10_000));
    const legacyBase = { updatedAt: T0 - 20_000, zhuyin: 'ㄅ', options: '八', settings: DEFAULT_SETTINGS };
    const storage = memoryStorage({
      [STORAGE_KEY]: JSON.stringify({ zhuyin: 'ㄅ，ㄆ', options: '八', settings: DEFAULT_SETTINGS }),
      [LEGACY_SYNC_KEY]: JSON.stringify({ unsynced: true, base: legacyBase }),
    });
    const t = openTab({ clock, server, storage });
    assert.deepEqual(pendingIn(storage), ['zhuyin']);
    assert.equal(stored(storage).sync.times.zhuyin, T0 - 20_000 + 1, 'no edit time was kept: right after the save it was based on');
    assert.equal(storage.data.has(LEGACY_SYNC_KEY), false, 'the old key is gone');
    await t.sync.start();
    assert.deepEqual(content(server.record), { zhuyin: 'ㄅ，ㄆ', options: '八', settings: SETTINGS });
    // 上一版：沒有還沒存進去的修改 → 存檔的
    const storage2 = memoryStorage({
      [STORAGE_KEY]: JSON.stringify({ zhuyin: 'ㄇ', options: '八', settings: DEFAULT_SETTINGS }),
      [LEGACY_SYNC_KEY]: JSON.stringify({ unsynced: false, base: legacyBase }),
    });
    const t2 = openTab({ clock, server, storage: storage2 });
    await t2.sync.start();
    assert.equal(t2.ui.state.zhuyin, 'ㄅ，ㄆ');
    // 壞掉的 localStorage：當成沒有
    for (const bad of ['{oops', '[1]', JSON.stringify({ zhuyin: 5, sync: { times: 'x', pending: 3 } })]) {
      const t3 = openTab({ clock, server, storage: memoryStorage({ [STORAGE_KEY]: bad, [LEGACY_SYNC_KEY]: '{oops' }) });
      await t3.sync.start();
      assert.deepEqual(content(t3.ui.state), content(server.record), bad);
    }
  });

  test('打完字馬上關掉分頁（keepalive 的 PUT 存進去了，但頁面沒等到回應）：之後 saved-state.json 換成比較舊的檔案，那個修改不會再蓋掉它', async () => {
    const copied = { zhuyin: 'ㄇㄠ，ㄍㄡˇ', options: '貓，狗', settings: { fallSeconds: 20, totalBlocks: 5, sound: false, optionOrder: 'fixed' } };
    for (const how of ['reopen', 'other tab', 'chain', 'not delivered']) {
      const clock = fakeClock();
      const server = fakeServer(clock);
      const storage = memoryStorage();
      let gone = false; // 頁面關掉了：送出去的請求照樣送到 server，回應沒有人收
      const x = openTab({ clock, server, storage, fetch: (url, init) => {
        const answer = server.fetch(url, init);
        if (!gone) return answer;
        answer.catch(() => {});
        return new Promise(() => {});
      } });
      await x.sync.start();
      x.edit({ zhuyin: 'ㄅㄚ', options: '八' });
      await clock.advance(SAVE_DELAY_MS);
      const tab2 = how === 'other tab' ? openTab({ clock, server, storage }) : null; // 同一個瀏覽器的另一個分頁，什麼都沒改
      if (tab2) await tab2.sync.start();
      x.edit({ zhuyin: 'ㄅㄚ，ㄆ' });
      gone = true;
      if (how === 'not delivered') server.down = true;
      x.sync.flush(); // Ctrl+W
      await settle();
      server.down = false;
      assert.equal(server.record.zhuyin, how === 'not delivered' ? 'ㄅㄚ' : 'ㄅㄚ，ㄆ', how);
      assert.deepEqual(pendingIn(storage), ['zhuyin'], `${how}: this browser does not know it was saved`);
      if (tab2) tab2.sync.storageChanged();
      if (how === 'chain') {
        // 別的瀏覽器後來又改了同一個區
        const y = openTab({ clock, server });
        await y.sync.start();
        y.edit({ zhuyin: 'ㄉㄚˋ' });
        await clock.advance(SAVE_DELAY_MS);
      }
      // 換成 A 電腦比較早存的檔案（README 的「手動」複製、還原的備份）；已經開著的別的瀏覽器切回來時換成它
      await clock.advance(60_000);
      server.record = makeRecord(copied, T0 - 3_600_000, T0 - 60_000);
      const b = openTab({ clock, server });
      await b.sync.start();
      assert.deepEqual(b.ui.state, copied);
      const back = tab2 ?? openTab({ clock, server, storage });
      if (tab2) await tab2.sync.check();
      else await back.sync.start();
      await b.sync.check();
      if (how === 'not delivered') {
        // 真的沒存進去的修改：照「最後改的算數」和複製過來的檔案比（這個修改比較晚）
        assert.equal(server.record.zhuyin, 'ㄅㄚ，ㄆ', how);
        assert.deepEqual(b.ui.state, { ...copied, zhuyin: 'ㄅㄚ，ㄆ' }, how);
      } else {
        assert.deepEqual(content(server.record), copied, how);
        assert.deepEqual(back.ui.state, copied, how);
        assert.deepEqual(b.ui.state, copied, `${how}: a browser that already showed the copy keeps it`);
        // 之後只存真的改的區
        back.edit({ options: '貓，狗，魚' });
        await clock.advance(SAVE_DELAY_MS);
        assert.deepEqual(content(server.record), { ...copied, options: '貓，狗，魚' }, how);
      }
      assert.deepEqual(pendingIn(storage), [], how);
    }
  });

  test('兩個瀏覽器的修改剛好是同一個時間（複製過來的檔案的時間比這台電腦的時鐘快）：後存進去的算數；讀存檔時打的字不會被拿掉，別的瀏覽器加的也留著', async () => {
    for (const how of ['typed while the GET was out', 'not refocused']) {
      // GET 還沒回來就打的字接在舊的內容上：X 加的「，ㄚ」和這裡加的「，ㄧ」不重疊，兩個都留著（打的字在最後面）
      const want = how === 'not refocused' ? 'ㄇㄠ，ㄧ' : 'ㄇㄠ，ㄚ，ㄧ';
      const clock = fakeClock();
      const server = fakeServer(clock);
      const x = openTab({ clock, server });
      const y = openTab({ clock, server });
      await x.sync.start();
      await y.sync.start();
      const ahead = T0 + 600_000; // 時鐘快 10 分鐘的電腦存的
      server.record = makeRecord({ zhuyin: 'ㄇㄠ', options: '貓', settings: SETTINGS }, ahead, ahead);
      await x.sync.check();
      await y.sync.check();
      x.edit({ zhuyin: 'ㄇㄠ，ㄚ' });
      await clock.advance(SAVE_DELAY_MS);
      assert.equal(server.record.zhuyin, 'ㄇㄠ，ㄚ');
      assert.equal(server.record.changedAt.zhuyin, formatTime(ahead + 1));
      await clock.advance(2000);
      let checking = null;
      let release;
      if (how === 'typed while the GET was out') {
        server.holdGets = new Promise((resolve) => { release = resolve; });
        checking = y.sync.check(); // 讀存檔很慢
        await settle();
      }
      y.edit({ zhuyin: 'ㄇㄠ，ㄧ' }); // 比較晚打的，修改的時間也是 ahead + 1
      if (checking) {
        server.holdGets = null;
        release();
        await checking;
        assert.equal(y.ui.state.zhuyin, want, `${how}: what was just typed stays`);
      }
      await clock.advance(SAVE_DELAY_MS);
      assert.equal(server.record.zhuyin, want, how);
      assert.equal(y.ui.state.zhuyin, want, how);
      assert.deepEqual(y.sync.debug().pending, [], how);
      await x.sync.check();
      assert.equal(x.ui.state.zhuyin, want, how);
    }
  });

  test('存檔裡的修改時間是最後一毫秒（9999-12-31T23:59:59.998Z）：之後每次修改都存得進去，畫面不會被換回去', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock, makeRecord({ zhuyin: 'ㄇㄠ', options: '貓', settings: SETTINGS }, { options: MAX_TIME - 1 }, T0));
    const t = openTab({ clock, server });
    await t.sync.start();
    for (const options of ['貓，狗', '貓，狗，魚', '貓']) {
      t.edit({ options });
      await clock.advance(SAVE_DELAY_MS);
      await t.sync.check();
      assert.equal(server.record.options, options);
      assert.equal(t.ui.state.options, options);
      assert.deepEqual(t.sync.debug().pending, []);
    }
    const other = openTab({ clock, server });
    await other.sync.start();
    assert.equal(other.ui.state.options, '貓');
  });

  test('分頁之間：拿掉了的 pending 修改，不會被還沒收到 storage 事件的分頁寫回來（rev）', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock);
    server.strict = true; // 還是前一版的 server.py：一樣新的修改不收
    const storage = memoryStorage();
    const tab1 = openTab({ clock, server, storage });
    const tab2 = openTab({ clock, server, storage });
    await tab1.sync.start();
    await tab2.sync.start();
    const ahead = T0 + 600_000;
    server.record = makeRecord({ zhuyin: 'ㄇㄠ', options: '貓', settings: SETTINGS }, ahead, ahead);
    await tab1.sync.check();
    tab2.sync.storageChanged();
    server.writeFromElsewhere({ zhuyin: 'ㄗ' }, ahead + 1); // 別的瀏覽器
    tab1.edit({ zhuyin: 'ㄅ' }); // 修改的時間也是 ahead + 1
    tab2.sync.storageChanged();
    const stale = storage.data.get(STORAGE_KEY); // 分頁 2 看到的
    assert.deepEqual(JSON.parse(stale).sync.pending, ['zhuyin']);
    await clock.advance(SAVE_DELAY_MS);
    assert.equal(tab1.ui.state.zhuyin, 'ㄗ', 'the server answered: handled');
    assert.deepEqual(pendingIn(storage), []);
    // 分頁 2 還沒收到事件就改了玩家選擇區（讀到的還是舊的 localStorage）
    const real = storage.getItem;
    storage.getItem = (k) => (k === STORAGE_KEY ? stale : real(k));
    tab2.edit({ options: '貓，狗' });
    storage.getItem = real;
    tab1.sync.storageChanged();
    tab2.sync.storageChanged();
    for (const tab of [tab1, tab2]) assert.deepEqual([tab.ui.state.zhuyin, tab.ui.state.options], ['ㄗ', '貓，狗']);
    assert.deepEqual(pendingIn(storage), ['options']);
    const text = storage.data.get(STORAGE_KEY);
    tab1.sync.storageChanged();
    tab2.sync.storageChanged();
    assert.equal(storage.data.get(STORAGE_KEY), text, 'no ping-pong');
  });

  test('快取裡的靜態頁面還在問自己是不是 server.py 送的：這時候切回來、分頁顯示、修改都不連 api/state', async () => {
    const page = (marker) => new Response(`<!doctype html><meta name="zhuyin-drop-state" content="${marker}">`, { status: 200, headers: { 'Content-Type': 'text/html' } });
    for (const marker of ['local', 'server']) {
      const clock = fakeClock();
      const server = fakeServer(clock);
      const calls = [];
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const t = openTab({
        clock,
        server,
        hasServer: false,
        pageUrl: '/zhuyin/',
        fetch: async (url, init) => {
          calls.push([url, init.method]);
          if (url !== '/zhuyin/') return server.fetch(url, init);
          await gate; // 很慢的網路
          return page(marker);
        },
      });
      const started = t.sync.start();
      await settle();
      await t.sync.check(); // focus、visibilitychange
      t.edit({ zhuyin: 'ㄇㄠ' });
      await clock.advance(2 * SAVE_DELAY_MS);
      t.sync.flush();
      assert.deepEqual(calls, [['/zhuyin/', 'GET']], marker);
      release();
      await started;
      if (marker === 'server') {
        assert.deepEqual(calls.slice(1), [['api/state', 'PUT']]);
        assert.equal(server.record.zhuyin, 'ㄇㄠ');
        assert.equal(t.status(), 'shared');
      } else {
        await t.sync.check();
        t.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ' });
        await clock.advance(10 * SAVE_DELAY_MS);
        assert.deepEqual(calls, [['/zhuyin/', 'GET']]);
        assert.equal(t.status(), 'local');
        assert.deepEqual(pendingIn(t.storage), ['zhuyin']);
      }
    }
  });

  test('saved-state.json 的文字裡有 \\r\\n（別的程式寫的、手動改的）：textarea 換成 \\n 不算修改，不會蓋掉別的瀏覽器後來的修改', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock, makeRecord({ zhuyin: 'ㄅ\r\nㄆ', options: '八\r爬', settings: SETTINGS }, T0 - 5000, T0 - 5000));
    const storage = memoryStorage();
    const ui = fakeSetup(storage);
    const plain = ui.apply;
    const lf = (v) => v.replace(/\r\n?/g, '\n');
    ui.apply = (state) => plain({ ...state, zhuyin: lf(state.zhuyin), options: lf(state.options) }); // 和 textarea 一樣
    const x = openTab({ clock, server, storage, ui });
    await x.sync.start();
    assert.deepEqual([x.ui.state.zhuyin, x.ui.state.options], ['ㄅ\nㄆ', '八\n爬']);
    const y = openTab({ clock, server });
    await y.sync.start();
    y.edit({ zhuyin: 'ㄇㄠ' });
    await clock.advance(SAVE_DELAY_MS);
    await x.sync.flush(); // X 的分頁隱藏（沒有打字）
    await x.sync.check(); // X 切回來
    assert.equal(x.sync.debug().puts, 0, 'no phantom edit');
    assert.equal(server.record.zhuyin, 'ㄇㄠ');
    assert.equal(x.ui.state.zhuyin, 'ㄇㄠ');
    await y.sync.check();
    assert.equal(y.ui.state.zhuyin, 'ㄇㄠ');
  });

  test('上一版的分頁還開著（更新遊戲資料夾以後沒重新整理）：它之後改的也存進去，不會被這一版的分頁蓋掉', async () => {
    for (const host of ['server.py', 'static']) {
      const clock = fakeClock();
      const server = fakeServer(clock, makeRecord({ zhuyin: 'ㄅㄚ', options: '八', settings: SETTINGS }, 0, T0 - 60_000));
      const storage = memoryStorage({
        [LEGACY_SYNC_KEY]: JSON.stringify({ unsynced: true, base: { updatedAt: T0 - 60_000, zhuyin: 'ㄅㄚ', options: '八', settings: SETTINGS } }),
      });
      const opts = host === 'static' ? { hasServer: false, fetch: () => { throw new Error('no fetch'); } } : {};
      // 上一版的分頁：每次修改把整個畫面寫進 zhuyinDrop.v3（沒有 sync），不看別的分頁寫的
      let screen = { zhuyin: 'ㄅㄚ', options: '八', settings: SETTINGS };
      const oldTabEdits = (patch) => {
        screen = { ...screen, ...patch, settings: { ...screen.settings, ...(patch.settings ?? {}) } };
        storage.setItem(STORAGE_KEY, JSON.stringify(screen));
        return storage.getItem(STORAGE_KEY);
      };
      oldTabEdits({ zhuyin: 'ㄅㄚ，ㄆ' }); // 這一版的分頁打開之前
      const t = openTab({ clock, server, storage, ...opts });
      await t.sync.start();
      assert.equal(t.ui.state.zhuyin, 'ㄅㄚ，ㄆ', host);
      // 這一版的分頁打開以後：上一版的分頁改了玩家選擇區
      await clock.advance(1000);
      t.sync.storageChanged(oldTabEdits({ options: '八，九' }));
      assert.equal(t.ui.state.options, '八，九', host);
      await clock.advance(SAVE_DELAY_MS);
      // 上一版的分頁存不進去（server.py 回 400，或靜態主機）：這一版的分頁替它存
      if (host === 'server.py') assert.equal(server.record.options, '八，九');
      // 這一版的分頁改了落下時間（上一版的分頁畫面上還是 7.5）
      t.edit({ settings: { fallSeconds: 20 } });
      await clock.advance(SAVE_DELAY_MS);
      // 上一版的分頁又改了掉方塊區；別的分頁在收到事件之前就寫了 localStorage（事件帶來的內容還是要合併）
      const mine = storage.getItem(STORAGE_KEY);
      const written = oldTabEdits({ zhuyin: 'ㄅㄚ，ㄆ，ㄇ' });
      storage.setItem(STORAGE_KEY, mine);
      t.sync.storageChanged(written);
      assert.equal(t.ui.state.zhuyin, 'ㄅㄚ，ㄆ，ㄇ', host);
      await clock.advance(SAVE_DELAY_MS);
      if (host === 'server.py') assert.equal(server.record.zhuyin, 'ㄅㄚ，ㄆ，ㄇ');
      else assert.deepEqual(pendingIn(storage).sort(), ['fallSeconds', 'options', 'zhuyin'], 'static: kept for later');
      // 這一版的分頁都關了以後，上一版的分頁又改了一次，然後也關掉
      oldTabEdits({ options: '八，九，十' });
      const again = openTab({ clock, server, storage, ...opts });
      await again.sync.start();
      const expected = { zhuyin: 'ㄅㄚ，ㄆ，ㄇ', options: '八，九，十', settings: { ...SETTINGS, fallSeconds: 20 } };
      assert.deepEqual(again.ui.state, expected, host);
      if (host === 'server.py') assert.deepEqual(content(server.record), expected, host);
      else assert.deepEqual(pendingIn(storage).sort(), ['fallSeconds', 'options', 'zhuyin'], host);
    }
  });

  test('上一版留下來、還沒存進去的修改：別的瀏覽器升級以後才改的同一個區算數（最後改的算數）；沒有人改的區照樣存進去', async () => {
    const clock = fakeClock();
    // X 用上一版存過 ㄅ／八，server.py 停了的時候改了兩個區（存不進去），關掉
    const server = fakeServer(clock, makeRecord({ zhuyin: 'ㄅ', options: '八，貓，狗', settings: SETTINGS }, 0, T0 - 60_000));
    const x = memoryStorage({
      [STORAGE_KEY]: JSON.stringify({ zhuyin: 'ㄇㄠ', options: '八，貓，狗，魚', settings: SETTINGS }),
      [LEGACY_SYNC_KEY]: JSON.stringify({ unsynced: true, base: { updatedAt: T0 - 60_000, zhuyin: 'ㄅ', options: '八，貓，狗', settings: SETTINGS } }),
    });
    // 升級以後 Z 先改了掉方塊區
    await clock.advance(30_000);
    const z = openTab({ clock, server });
    await z.sync.start();
    z.edit({ zhuyin: 'ㄍㄡˇ' });
    await clock.advance(SAVE_DELAY_MS);
    assert.equal(server.record.zhuyin, 'ㄍㄡˇ');
    // X 再打開：Z 比較晚改的掉方塊區留著，X 的玩家選擇區（沒有人改）存進去
    await clock.advance(30_000);
    const t = openTab({ clock, server, storage: x });
    await t.sync.start();
    assert.deepEqual([server.record.zhuyin, server.record.options], ['ㄍㄡˇ', '八，貓，狗，魚']);
    assert.deepEqual([t.ui.state.zhuyin, t.ui.state.options], ['ㄍㄡˇ', '八，貓，狗，魚']);
    await z.sync.check();
    assert.deepEqual([z.ui.state.zhuyin, z.ui.state.options], ['ㄍㄡˇ', '八，貓，狗，魚']);

    // 一直是用靜態主機打開的（上一版沒看過存檔，base 沒有 updatedAt）：不知道誰比較晚，當成打開這一版時改的
    const saved = fakeServer(clock, makeRecord({ zhuyin: 'ㄧ，ㄦ', options: '一，二', settings: SETTINGS }, T0 - 2 * 86_400_000, T0 - 2 * 86_400_000));
    const s = memoryStorage({
      [STORAGE_KEY]: JSON.stringify({ zhuyin: DEFAULT_ZHUYIN, options: '一，二，三', settings: DEFAULT_SETTINGS }),
      [LEGACY_SYNC_KEY]: JSON.stringify({ unsynced: true, base: { updatedAt: null, zhuyin: DEFAULT_ZHUYIN, options: DEFAULT_OPTIONS, settings: DEFAULT_SETTINGS } }),
    });
    const w = openTab({ clock, server: saved, storage: s });
    await w.sync.start();
    assert.deepEqual([saved.record.zhuyin, saved.record.options], ['ㄧ，ㄦ', '一，二，三']);
  });
});

describe('還沒有 server.py 的版本留下的內容', { timeout: 10_000 }, () => {
  /** 還沒有 server.py 的版本（只有 localStorage）存的 zhuyinDrop.v3：只有內容，沒有 sync，也沒有 zhuyinDrop.sync。 */
  const OLD = { zhuyin: 'ㄇㄠ，ㄍㄡˇ', options: '貓，狗', settings: { ...DEFAULT_SETTINGS, fallSeconds: 14 } };
  const oldBrowser = () => memoryStorage({ [STORAGE_KEY]: JSON.stringify(OLD) });

  test('別的瀏覽器先做出存檔（只改了掉方塊區）：存檔裡沒有人改過的區換成這個瀏覽器的內容，改過的區照存檔的', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock);
    const edge = openTab({ clock, server });
    await edge.sync.start();
    edge.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ，ㄩˊ' });
    await clock.advance(SAVE_DELAY_MS);
    assert.equal(server.record.changedAt.options, formatTime(NEVER_EDITED_TIME), 'nobody edited 玩家選擇區');
    await clock.advance(60_000);
    const storage = oldBrowser();
    const chrome = openTab({ clock, server, storage });
    assert.deepEqual(stored(storage).sync.legacy, ['zhuyin', 'options', 'fallSeconds'], 'what differs from the defaults was edited');
    assert.deepEqual(pendingIn(storage), [], 'but not sent before it is compared with the file');
    await chrome.sync.start();
    const expected = { zhuyin: 'ㄇㄠ，ㄍㄡˇ，ㄩˊ', options: '貓，狗', settings: OLD.settings };
    assert.deepEqual(content(server.record), expected);
    assert.deepEqual(content(chrome.ui.state), expected);
    assert.deepEqual(pendingIn(storage), []);
    assert.equal(chrome.status(), 'shared');
    await edge.sync.check();
    assert.deepEqual(content(edge.ui.state), expected);
    // 之後這個區的修改照樣是最後改的算數
    chrome.edit({ zhuyin: 'ㄇㄠ' });
    await clock.advance(SAVE_DELAY_MS);
    assert.equal(server.record.zhuyin, 'ㄇㄠ');
  });

  test('還沒有存檔：這個瀏覽器的內容變成存檔；存檔的每個區都改過（例如從別台電腦複製過來的）：都照存檔的', async () => {
    const clock = fakeClock();
    const none = fakeServer(clock);
    const first = openTab({ clock, server: none, storage: oldBrowser() });
    await first.sync.start();
    assert.deepEqual(content(none.record), OLD);

    const copied = fakeServer(clock, makeRecord({ zhuyin: 'ㄧ，ㄦ', options: '一，二', settings: SETTINGS }, T0 - 86_400_000, T0 - 86_400_000));
    const storage = oldBrowser();
    const t = openTab({ clock, server: copied, storage });
    await t.sync.start();
    assert.deepEqual(content(copied.record), { zhuyin: 'ㄧ，ㄦ', options: '一，二', settings: SETTINGS });
    assert.deepEqual(content(t.ui.state), content(copied.record));
    assert.deepEqual(pendingIn(storage), []);

    // 和預設內容一樣的區不算改過：一直是預設內容的瀏覽器不會換掉存檔
    const plain = memoryStorage({ [STORAGE_KEY]: JSON.stringify(DEFAULTS) });
    const p = openTab({ clock, server: none, storage: plain });
    assert.deepEqual(pendingIn(plain), []);
    await p.sync.start();
    assert.deepEqual(content(none.record), OLD);
  });

  test('兩個瀏覽器（或同一個瀏覽器的兩個網址、兩台電腦）都有舊版的內容：先打開的那個的內容變成存檔，之後打開的用存檔的', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock);
    const chrome = openTab({ clock, server, storage: oldBrowser() });
    await chrome.sync.start();
    assert.deepEqual(content(server.record), OLD, 'no file yet: the first browser\'s content');
    // Edge：舊版時打的是別的內容，設定沒動過，只關了音效
    await clock.advance(60_000);
    const edgeOld = { zhuyin: 'ㄅㄚ，ㄇㄚ', options: '八，媽', settings: { ...DEFAULT_SETTINGS, sound: false } };
    const edgeStorage = memoryStorage({ [STORAGE_KEY]: JSON.stringify(edgeOld) });
    const edge = openTab({ clock, server, storage: edgeStorage });
    await edge.sync.start();
    // 兩個區和落下時間：存檔裡已經有 Chrome 的內容；音效：沒有人改過（還是預設的），用 Edge 的
    const expected = { zhuyin: OLD.zhuyin, options: OLD.options, settings: { ...OLD.settings, sound: false } };
    assert.deepEqual(content(server.record), expected);
    assert.deepEqual(content(edge.ui.state), expected);
    assert.deepEqual(pendingIn(edgeStorage), []);
    assert.equal(stored(edgeStorage).sync.legacy, undefined, 'compared with the file once');
    await chrome.sync.check();
    assert.deepEqual(content(chrome.ui.state), expected, 'Chrome keeps its lists');
    // 重新打開 Edge：不會再拿舊的內容出來
    const again = openTab({ clock, server, storage: edgeStorage });
    await again.sync.start();
    assert.deepEqual(content(server.record), expected);

    // 把整個資料夾（有 saved-state.json）複製到另一台電腦：那台電腦的瀏覽器也有舊版的內容 → 用複製過來的
    const laptop = fakeServer(clock, structuredClone(server.record));
    const lt = openTab({ clock, server: laptop, storage: memoryStorage({ [STORAGE_KEY]: JSON.stringify(edgeOld) }) });
    await lt.sync.start();
    assert.deepEqual(content(laptop.record), expected);
    assert.deepEqual(content(lt.ui.state), expected);
  });

  test('舊版的內容補進沒有人改過的區以後，另一個有舊版內容的瀏覽器不會換掉它（一樣不知道是什麼時候改的）', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock);
    // 新的瀏覽器先做出存檔：只改了掉方塊區
    const fresh = openTab({ clock, server });
    await fresh.sync.start();
    fresh.edit({ zhuyin: 'ㄩˊ' });
    await clock.advance(SAVE_DELAY_MS);
    // Chrome（舊版的內容）：補進玩家選擇區和落下時間
    const chrome = openTab({ clock, server, storage: oldBrowser() });
    await chrome.sync.start();
    const expected = { zhuyin: 'ㄩˊ', options: OLD.options, settings: OLD.settings };
    assert.deepEqual(content(server.record), expected);
    // Edge（也有舊版的內容）：存檔裡的都是有人放進去的，照存檔的（沒有要補的區：不寫存檔）
    const puts = server.puts().length;
    const edge = openTab({ clock, server, storage: memoryStorage({ [STORAGE_KEY]: JSON.stringify({ zhuyin: 'ㄅㄚ', options: '八', settings: { ...DEFAULT_SETTINGS, fallSeconds: 5 } }) }) });
    await edge.sync.start();
    assert.deepEqual(content(server.record), expected);
    assert.deepEqual(content(edge.ui.state), expected);
    assert.equal(server.puts().length, puts);
    await chrome.sync.check();
    assert.deepEqual(content(chrome.ui.state), expected);

    // 有人用新版把設定改回預設值（例如音效關了又打開）：那是真的修改，舊版的內容不會換掉它
    fresh.edit({ settings: { sound: false } });
    await clock.advance(SAVE_DELAY_MS);
    fresh.edit({ settings: { sound: true } });
    await clock.advance(SAVE_DELAY_MS);
    const before = server.puts().length;
    const firefox = openTab({ clock, server, storage: memoryStorage({ [STORAGE_KEY]: JSON.stringify({ ...OLD, settings: { ...OLD.settings, sound: false } }) }) });
    await firefox.sync.start();
    assert.equal(server.record.settings.sound, true);
    assert.deepEqual(content(firefox.ui.state), expected);
    assert.equal(server.puts().length, before, 'nothing to fill: no write');
  });

  test('存檔裡的內容沒有修改的時間（上一版 server.py 的 version 1 存檔、或那時候整份存進去的）：照存檔的，只有還是預設內容的區用這個瀏覽器的', async () => {
    const clock = fakeClock();
    const lists = { zhuyin: 'ㄇㄠ，ㄍㄡˇ，ㄩˊ', options: '貓，狗，魚', settings: DEFAULT_SETTINGS };
    const edgeOld = { zhuyin: 'ㄅㄚ', options: '八', settings: { ...DEFAULT_SETTINGS, fallSeconds: 14 } };
    for (const chromeEditsFirst of [false, true]) {
      const server = fakeServer(clock, makeRecord(lists, 0, T0 - 86_400_000));
      if (chromeEditsFirst) {
        // Chrome 先用新版加了一組：掉方塊區有修改的時間，玩家選擇區還是沒有
        const chrome = openTab({ clock, server, storage: memoryStorage() });
        await chrome.sync.start();
        chrome.edit({ zhuyin: `${lists.zhuyin}，ㄋㄧㄡˊ` });
        await clock.advance(SAVE_DELAY_MS);
      }
      const zhuyin = server.record.zhuyin;
      const edge = openTab({ clock, server, storage: memoryStorage({ [STORAGE_KEY]: JSON.stringify(edgeOld) }) });
      await edge.sync.start();
      const expected = { zhuyin, options: lists.options, settings: edgeOld.settings };
      assert.deepEqual(content(server.record), expected, `chromeEditsFirst=${chromeEditsFirst}`);
      assert.deepEqual(content(edge.ui.state), expected, `chromeEditsFirst=${chromeEditsFirst}`);
    }
  });

  test('還沒看過存檔（打開時讀不到、server.py 停了）：舊版的內容不會送出（分頁隱藏、關掉時也一樣），之後讀到存檔才比', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock, makeRecord({ zhuyin: 'ㄧ，ㄦ', options: '一，二', settings: DEFAULT_SETTINGS }, 0, T0 - 86_400_000));
    server.down = true;
    const storage = oldBrowser();
    const t = openTab({ clock, server, storage });
    await t.sync.start();
    assert.equal(t.status(), 'failed');
    server.down = false;
    assert.equal(t.sync.flush(), undefined, 'nothing to send yet');
    // 這時候改了落下時間：只送這個區
    t.edit({ settings: { fallSeconds: 20 } });
    await t.sync.flush();
    assert.deepEqual(server.puts().map((c) => c.body.edited), [['fallSeconds']]);
    assert.deepEqual(content(server.record), { zhuyin: 'ㄧ，ㄦ', options: '一，二', settings: { ...DEFAULT_SETTINGS, fallSeconds: 20 } });
    assert.deepEqual(content(t.ui.state), content(server.record), 'the file\'s lists, read with the answer');
    // 關掉以後再打開：也不會拿舊的內容出來
    const again = openTab({ clock, server, storage });
    await again.sync.start();
    assert.deepEqual([server.record.zhuyin, server.record.options], ['ㄧ，ㄦ', '一，二']);
  });

  test('前一版（07de30e）把舊版的內容記成 1970-01-01T00:00:00.001Z 的 pending 修改、還沒存進去：先和存檔比，不會換掉存檔裡的內容', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock, makeRecord({ zhuyin: 'ㄧ，ㄦ', options: DEFAULT_OPTIONS, settings: DEFAULT_SETTINGS }, 0, T0 - 86_400_000));
    const times = Object.fromEntries(FIELDS.map((k) => [k, 0]));
    const storage = memoryStorage({
      [STORAGE_KEY]: JSON.stringify({ ...OLD, sync: { times: { ...times, zhuyin: 1, options: 1, fallSeconds: 1 }, revs: { ...times, zhuyin: 1, options: 1, fallSeconds: 1 }, pending: ['zhuyin', 'options', 'fallSeconds'] } }),
    });
    const t = openTab({ clock, server, storage });
    await t.sync.start();
    // 掉方塊區：存檔裡有內容 → 存檔的；玩家選擇區、落下時間：沒有人改過 → 這個瀏覽器的
    const expected = { zhuyin: 'ㄧ，ㄦ', options: OLD.options, settings: OLD.settings };
    assert.deepEqual(content(server.record), expected);
    assert.deepEqual(content(t.ui.state), expected);
    assert.deepEqual(pendingIn(storage), []);
  });
});

describe('自動合併猜不出來的時候問使用者用哪一份（兩份都留著，選了才用）', { timeout: 10_000 }, () => {
  const CHROME_OLD = { zhuyin: 'ㄇㄠ，ㄍㄡˇ，ㄩˊ', options: '貓，狗，魚', settings: { ...DEFAULT_SETTINGS, fallSeconds: 14 } };
  const EDGE_OLD = { zhuyin: 'ㄅㄚ', options: '八', settings: DEFAULT_SETTINGS };
  /** 還沒有 server.py 的版本留下的 zhuyinDrop.v3（只有內容）。 */
  const oldContent = (v3) => memoryStorage({ [STORAGE_KEY]: JSON.stringify(v3) });
  const methods = (server, from = 0) => server.calls.slice(from).map((c) => c.init.method);

  test('兩個瀏覽器都有舊版的清單（常用的瀏覽器還在跑快取裡的舊版，另一個先打開新版、做了存檔）：之後打開的問用哪一份，選了才用', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock);
    const edge = openTab({ clock, server, storage: oldContent(EDGE_OLD) });
    await edge.sync.start();
    assert.deepEqual(content(server.record), EDGE_OLD, 'no file yet: Edge\'s content');
    assert.equal(server.record.changedAt.zhuyin, formatTime(CARRIED_TIME), 'old content: edit time unknown, not compared with any file');
    assert.equal(edge.sync.conflicts(), null);
    await clock.advance(60_000);
    const chromeStorage = oldContent(CHROME_OLD);
    const chrome = openTab({ clock, server, storage: chromeStorage });
    await chrome.sync.start();
    // 落下時間：存檔裡沒有人改過 → 補進去；兩個區：看不出哪一份比較新 → 問。畫面上先是存檔的，Chrome 的那一份留著、不送出
    const info = chrome.sync.conflicts();
    assert.deepEqual(info.fields, ['zhuyin', 'options']);
    assert.deepEqual(info.reasons, ['legacy']);
    assert.deepEqual(info.mine, CHROME_OLD);
    assert.deepEqual(info.file, { ...EDGE_OLD, settings: CHROME_OLD.settings });
    assert.deepEqual(chrome.asked.at(-1), info, 'the page was told');
    assert.deepEqual(content(chrome.ui.state), info.file);
    assert.deepEqual(content(server.record), info.file);
    assert.deepEqual(pendingIn(chromeStorage), []);
    // 沒選就關掉、再打開：還是問（兩份都還在）
    const again = openTab({ clock, server, storage: chromeStorage });
    await again.sync.start();
    assert.deepEqual(again.sync.conflicts(), info);
    // 選 Chrome 的：存進去；同一個瀏覽器的另一個分頁也不用再問
    await again.sync.resolve('mine');
    assert.deepEqual(content(server.record), CHROME_OLD);
    assert.deepEqual(content(again.ui.state), CHROME_OLD);
    assert.equal(again.sync.conflicts(), null);
    assert.equal(again.asked.at(-1), null);
    chrome.sync.storageChanged();
    assert.equal(chrome.sync.conflicts(), null);
    assert.deepEqual(content(chrome.ui.state), CHROME_OLD);
    // Edge 切回來：存檔的（Chrome 的），不用問；之後再打開 Chrome 也不會再問
    await edge.sync.check();
    assert.deepEqual(content(edge.ui.state), CHROME_OLD);
    assert.equal(edge.sync.conflicts(), null);
    const later = openTab({ clock, server, storage: chromeStorage });
    await later.sync.start();
    assert.equal(later.sync.conflicts(), null);
    assert.deepEqual(content(server.record), CHROME_OLD);

    // 筆電也有舊版的清單，複製過去的資料夾裡有存檔：問；選遊戲資料夾的 → 筆電的舊清單不再用、不再問
    const laptop = fakeServer(clock, structuredClone(server.record));
    const laptopStorage = oldContent(EDGE_OLD);
    const lt = openTab({ clock, server: laptop, storage: laptopStorage });
    await lt.sync.start();
    assert.deepEqual(lt.sync.conflicts()?.mine, { ...EDGE_OLD, settings: CHROME_OLD.settings });
    assert.equal(lt.sync.resolve('file'), undefined, 'nothing to save');
    assert.equal(lt.sync.conflicts(), null);
    assert.deepEqual(content(lt.ui.state), CHROME_OLD);
    const lt2 = openTab({ clock, server: laptop, storage: laptopStorage });
    await lt2.sync.start();
    assert.equal(lt2.sync.conflicts(), null);
    assert.deepEqual(content(laptop.record), CHROME_OLD);
  });

  test('快取裡的舊版頁面（或沒重新整理的舊版分頁）在更新以後改的區，別的瀏覽器也改了：問，不會因為不知道修改的時間就不見', async () => {
    for (const choice of ['mine', 'file']) {
      const clock = fakeClock();
      const server = fakeServer(clock);
      // Edge 先打開新版（Chrome 還在跑快取裡的舊版，還沒有存檔）：看到預設內容，加了一組
      const edge = openTab({ clock, server });
      await edge.sync.start();
      edge.edit({ zhuyin: `${DEFAULT_ZHUYIN}，ㄋㄧㄡˊ` });
      await clock.advance(SAVE_DELAY_MS);
      // 之後 Chrome 的舊版頁面改了兩個區（只寫進 localStorage），重新整理換成新版
      await clock.advance(60_000);
      const chrome = openTab({ clock, server, storage: oldContent({ zhuyin: 'ㄇㄠ，ㄍㄡˇ，ㄩˊ', options: '貓，狗', settings: DEFAULT_SETTINGS }) });
      await chrome.sync.start();
      // 玩家選擇區：存檔裡沒有人改過 → 補進去；掉方塊區：兩邊都改了 → 問（兩個區一起列出來，看得出配不配）
      const info = chrome.sync.conflicts();
      assert.deepEqual(info.fields, ['zhuyin']);
      assert.deepEqual([info.mine.zhuyin, info.mine.options], ['ㄇㄠ，ㄍㄡˇ，ㄩˊ', '貓，狗']);
      assert.deepEqual([info.file.zhuyin, info.file.options], [`${DEFAULT_ZHUYIN}，ㄋㄧㄡˊ`, '貓，狗']);
      assert.deepEqual([server.record.zhuyin, server.record.options], [`${DEFAULT_ZHUYIN}，ㄋㄧㄡˊ`, '貓，狗']);
      await chrome.sync.resolve(choice);
      const zhuyin = choice === 'mine' ? 'ㄇㄠ，ㄍㄡˇ，ㄩˊ' : `${DEFAULT_ZHUYIN}，ㄋㄧㄡˊ`;
      assert.equal(server.record.zhuyin, zhuyin, choice);
      assert.equal(chrome.ui.state.zhuyin, zhuyin, choice);
      await edge.sync.check();
      assert.deepEqual([edge.ui.state.zhuyin, edge.ui.state.options], [zhuyin, '貓，狗'], choice);
      assert.equal(chrome.sync.conflicts(), null);
    }
  });

  test('上一版的分頁在更新以後改的（上一版沒有記修改的時間）：先讀存檔，那個區之後沒有人改過才存進去；別的地方改過了 → 問', async () => {
    const clock = fakeClock();
    const base = { updatedAt: T0 - 60_000, zhuyin: 'ㄇㄠ，ㄍㄡˇ', options: '貓，狗', settings: SETTINGS };
    const server = fakeServer(clock, makeRecord(base, T0 - 60_000, T0 - 60_000));
    // 更新以後 Edge 在掉方塊區加了一組
    const edge = openTab({ clock, server });
    await edge.sync.start();
    edge.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ，ㄋㄧㄡˊ' });
    await clock.advance(SAVE_DELAY_MS);
    // 之後 Chrome 還開著的上一版分頁（存不進去）在兩個區各加了一組；重新整理換成新版
    await clock.advance(60_000);
    const storage = memoryStorage({
      [STORAGE_KEY]: JSON.stringify({ zhuyin: 'ㄇㄠ，ㄍㄡˇ，ㄩˊ', options: '貓，狗，魚', settings: SETTINGS }),
      [LEGACY_SYNC_KEY]: JSON.stringify({ unsynced: true, base }),
    });
    const from = server.calls.length;
    const chrome = openTab({ clock, server, storage });
    await chrome.sync.start();
    assert.deepEqual(methods(server, from), ['GET', 'PUT'], 'compared with the file before anything is sent');
    // 玩家選擇區：存檔還是上一版看過的 → 存進去（當成現在改的）；掉方塊區：Edge 之後改了 → 問
    assert.equal(server.record.options, '貓，狗，魚');
    assert.equal(parseTime(server.record.changedAt.options), T0 + 60_000 + SAVE_DELAY_MS);
    const info = chrome.sync.conflicts();
    assert.deepEqual(info.fields, ['zhuyin']);
    assert.deepEqual([info.mine.zhuyin, info.file.zhuyin], ['ㄇㄠ，ㄍㄡˇ，ㄩˊ', 'ㄇㄠ，ㄍㄡˇ，ㄋㄧㄡˊ']);
    assert.equal(server.record.zhuyin, 'ㄇㄠ，ㄍㄡˇ，ㄋㄧㄡˊ');
    await chrome.sync.resolve('mine');
    assert.equal(server.record.zhuyin, 'ㄇㄠ，ㄍㄡˇ，ㄩˊ');

    // 這一版的分頁都關了以後，上一版的分頁才改的（時間也是猜的）：別的瀏覽器之後改了同一個區 → 問；另一個區照樣存進去
    const clock2 = fakeClock();
    const server2 = fakeServer(clock2);
    const s2 = memoryStorage();
    const head = openTab({ clock: clock2, server: server2, storage: s2 });
    await head.sync.start();
    head.edit({ zhuyin: 'ㄅ', options: '八' });
    await clock2.advance(SAVE_DELAY_MS);
    const oldTabScreen = JSON.parse(s2.getItem(OLD_TAB_KEY)).values;
    // 上一版的分頁（打開這一版之前就開著）寫的：整個畫面，沒有 sync
    s2.setItem(STORAGE_KEY, JSON.stringify(fromFields({ ...oldTabScreen, zhuyin: `${oldTabScreen.zhuyin}，ㄆ`, sound: false })));
    await clock2.advance(60_000);
    const other = openTab({ clock: clock2, server: server2 });
    await other.sync.start();
    other.edit({ zhuyin: 'ㄅ，ㄇ' });
    await clock2.advance(SAVE_DELAY_MS);
    const reopened = openTab({ clock: clock2, server: server2, storage: s2 });
    await reopened.sync.start();
    assert.deepEqual(reopened.sync.conflicts()?.fields, ['zhuyin']);
    assert.equal(reopened.sync.conflicts().mine.zhuyin, `${oldTabScreen.zhuyin}，ㄆ`);
    assert.deepEqual([server2.record.zhuyin, server2.record.options, server2.record.settings.sound], ['ㄅ，ㄇ', '八', false]);
  });

  test('整個遊戲資料夾換過（saved-state.json 不見了），內容比較舊的瀏覽器先打開、做了存檔：比較新的瀏覽器不會被換掉——沒有人改過的區送回去，其他的問', async () => {
    for (const how of ['open', 'pending edit at open', 'no seen (previous version)', 'newest first']) {
      const clock = fakeClock();
      const server = fakeServer(clock);
      const edgeStorage = memoryStorage();
      const chromeStorage = memoryStorage();
      const edge = openTab({ clock, server, storage: edgeStorage });
      await edge.sync.start();
      edge.edit({ zhuyin: 'ㄅㄚ', options: '八' });
      await clock.advance(SAVE_DELAY_MS);
      await clock.advance(60_000);
      const chrome = openTab({ clock, server, storage: chromeStorage });
      await chrome.sync.start();
      chrome.edit({ zhuyin: 'ㄅㄚ，ㄇㄚ', options: '八，媽', settings: { fallSeconds: 14 } });
      await clock.advance(SAVE_DELAY_MS);
      let newest = content(server.record);
      if (how === 'pending edit at open') {
        // Chrome 最後改的沒存成（server.py 停了）：下次打開時先送（PUT）
        server.down = true;
        chrome.edit({ settings: { sound: false } });
        await clock.advance(SAVE_DELAY_MS);
        server.down = false;
        newest = { ...newest, settings: { ...newest.settings, sound: false } };
      }
      if (how === 'no seen (previous version)') chromeStorage.data.delete(SEEN_KEY);
      // 資料夾換成新版（Finder 的「取代」）：saved-state.json 不見了，server.py 重新啟動（沒有記著的存檔）
      await clock.advance(86_400_000);
      server.record = null;
      server.handled.clear();
      if (how === 'newest first') {
        const chrome2 = openTab({ clock, server, storage: chromeStorage });
        await chrome2.sync.start();
        const edge2 = openTab({ clock, server, storage: edgeStorage });
        await edge2.sync.start();
        assert.equal(edge2.sync.conflicts(), null, 'Edge\'s lists are older: nothing to ask');
        assert.deepEqual(content(edge2.ui.state), newest);
        assert.deepEqual(content(server.record), newest);
        continue;
      }
      // 先打開的是很久沒用的 Edge：它的內容變成存檔
      const edge2 = openTab({ clock, server, storage: edgeStorage });
      await edge2.sync.start();
      assert.deepEqual([server.record.zhuyin, server.record.options, server.record.settings.fallSeconds], ['ㄅㄚ', '八', 12]);
      const chrome2 = openTab({ clock, server, storage: chromeStorage });
      await chrome2.sync.start();
      // 落下時間：存檔裡沒有人改過 → Chrome 的送回去（不用問）；兩個區：存檔裡的比 Chrome 的舊 → 問
      assert.equal(server.record.settings.fallSeconds, 14, how);
      const info = chrome2.sync.conflicts();
      assert.deepEqual(info?.fields, ['zhuyin', 'options'], how);
      assert.deepEqual(info.reasons, ['older'], how);
      assert.deepEqual([info.mine.zhuyin, info.mine.options, info.file.zhuyin, info.file.options], ['ㄅㄚ，ㄇㄚ', '八，媽', 'ㄅㄚ', '八'], how);
      await chrome2.sync.resolve('mine');
      assert.deepEqual(content(server.record), newest, how);
      await edge2.sync.check();
      assert.deepEqual(content(edge2.ui.state), newest, how);
      assert.equal(edge2.sync.conflicts(), null, how);
    }
  });

  test('存檔裡從來沒有人改過的區不會換掉這個瀏覽器的內容（前一版當成靜態頁面打開過、把舊版的內容記成沒有修改時間的）', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock);
    // 901c09e、5ed3f10 用靜態主機打開時把舊版的內容轉成它的格式：每個欄位都是 1970 年、不是 pending
    const zero = Object.fromEntries(FIELDS.map((k) => [k, 0]));
    const storage = memoryStorage({ [STORAGE_KEY]: JSON.stringify({ zhuyin: DEFAULT_ZHUYIN, options: '八，九', settings: { ...DEFAULT_SETTINGS, fallSeconds: 14 }, sync: { times: zero, pending: [] } }) });
    // 新的瀏覽器先做出存檔：只改了掉方塊區
    const chrome = openTab({ clock, server });
    await chrome.sync.start();
    chrome.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ' });
    await clock.advance(SAVE_DELAY_MS);
    const edge = openTab({ clock, server, storage });
    await edge.sync.start();
    const expected = { zhuyin: 'ㄇㄠ，ㄍㄡˇ', options: '八，九', settings: { ...DEFAULT_SETTINGS, fallSeconds: 14 } };
    assert.deepEqual(content(server.record), expected);
    assert.deepEqual(content(edge.ui.state), expected);
    assert.equal(edge.sync.conflicts(), null);
    await chrome.sync.check();
    assert.deepEqual(content(chrome.ui.state), expected);
  });

  test('放回去的比較舊的檔案（還原備份、從別台電腦複製）照用、不問（切回來或直接改都一樣）；還記著還原以前內容的瀏覽器在存檔又寫過以後才打開：問，不會把舊的放回去', async () => {
    for (const how of ['focus', 'edit']) {
      const clock = fakeClock();
      const server = fakeServer(clock);
      const a = openTab({ clock, server });
      await a.sync.start();
      a.edit({ zhuyin: 'ㄅㄚ', options: '八' });
      await clock.advance(SAVE_DELAY_MS);
      const zStorage = memoryStorage();
      const z = openTab({ clock, server, storage: zStorage });
      await z.sync.start();
      const wStorage = memoryStorage();
      const w = openTab({ clock, server, storage: wStorage });
      await w.sync.start();
      wStorage.data.delete(SEEN_KEY); // 前一版存的資料：沒有記看過的最後一份存檔
      await clock.advance(60_000);
      const backup = { zhuyin: 'ㄇㄠ，ㄍㄡˇ', options: '貓，狗', settings: SETTINGS };
      server.record = makeRecord(backup, T0 - 3_600_000, T0 - 60_000);
      const w2 = openTab({ clock, server, storage: wStorage });
      await w2.sync.start();
      assert.equal(w2.sync.conflicts(), null, `${how}: older than anything this browser saved: put back on purpose`);
      assert.deepEqual(content(w2.ui.state), backup, how);
      if (how === 'focus') await a.sync.check();
      a.edit({ settings: { fallSeconds: 20 } });
      await clock.advance(SAVE_DELAY_MS);
      assert.deepEqual(content(server.record), { ...backup, settings: { ...SETTINGS, fallSeconds: 20 } }, how);
      assert.deepEqual(content(a.ui.state), content(server.record), how);
      assert.equal(a.sync.conflicts(), null, `${how}: the restored file is used`);
      // Z 最後看到的是還原以前的；存檔在還原以後又寫過（A 改了落下時間）：看不出是不是有人故意放回去的 → 問
      const z2 = openTab({ clock, server, storage: zStorage });
      await z2.sync.start();
      assert.deepEqual([server.record.zhuyin, server.record.options], ['ㄇㄠ，ㄍㄡˇ', '貓，狗'], how);
      assert.deepEqual(z2.sync.conflicts()?.fields, ['zhuyin', 'options'], how);
      assert.deepEqual(content(z2.ui.state), content(server.record), how);
      z2.sync.resolve('file');
      assert.equal(z2.sync.conflicts(), null);
    }
  });

  test('補進去的舊版內容被比下去（saved-state.json 剛被刪掉，server.py 還記著最後一份）：問，不會不聲不響地用別的', async () => {
    const clock = fakeClock();
    const last = { zhuyin: 'ㄅㄚ', options: '八', settings: DEFAULT_SETTINGS };
    const server = fakeServer(clock, makeRecord(last, T0 - 60_000, T0 - 60_000));
    const fetch = (url, init) => (init.method === 'GET' ? Promise.resolve(new Response(null, { status: 204 })) : server.fetch(url, init));
    const t = openTab({ clock, server, storage: oldContent(CHROME_OLD), fetch });
    await t.sync.start();
    assert.deepEqual(content(server.record), last);
    assert.deepEqual(t.sync.conflicts()?.fields, ['zhuyin', 'options', 'fallSeconds']);
    assert.deepEqual(t.sync.conflicts().mine, CHROME_OLD);
    assert.deepEqual(content(t.ui.state), last);
  });

  test('回來時存檔還沒讀到就打了字、點了畫面鍵盤（接在舊的內容上）：別的瀏覽器加的也留著；離開過視窗以後第一次存檔先讀存檔', async () => {
    for (const order of ['focus first', 'key first']) {
      const clock = fakeClock();
      const server = fakeServer(clock);
      const a = openTab({ clock, server });
      await a.sync.start();
      a.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ，ㄩˊ', options: '貓，狗，魚，牛' });
      await clock.advance(SAVE_DELAY_MS);
      a.sync.left(); // 切到另一個瀏覽器
      const b = openTab({ clock, server });
      await b.sync.start();
      await clock.advance(5000);
      b.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ，ㄩˊ，ㄋㄧㄡˊ' });
      await clock.advance(SAVE_DELAY_MS);
      await clock.advance(5000);
      const from = server.calls.length;
      let checking = null;
      let release;
      if (order === 'focus first') {
        server.holdGets = new Promise((resolve) => { release = resolve; });
        checking = a.sync.check(); // 點回 A 的視窗：focus 的 GET 還沒回來
        await settle();
      }
      a.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ，ㄩˊ，' }); // 那一下點的是畫面鍵盤的「，」
      if (checking) {
        server.holdGets = null;
        release();
        await checking;
      } else {
        await a.sync.check(); // focus 比 pointerdown 晚到
      }
      assert.equal(a.ui.state.zhuyin, 'ㄇㄠ，ㄍㄡˇ，ㄩˊ，ㄋㄧㄡˊ，', `${order}: B's word is there, the comma after it`);
      assert.deepEqual(methods(server, from), ['GET', 'PUT'], order);
      a.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ，ㄩˊ，ㄋㄧㄡˊ，ㄇㄚ' });
      await clock.advance(SAVE_DELAY_MS);
      assert.equal(server.record.zhuyin, 'ㄇㄠ，ㄍㄡˇ，ㄩˊ，ㄋㄧㄡˊ，ㄇㄚ', order);
      await b.sync.check();
      assert.equal(b.ui.state.zhuyin, 'ㄇㄠ，ㄍㄡˇ，ㄩˊ，ㄋㄧㄡˊ，ㄇㄚ', order);
      // 兩邊改了同一段：照「最後改的算數」
      a.sync.left();
      b.edit({ zhuyin: 'ㄅ' });
      await clock.advance(SAVE_DELAY_MS);
      a.edit({ zhuyin: 'ㄆ' });
      await a.sync.check();
      await clock.advance(SAVE_DELAY_MS);
      assert.equal(server.record.zhuyin, 'ㄆ', order);
    }
  });

  test('放回去的比較舊的檔案（README 的「手動」複製）：回來時存檔還沒讀到就點了畫面鍵盤 → 按的鍵接在換上的內容後面；以前留下、server.py 處理過的修改不會蓋掉它', async () => {
    const clock = fakeClock();
    const server = fakeServer(clock);
    const a = openTab({ clock, server });
    await a.sync.start();
    a.edit({ zhuyin: 'ㄅㄚ，ㄆㄚ' });
    await clock.advance(SAVE_DELAY_MS);
    a.sync.left();
    await clock.advance(60_000);
    server.record = makeRecord({ ...DEFAULTS, zhuyin: 'ㄇㄠ，ㄍㄡˇ' }, T0 - 3_600_000, T0 - 60_000);
    server.holdGets = new Promise((resolve) => { server.release = resolve; });
    const checking = a.sync.check();
    await settle();
    a.edit({ zhuyin: 'ㄅㄚ，ㄆㄚ，' });
    server.holdGets = null;
    server.release();
    await checking;
    assert.equal(a.ui.state.zhuyin, 'ㄇㄠ，ㄍㄡˇ，');
    a.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ，ㄩˊ' });
    await clock.advance(SAVE_DELAY_MS);
    assert.equal(server.record.zhuyin, 'ㄇㄠ，ㄍㄡˇ，ㄩˊ');
    assert.equal(a.sync.conflicts(), null);
  });

  test('mergeText：兩邊改的地方不重疊就兩個都留著，重疊 → null', () => {
    // [base, 這裡改成, 別的地方改成, 合併]
    const rows = [
      ['ㄅ，ㄆ', 'ㄅ，ㄆ，ㄇ', 'ㄅ，ㄆ，ㄈ', 'ㄅ，ㄆ，ㄈ，ㄇ'], // 都加在最後面：這裡加的（游標所在）在最後
      ['ㄅ，ㄆ', 'ㄅ，ㄉ，ㄆ', 'ㄅ，ㄊ，ㄆ', 'ㄅ，ㄉ，ㄊ，ㄆ'], // 都加在中間同一個地方：這裡加的在前面
      ['ㄅ，ㄆ', 'ㄇ，ㄅ，ㄆ', 'ㄅ，ㄆ，ㄈ', 'ㄇ，ㄅ，ㄆ，ㄈ'],
      ['ㄅ，ㄆ，ㄇ', 'ㄅ，ㄇ', 'ㄅ，ㄆ，ㄇ，ㄈ', 'ㄅ，ㄇ，ㄈ'], // 這裡刪了一組，那裡加了一組
      ['ㄅ，ㄆ，ㄇ', 'ㄅ，ㄉ，ㄇ', 'ㄅ，ㄊ，ㄇ', null], // 同一組兩邊改得不一樣
      ['ㄅ，ㄆ', 'ㄇㄠ', 'ㄍㄡˇ', null], // 兩邊都整個換掉
      ['ㄅ', 'ㄅ', 'ㄆ', 'ㄆ'],
      ['ㄅ', 'ㄆ', 'ㄅ', 'ㄆ'],
      ['ㄅ', 'ㄆ', 'ㄆ', 'ㄆ'],
      ['', 'ㄅ', 'ㄆ', 'ㄆㄅ'],
    ];
    for (const [base, mine, theirs, merged] of rows) assert.equal(mergeText(base, mine, theirs), merged, `${base} / ${mine} / ${theirs}`);
  });
});

describe('以前的版本留下、沒有修改時間的內容（更新以後、整個資料夾換過以後）', { timeout: 10_000 }, () => {
  /** Edge 最後一次（用 c6f78c3）看存檔的時間、Chrome 最後一次看存檔的時間（比較晚）。 */
  const T_EDGE = T0 - 3 * 86_400_000;
  const T_CHROME = T0 - 86_400_000;
  const EDGE_LISTS = { zhuyin: 'ㄅㄚ', options: '八' };
  const CHROME_LISTS = { zhuyin: 'ㄅㄚ，ㄇㄚ', options: '八，媽' };
  /** c6f78c3（第一個有 server.py 的版本）用過的瀏覽器：zhuyinDrop.v3 只有內容，zhuyinDrop.sync 記著最後看過的存檔（沒有還沒存進去的修改）。 */
  const c6f78c3 = (state, seenAt) => memoryStorage({
    [STORAGE_KEY]: JSON.stringify(state),
    [LEGACY_SYNC_KEY]: JSON.stringify({ unsynced: false, base: { ...state, updatedAt: seenAt } }),
  });
  /** 901c09e–b8503d7 用過的瀏覽器：zhuyinDrop.v3 有 sync（沒給的時間是 0：version 1 的存檔來的、沒有修改時間），沒有 zhuyinDrop.seen。 */
  const synced = (state, times = {}) => memoryStorage({
    [STORAGE_KEY]: JSON.stringify({
      ...state,
      sync: { times: Object.fromEntries(FIELDS.map((k) => [k, times[k] ?? 0])), revs: Object.fromEntries(FIELDS.map((k) => [k, 1])), pending: [] },
    }),
  });
  /** 還沒有 server.py 的版本用過的瀏覽器：zhuyinDrop.v3 只有內容。 */
  const staticEra = (state) => memoryStorage({ [STORAGE_KEY]: JSON.stringify(state) });
  /** c6f78c3 的 server.py 寫的存檔（version 1：沒有 changedAt）。 */
  const v1 = (state, updatedAt) => ({ version: 1, updatedAt: formatTime(updatedAt), ...fromFields(toFields(state)) });
  const lists = (x) => [x.zhuyin, x.options];

  test('整個遊戲資料夾換過（saved-state.json 不見了），很久沒用的瀏覽器先打開、用它的舊清單做了存檔，兩邊的清單都沒有修改時間：問，不會不聲不響地換成舊的', async () => {
    const chromeState = { ...CHROME_LISTS, settings: DEFAULT_SETTINGS };
    const edgeState = { ...EDGE_LISTS, settings: DEFAULT_SETTINGS };
    const chromes = {
      'c6f78c3': () => c6f78c3(chromeState, T_CHROME),
      'b8503d7, lists from a version 1 file': () => synced(chromeState),
      'b8503d7, lists from the static version (1 ms)': () => synced(chromeState, { zhuyin: OLD_FILL_TIME, options: OLD_FILL_TIME }),
    };
    const edges = {
      'c6f78c3': () => c6f78c3(edgeState, T_EDGE),
      'static version': () => staticEra(edgeState),
    };
    for (const [chromeName, chromeStorage] of Object.entries(chromes)) {
      for (const [edgeName, edgeStorage] of Object.entries(edges)) {
        const how = `Chrome ${chromeName}, Edge ${edgeName}`;
        const clock = fakeClock();
        const server = fakeServer(clock);
        const edge = openTab({ clock, server, storage: edgeStorage() });
        await edge.sync.start();
        assert.deepEqual(lists(server.record), lists(EDGE_LISTS), `${how}: no file yet: Edge's lists`);
        assert.equal(server.record.changedAt.zhuyin, formatTime(CARRIED_TIME), `${how}: put in without comparing`);
        assert.equal(edge.sync.conflicts(), null, how);
        const chromeStore = chromeStorage();
        const chrome = openTab({ clock, server, storage: chromeStore });
        await chrome.sync.start();
        const info = chrome.sync.conflicts();
        assert.deepEqual(info?.fields, ['zhuyin', 'options'], how);
        assert.deepEqual(info.reasons, ['unknown'], how);
        assert.deepEqual([...lists(info.mine), ...lists(info.file)], [...lists(CHROME_LISTS), ...lists(EDGE_LISTS)], how);
        // 畫面上先是存檔的（和 Edge 一樣）；Chrome 的那一份留著、沒有送出
        assert.deepEqual(lists(chrome.ui.state), lists(EDGE_LISTS), how);
        assert.deepEqual(lists(server.record), lists(EDGE_LISTS), how);
        assert.deepEqual(pendingIn(chromeStore), [], how);
        // 再打開也還在問
        const again = openTab({ clock, server, storage: chromeStore });
        await again.sync.start();
        assert.deepEqual(again.sync.conflicts()?.fields, ['zhuyin', 'options'], how);
        await again.sync.resolve('mine');
        assert.deepEqual(lists(server.record), lists(CHROME_LISTS), how);
        await edge.sync.check();
        assert.deepEqual(lists(edge.ui.state), lists(CHROME_LISTS), how);
        assert.equal(edge.sync.conflicts(), null, how);
      }
    }
    // Edge 在 c6f78c3 的時候還有沒存進去的修改（那時候 server.py 停了；時間是猜的）：也是沒和存檔比過就放進去的 → 一樣問
    const clock = fakeClock();
    const server = fakeServer(clock);
    const edgeStorage = memoryStorage({
      [STORAGE_KEY]: JSON.stringify({ zhuyin: 'ㄅㄚ，ㄆ', options: '八', settings: DEFAULT_SETTINGS }),
      [LEGACY_SYNC_KEY]: JSON.stringify({ unsynced: true, base: { ...EDGE_LISTS, settings: DEFAULT_SETTINGS, updatedAt: T_EDGE } }),
    });
    const edge = openTab({ clock, server, storage: edgeStorage });
    await edge.sync.start();
    assert.deepEqual(lists(server.record), ['ㄅㄚ，ㄆ', '八']);
    assert.equal(server.record.changedAt.zhuyin, formatTime(CARRIED_TIME), 'a guessed time is not used without comparing');
    const chrome = openTab({ clock, server, storage: synced({ ...CHROME_LISTS, settings: DEFAULT_SETTINGS }) });
    await chrome.sync.start();
    assert.deepEqual(chrome.sync.conflicts()?.fields, ['zhuyin', 'options']);
    assert.deepEqual(lists(chrome.sync.conflicts().mine), lists(CHROME_LISTS));
  });

  test('以前的版本把設定改回預設值（例如音效關了又打開）：更新時沒換掉 saved-state.json，只看過改回去以前的存檔的瀏覽器用存檔的，不會把舊的設定放回去', async () => {
    const changes = { sound: false, fallSeconds: 14, totalBlocks: 30 };
    for (const [key, oldValue] of Object.entries(changes)) {
      for (const file of ['version 1', 'version 2 written by a later version']) {
        for (const edgeFirst of [true, false]) {
          const how = `${key}, ${file}, ${edgeFirst ? 'Edge' : 'Chrome'} first`;
          const clock = fakeClock();
          const now = { ...CHROME_LISTS, settings: DEFAULT_SETTINGS };
          const before = { ...CHROME_LISTS, settings: { ...DEFAULT_SETTINGS, [key]: oldValue } };
          const server = fakeServer(clock, file === 'version 1' ? v1(now, T_CHROME) : makeRecord(now, 0, T_CHROME + 60_000));
          const chromeStorage = file === 'version 1' ? c6f78c3(now, T_CHROME) : synced(now);
          const edgeStorage = c6f78c3(before, T_EDGE);
          const tabs = [];
          for (const storage of edgeFirst ? [edgeStorage, chromeStorage] : [chromeStorage, edgeStorage]) {
            const t = openTab({ clock, server, storage });
            await t.sync.start();
            tabs.push(t);
            await clock.advance(60_000);
          }
          await tabs[0].sync.check();
          for (const t of tabs) {
            assert.equal(t.ui.state.settings[key], DEFAULT_SETTINGS[key], how);
            assert.equal(t.sync.conflicts(), null, how);
          }
          assert.equal(server.record.settings[key], DEFAULT_SETTINGS[key], how);
          assert.equal(server.puts().length, 0, `${how}: nothing to save`);
        }
      }
    }
    // 還沒有 server.py 的版本留下的設定，存檔（version 1）是預設值：可能是改回去的 → 問，不會直接補進去
    const clock = fakeClock();
    const server = fakeServer(clock, v1({ ...CHROME_LISTS, settings: DEFAULT_SETTINGS }, T_CHROME));
    const safari = openTab({ clock, server, storage: staticEra({ ...DEFAULTS, settings: { ...DEFAULT_SETTINGS, sound: false } }) });
    await safari.sync.start();
    assert.deepEqual(safari.sync.conflicts()?.fields, ['sound']);
    assert.deepEqual(safari.sync.conflicts().reasons, ['legacy']);
    assert.equal(server.record.settings.sound, true);
    assert.equal(safari.ui.state.settings.sound, true);
    assert.deepEqual(lists(safari.ui.state), lists(CHROME_LISTS));
  });

  test('以前的版本改回預設值的設定，整個資料夾換過、只看過舊設定的瀏覽器先打開做了存檔：問，不會不聲不響地用舊的', async () => {
    for (const chromeVersion of ['c6f78c3', 'b8503d7']) {
      const clock = fakeClock();
      const server = fakeServer(clock);
      const now = { ...CHROME_LISTS, settings: DEFAULT_SETTINGS };
      const edge = openTab({ clock, server, storage: c6f78c3({ ...CHROME_LISTS, settings: { ...DEFAULT_SETTINGS, sound: false } }, T_EDGE) });
      await edge.sync.start();
      assert.equal(server.record.settings.sound, false);
      const chrome = openTab({ clock, server, storage: chromeVersion === 'c6f78c3' ? c6f78c3(now, T_CHROME) : synced(now) });
      await chrome.sync.start();
      assert.deepEqual(chrome.sync.conflicts()?.fields, ['sound'], chromeVersion);
      assert.deepEqual(chrome.sync.conflicts().reasons, ['unknown'], chromeVersion);
      assert.equal(chrome.sync.conflicts().mine.settings.sound, true, chromeVersion);
      await chrome.sync.resolve('mine');
      assert.equal(server.record.settings.sound, true, chromeVersion);
      await edge.sync.check();
      assert.equal(edge.ui.state.settings.sound, true, chromeVersion);
    }
  });

  test('從來沒有人改過的區、補進去的舊版內容：之前的版本看過那個區是預設內容的瀏覽器、新的瀏覽器直接用存檔的，不用問', async () => {
    const clock = fakeClock();
    // b8503d7 的存檔：掉方塊區有修改時間，玩家選擇區是 0（預設內容）；Edge 用 b8503d7 看過
    const server = fakeServer(clock, makeRecord({ zhuyin: 'ㄇㄠ', options: DEFAULT_OPTIONS, settings: DEFAULT_SETTINGS }, { zhuyin: T_CHROME }, T_CHROME));
    const edgeStorage = synced({ zhuyin: 'ㄇㄠ', options: DEFAULT_OPTIONS, settings: DEFAULT_SETTINGS }, { zhuyin: T_CHROME });
    // 還沒有 server.py 的版本用過的 Safari：玩家選擇區補進去
    const safari = openTab({ clock, server, storage: staticEra({ ...DEFAULTS, options: '貓，狗' }) });
    await safari.sync.start();
    assert.equal(server.record.options, '貓，狗');
    assert.equal(server.record.changedAt.options, formatTime(UNKNOWN_EDIT_TIME));
    for (const storage of [edgeStorage, memoryStorage()]) {
      const t = openTab({ clock, server, storage });
      await t.sync.start();
      assert.deepEqual(lists(t.ui.state), ['ㄇㄠ', '貓，狗']);
      assert.equal(t.sync.conflicts(), null);
    }
    // 整個資料夾換過以後，新的瀏覽器先打開、只改了掉方塊區：沒有人改過的玩家選擇區，以前的版本留下的清單直接送回去
    const replaced = fakeServer(clock);
    const fresh = openTab({ clock, server: replaced });
    await fresh.sync.start();
    fresh.edit({ zhuyin: 'ㄋㄧㄡˊ' });
    await clock.advance(SAVE_DELAY_MS);
    assert.equal(replaced.record.changedAt.options, formatTime(NEVER_EDITED_TIME));
    const chrome = openTab({ clock, server: replaced, storage: synced({ ...CHROME_LISTS, settings: DEFAULT_SETTINGS }) });
    await chrome.sync.start();
    assert.equal(chrome.sync.conflicts(), null);
    assert.deepEqual(lists(replaced.record), ['ㄋㄧㄡˊ', CHROME_LISTS.options], 'the later edit, and the list nobody else had');
    assert.deepEqual(lists(chrome.ui.state), lists(replaced.record));
  });

  test('離開過視窗以後 server.py 停了（切到終端機按 Ctrl+C）或讀存檔很慢：之後的修改照樣送，存不進去時是「存到遊戲資料夾失敗，會再試一次」', async () => {
    for (const how of ['stopped', 'slow read']) {
      const clock = fakeClock();
      const server = fakeServer(clock);
      let slow = false;
      const t = openTab({
        clock,
        server,
        fetch: (url, init) => {
          if (slow && init.method === 'GET') return new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(new Error('abort'))));
          return server.fetch(url, init);
        },
      });
      await t.sync.start();
      t.edit({ zhuyin: 'ㄇㄠ，ㄍㄡˇ', options: '貓，狗' });
      await clock.advance(SAVE_DELAY_MS);
      assert.equal(t.status(), 'shared');
      t.sync.left(); // 切到終端機
      if (how === 'stopped') server.down = true;
      else slow = true;
      const checking = t.sync.check(); // 切回遊戲的視窗
      await clock.advance(LOAD_TIMEOUT_MS);
      await checking;
      t.edit({ options: '貓，狗，魚' });
      await clock.advance(SAVE_DELAY_MS + LOAD_TIMEOUT_MS);
      if (how === 'stopped') {
        assert.equal(t.status(), 'failed', how);
        assert.equal(server.record.options, '貓，狗', how);
        assert.deepEqual(pendingIn(t.storage), ['options'], how);
        t.edit({ options: '貓，狗，魚，牛' });
        await clock.advance(SAVE_DELAY_MS);
        assert.equal(t.status(), 'failed', how);
        server.down = false;
        await t.sync.check();
      }
      assert.equal(server.record.options, how === 'stopped' ? '貓，狗，魚，牛' : '貓，狗，魚', how);
      assert.equal(t.status(), 'shared', how);
      assert.deepEqual(pendingIn(t.storage), [], how);
    }
  });
});

describe('存檔的格式', () => {
  test('pickEntry：分頁之間同一個欄位留 rev 比較大的；一樣大時 pending 優先，再比修改的時間和內容', () => {
    const r = (value, time, pending, rev) => ({ value, time, pending, rev });
    const cases = [
      ['higher rev wins, even a save over an edit', r('a', 5, true, 3), r('s', 1, false, 4), 's'],
      ['lower rev loses, even an edit', r('s', 1, false, 4), r('a', 9, true, 3), 's'],
      ['same rev: the edit over the save', r('s', 9, false, 4), r('a', 5, true, 4), 'a'],
      ['same rev: the edit over the save (other way)', r('a', 5, true, 4), r('s', 9, false, 4), 'a'],
      ['same rev, both edits: the later one', r('a', 5, true, 4), r('b', 6, true, 4), 'b'],
      ['same rev, both saves: the later one', r('a', 7, false, 4), r('b', 6, false, 4), 'a'],
    ];
    for (const [name, mine, incoming, expected] of cases) {
      assert.equal(pickEntry(mine, incoming).value, expected, name);
      assert.equal(pickEntry(incoming, mine).value, expected, `${name} (both ways)`);
    }
  });

  test('settles：存檔確認過才拿掉 pending 的修改（比較新，或一樣新而且一樣的內容；PUT 送出的那一份）', () => {
    const e = { value: 'a', time: 5, pending: true, rev: 1 };
    assert.equal(settles(e, { value: 'b', time: 6 }), true, 'a later edit elsewhere');
    assert.equal(settles(e, { value: 'a', time: 5 }), true, 'saved');
    assert.equal(settles(e, { value: 'b', time: 5 }), false, 'same time, other content: send it again');
    assert.equal(settles(e, { value: 'a', time: 4 }), false, 'older');
    assert.equal(settles(e, { value: 'b', time: 4 }, { value: 'a', time: 5 }), true, 'the PUT that sent it was answered');
    assert.equal(settles(e, { value: 'b', time: 4 }, { value: 'a', time: 3 }), false, 'edited again after sending');
  });

  test('pickEntry：前一版的分頁寫的 localStorage（沒有 rev）用前一版的規則（pending 的修改只在存檔一樣新或更新時拿掉）', () => {
    const e = (value, time, pending) => ({ value, time, pending });
    const cases = [
      ['both pending → newer edit', e('a', 5, true), e('b', 6, true), 'b'],
      ['both pending, older incoming → mine', e('a', 7, true), e('b', 6, true), 'a'],
      ['both pending, same time → same pick both ways', e('a', 6, true), e('b', 6, true), 'b'],
      ['pending vs older save → keep the edit', e('a', 5, true), e('s', 4, false), 'a'],
      ['pending vs same time save → saved', e('a', 5, true), e('a', 5, false), 'a'],
      ['pending vs newer save → the later edit elsewhere', e('a', 5, true), e('s', 6, false), 's'],
      ['save vs older pending → the save', e('s', 6, false), e('a', 5, true), 's'],
      ['save vs newer pending → the edit', e('s', 4, false), e('a', 5, true), 'a'],
      ['two saves → incoming, even when older (replaced file)', e('s', 9, false), e('t', 1, false), 't'],
    ];
    for (const [name, mine, incoming, expected] of cases) {
      assert.equal(pickEntry({ ...mine, rev: 2 }, incoming).value, expected, name);
    }
    assert.equal(pickEntry({ ...e('b', 6, true), rev: 2 }, e('a', 6, true)).value, 'b', 'ties resolve the same way in every tab');
    assert.equal(pickEntry({ ...e('a', 5, true), rev: 2 }, e('s', 6, false)).rev, 3, 'a change counts as newer for this version\'s tabs');
  });

  test('parseServerState：格式對才收（時間只收 ASCII 數字）；上一版的 server.py（version 1）每個欄位當成 1970 年改的', () => {
    const good = makeRecord({ zhuyin: 'ㄇㄠ', options: '貓', settings: SETTINGS }, T0 - 1, Date.UTC(2026, 11, 12, 3, 4, 5, 678));
    assert.deepEqual(parseServerState(good), { updatedAt: Date.UTC(2026, 11, 12, 3, 4, 5, 678), values: toFields(good), times: Object.fromEntries(FIELDS.map((k) => [k, T0 - 1])) });
    const legacy = { version: 1, updatedAt: '2026-12-12T03:04:05.678Z', zhuyin: 'ㄇㄠ', options: '貓', settings: SETTINGS };
    assert.deepEqual(parseServerState(legacy).times, Object.fromEntries(FIELDS.map((k) => [k, 0])));
    const bad = [
      null, [], 'x', 1, {},
      { ...good, version: 3 }, { ...good, version: '2' }, { ...good, updatedAt: 'yesterday' }, { ...good, updatedAt: 5 },
      { ...good, updatedAt: '２０２６-12-12T01:00:00.000Z' }, { ...good, changedAt: { ...good.changedAt, zhuyin: '٢٠٢٦-12-12T01:00:00.000Z' } },
      { ...good, changedAt: [] }, { ...good, zhuyin: 5 }, { ...good, options: null }, { ...good, settings: [] }, { ...good, settings: null },
    ];
    for (const data of bad) assert.equal(parseServerState(data), null, JSON.stringify(data));
    const odd = parseServerState({ ...good, zhuyin: 'ㄇ'.repeat(MAX_TEXT + 5), settings: { fallSeconds: 99, totalBlocks: 0, sound: 'x', optionOrder: 'random' } });
    assert.equal(odd.values.zhuyin.length, MAX_TEXT);
    assert.deepEqual(fromFields(odd.values).settings, { fallSeconds: 30, totalBlocks: 1, sound: true, optionOrder: 'shuffle' });
  });

  test('toFields：文字切到 20000、切斷的字（落單的 surrogate）換成 U+FFFD、設定整理過；sameState 比內容', () => {
    const rare = '\u{2A6A5}';
    assert.deepEqual(fromFields(toFields({ zhuyin: 'ㄇㄠ', options: '貓', settings: SETTINGS })), { zhuyin: 'ㄇㄠ', options: '貓', settings: SETTINGS });
    const cut = toFields({ zhuyin: `a${rare.repeat(MAX_TEXT / 2)}`, options: `x\uDC00y\uD800`, settings: { fallSeconds: 8.2 } });
    assert.equal(cut.zhuyin.length, MAX_TEXT);
    assert.ok(cut.zhuyin.endsWith('�'));
    assert.equal(cut.options, 'x�y�');
    assert.deepEqual(fromFields(cut).settings, { ...DEFAULT_SETTINGS, fallSeconds: 8 });
    assert.equal(sameState(DEFAULTS, { ...DEFAULTS, settings: {} }), true);
    assert.equal(sameState(DEFAULTS, { ...DEFAULTS, zhuyin: 'ㄇㄠ' }), false);
    assert.equal(sameState(DEFAULTS, { ...DEFAULTS, settings: { ...DEFAULT_SETTINGS, totalBlocks: 10 } }), false);
  });

  test('時間：ISO 8601 UTC 毫秒，只收 ASCII 數字；上限和 server.py 一樣', () => {
    assert.equal(formatTime(0), '1970-01-01T00:00:00.000Z');
    assert.equal(parseTime('2026-12-12T03:04:05.678Z'), Date.UTC(2026, 11, 12, 3, 4, 5, 678));
    for (const bad of ['２０２６-12-12T03:04:05.678Z', '2026-12-12T03:04:05Z', '2026-12-12 03:04:05.678Z', '9999-12-31T23:59:59.999Z',
      '1969-12-31T23:59:59.999Z', '0999-01-01T00:00:00.000Z', 5, null]) {
      assert.equal(parseTime(bad), null, String(bad));
    }
    assert.equal(parseTime(formatTime(MAX_TIME - 1)), MAX_TIME - 1);
  });
});
