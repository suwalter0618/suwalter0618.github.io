/**
 * 遊戲（src/boot.js 檢查過瀏覽器快取以後載入）：把設定畫面、遊戲邏輯、繪製、選擇區、鍵盤快捷鍵、音效和遊戲資料夾的存檔接起來，
 * 並負責唯一的 requestAnimationFrame 迴圈。
 */
import { createSound } from './audio.js';
import { createGame } from './game.js';
import { gameKeyAction } from './keys.js';
import { parseUrlOptions } from './options.js';
import { mulberry32 } from './rng.js';
import { STORAGE_KEY } from './storage.js';
import { createSync } from './sync.js';
import { createChoices } from './ui/choices.js';
import { createChooser } from './ui/chooser.js';
import { createGameView } from './ui/gameView.js';
import { createSetup } from './ui/setup.js';

/** 每一幀最多推進的真實時間（切回分頁、卡頓時不會一次掉很遠）。 */
const MAX_FRAME_MS = 100;
const FOCUS_DELAY_MS = 400;
/** 結束畫面出現後這段時間內，空白鍵和 Enter 不會按到焦點所在的「再玩一次」：玩家可能還在按鍵盤。 */
const END_KEY_GUARD_MS = 1500;
/**
 * 結束畫面出現時還按著（或剛放開）的手指，放開後這段時間內的 click 不算：
 * 觸控螢幕會在放開時補送 click，而結束畫面的按鈕可能剛好蓋在那個選項上。
 */
const END_CLICK_GUARD_MS = 400;
/** 結束畫面出現前這麼短的時間內放開的手指，補送的 click 也可能晚一點才到。 */
const RECENT_RELEASE_MS = 150;
/** 最多等這麼久（以防瀏覽器漏掉 pointerup），之後按鈕一定有用。 */
const END_POINTER_WAIT_MAX_MS = 3000;

const options = parseUrlOptions(window.location.search);
const rng = options.seed !== null ? mulberry32(options.seed) : Math.random;
const $ = (id) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`找不到 #${id}`);
  return el;
};

function safeStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const screens = { setup: $('setup-screen'), game: $('game-screen') };
const pauseOverlay = $('pause-overlay');
const endOverlay = $('end-overlay');
const pauseBtn = $('pause-btn');

const sound = createSound();
const view = createGameView({
  board: $('board'),
  wrap: $('board-wrap'),
  hud: { remaining: $('hud-remaining'), correct: $('hud-correct'), missed: $('hud-missed'), wrong: $('hud-wrong') },
});
const choices = createChoices($('choices'), { onChoose: (text) => choose(text) });

let screen = 'setup';
/** 'none' | 'pause' | 'win' | 'lose' */
let overlay = 'none';
let game = null;
let generation = 0;
let current = null;
const uiTimers = new Set();
const loop = { raf: 0, last: null, token: 0, live: new Set(), frames: 0 };
/** 目前按著的指標（手指、滑鼠、筆）與最後一次放開的時間。 */
const pointersDown = new Set();
let lastPointerUpAt = -Infinity;
/** 結束畫面的防誤觸：{ openedAt, pending: 結束時還按著的指標, releasedAt }。 */
let endGuard = null;

function later(fn, ms) {
  const t = setTimeout(() => {
    uiTimers.delete(t);
    fn();
  }, ms);
  uiTimers.add(t);
}

function clearUiTimers() {
  for (const t of uiTimers) clearTimeout(t);
  uiTimers.clear();
}

function showScreen(name) {
  screen = name;
  for (const [key, el] of Object.entries(screens)) el.hidden = key !== name;
  document.body.classList.toggle('in-game', name === 'game');
}

function render() {
  if (!game) return null;
  const state = game.getState();
  view.sync(state);
  return state;
}

// ---------------------------------------------------------------------------
// 遊戲迴圈：同一時間只會有一個 rAF 迴圈。

function stopLoop() {
  if (loop.raf) cancelAnimationFrame(loop.raf);
  loop.raf = 0;
  loop.live.clear();
}

function startLoop() {
  stopLoop();
  loop.token += 1;
  const token = loop.token;
  loop.live.add(token);
  loop.last = null;
  const frame = (now) => {
    if (!loop.live.has(token)) return;
    loop.frames += 1;
    const dt = loop.last === null ? 0 : Math.min(Math.max(0, now - loop.last), MAX_FRAME_MS) * options.timescale;
    loop.last = now;
    if (game && dt > 0) game.step(dt);
    const state = render();
    if (loop.live.has(token) && state?.phase === 'playing') {
      loop.raf = requestAnimationFrame(frame);
    } else {
      loop.live.delete(token);
      loop.raf = 0;
    }
  };
  loop.raf = requestAnimationFrame(frame);
}

// ---------------------------------------------------------------------------
// 一局的開始、暫停、結束

function hideOverlays() {
  overlay = 'none';
  endGuard = null;
  pauseOverlay.hidden = true;
  endOverlay.hidden = true;
  updatePauseButton();
}

function updatePauseButton() {
  const paused = overlay === 'pause';
  pauseBtn.textContent = paused ? '繼續' : '暫停';
  pauseBtn.setAttribute('aria-pressed', String(paused));
  pauseBtn.disabled = overlay === 'win' || overlay === 'lose';
}

function onGameEvent(ev) {
  switch (ev.type) {
    case 'fly':
      view.fly(ev.block);
      choices.flash(ev.option, 'correct');
      sound.play('correct');
      break;
    case 'land':
      view.landed(ev.block);
      sound.play('land');
      break;
    case 'wrong':
      choices.flash(ev.option, 'wrong');
      sound.play('wrong');
      break;
    case 'win':
    case 'lose':
      endGame(ev.type, ev.stats);
      break;
    default:
      break;
  }
}

function startGame(round, settings) {
  stopLoop();
  clearUiTimers();
  view.reset();
  choices.reset();
  hideOverlays();
  current = { round, settings };
  sound.setEnabled(settings.sound);
  sound.unlock();
  showScreen('game');
  generation += 1;
  const gen = generation;
  game = createGame({
    entries: round.entries,
    options: round.options,
    shuffleOptions: settings.optionOrder === 'shuffle',
    totalBlocks: settings.totalBlocks,
    fallMs: settings.fallSeconds * 1000,
    rng,
    onEvent: (ev) => {
      if (gen === generation) onGameEvent(ev);
    },
  });
  // 先排好選擇區，方塊區才知道剩下多少空間。
  choices.render(game.getState().options);
  view.layout();
  render();
  startLoop();
}

function endGame(kind, stats) {
  if (!game) return;
  stopLoop();
  render();
  overlay = kind;
  $('end-title').textContent = kind === 'win' ? '你贏了！' : '方塊堆滿了，再試一次！';
  endOverlay.dataset.result = kind;
  $('end-correct').textContent = String(stats.correct);
  $('end-missed').textContent = String(stats.missed);
  $('end-wrong').textContent = String(stats.wrong);
  $('end-accuracy').textContent = `${stats.accuracy}%`;
  const now = performance.now();
  endGuard = {
    openedAt: now,
    pending: new Set(pointersDown),
    releasedAt: now - lastPointerUpAt < RECENT_RELEASE_MS ? lastPointerUpAt : -Infinity,
  };
  endOverlay.hidden = false;
  updatePauseButton();
  sound.play(kind);
  later(() => {
    if (overlay === kind) $('again-btn').focus({ preventScroll: true });
  }, FOCUS_DELAY_MS);
}

/** 結束畫面的按鈕現在還不能用 click 觸發嗎？（結束那一下的手指補送的 click） */
function endClicksGuarded(now = performance.now()) {
  if (!endGuard || now - endGuard.openedAt >= END_POINTER_WAIT_MAX_MS) return false;
  return endGuard.pending.size > 0 || now - endGuard.releasedAt < END_CLICK_GUARD_MS;
}

/** 結束畫面的空白鍵／Enter 現在還要擋下來嗎？ */
function endKeysGuarded(now = performance.now()) {
  return Boolean(endGuard) && now - endGuard.openedAt < END_KEY_GUARD_MS;
}

const isActivationKey = (ev) => ['Space', 'Enter', 'NumpadEnter'].includes(ev.code) || ev.key === ' ' || ev.key === 'Enter';

function pauseGame() {
  if (!game || game.getState().phase !== 'playing') return;
  game.pause();
  stopLoop();
  render();
  overlay = 'pause';
  pauseOverlay.hidden = false;
  updatePauseButton();
}

function resumeGame() {
  if (!game || game.getState().phase !== 'paused') return;
  game.resume();
  hideOverlays();
  startLoop();
}

function togglePause() {
  if (overlay === 'pause') resumeGame();
  else if (overlay === 'none') pauseGame();
}

function backToSetup() {
  stopLoop();
  clearUiTimers();
  generation += 1;
  game = null;
  view.reset();
  choices.reset();
  hideOverlays();
  showScreen('setup');
}

function restart() {
  if (current) startGame(current.round, current.settings);
}

/** 按了一個選項（畫面上的按鈕或數字鍵）。 */
function choose(text) {
  if (!game || screen !== 'game' || overlay !== 'none') return;
  game.choose(text);
  render();
}

// ---------------------------------------------------------------------------
// 事件

const storage = safeStorage();
const syncNote = $('sync-note');
const setup = createSetup({
  els: {
    zhuyin: $('zhuyin'),
    options: $('options'),
    groupChips: $('group-chips'),
    optionChips: $('option-chips'),
    zhuyinErrors: $('zhuyin-errors'),
    zhuyinWarnings: $('zhuyin-warnings'),
    optionsErrors: $('options-errors'),
    optionsWarnings: $('options-warnings'),
    oskToggle: $('osk-toggle'),
    osk: $('setup-keyboard'),
    fall: $('fall-time'),
    fallValue: $('fall-time-value'),
    fallNote: $('fall-time-note'),
    total: $('total'),
    totalAuto: $('total-auto'),
    totalNote: $('total-note'),
    orderInputs: Array.from(document.querySelectorAll('input[name="option-order"]')),
    sound: $('sound'),
    start: $('start'),
    startNote: $('start-note'),
    sourcesBtn: $('sources-btn'),
    sourcesPanel: $('sources-panel'),
    sourcesClose: $('sources-close'),
    sourcesTitle: $('sources-title'),
  },
  storage,
  onStart: ({ round, settings }) => startGame(round, settings),
  onChange: () => sync.changed(),
});

/** 設定畫面打字的欄位 → 存檔的欄位。 */
const TYPING_FIELDS = Object.freeze({ zhuyin: 'zhuyin', options: 'options', total: 'totalBlocks' });
/** 游標所在的打字欄位（兩個區、方塊總數），而且視窗在前面：正在用輸入法組字時，sync 先不換這個欄位的內容。 */
function editingField() {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement) || !screens.setup.contains(el) || !document.hasFocus()) return null;
  return Object.hasOwn(TYPING_FIELDS, el.id) ? TYPING_FIELDS[el.id] : null;
}

// 要用哪一份（sync 的 conflicts）：開著時設定畫面的其他部分不能用
const chooseOverlay = $('choose-overlay');
const chooser = createChooser({
  els: {
    overlay: chooseOverlay,
    card: $('choose-card'),
    title: $('choose-title'),
    why: $('choose-why'),
    mine: $('choose-mine'),
    file: $('choose-file'),
    mineBtn: $('choose-mine-btn'),
    fileBtn: $('choose-file-btn'),
  },
  background: () => Array.from(screens.setup.children).filter((el) => el !== chooseOverlay),
  onChoose: (choice) => sync.resolve(choice),
});

/** server.py 送 index.html 時把這個 <meta> 換成 "server"：靜態主機上不連 api/state（不會有 404 的 console 錯誤）。 */
const stateServer = document.querySelector('meta[name="zhuyin-drop-state"]')?.getAttribute('content') === 'server';
/**
 * 這一頁是瀏覽器快取裡的（沒有經過網路；瀏覽器不支援 transferSize 時也當成是）：
 * 例如以前用 python3 -m http.server 打開過、還沒過期，現在這個網址可能已經換成 server.py，頁面上的 "local" 不一定對。
 */
function pageFromCache() {
  const nav = performance.getEntriesByType?.('navigation')?.[0];
  return !(nav?.transferSize > 0);
}
const sync = createSync({
  server: stateServer,
  pageUrl: !stateServer && pageFromCache() ? window.location.pathname : null,
  fetch: (url, init) => window.fetch(url, init),
  storage,
  clock: { setTimeout: (fn, ms) => window.setTimeout(fn, ms), clearTimeout: (t) => window.clearTimeout(t), now: () => Date.now() },
  read: () => setup.values(),
  apply: (state) => setup.apply(state),
  editing: editingField,
  composing: () => setup.composing(),
  onStatus: (key, text) => {
    syncNote.textContent = text;
    syncNote.dataset.status = key;
    syncNote.hidden = false;
  },
  onConflicts: (info) => chooser.show(info),
});
sync.start();
window.addEventListener('focus', () => sync.check());
// 離開這個視窗：回來時打的字（或點的畫面鍵盤）可能接在舊的內容上，第一次存檔先讀存檔
window.addEventListener('blur', () => sync.left());
window.addEventListener('pagehide', () => sync.flush());
// 同一個瀏覽器的別的分頁改了：合併進來、換上畫面（事件帶來的內容也給 sync：可能是上一版的分頁寫的）
window.addEventListener('storage', (ev) => {
  if (ev.key === STORAGE_KEY) sync.storageChanged(ev.newValue);
  else if (ev.key === null) sync.storageChanged();
});
// 離開設定欄位以後（焦點真的換到別的地方再看）
screens.setup.addEventListener('focusout', () => setTimeout(() => sync.fieldLeft(), 0));

pauseBtn.addEventListener('click', () => {
  pauseBtn.blur();
  togglePause();
});
$('resume-btn').addEventListener('click', resumeGame);
$('pause-setup-btn').addEventListener('click', backToSetup);
$('again-btn').addEventListener('click', restart);
$('end-setup-btn').addEventListener('click', backToSetup);

// 記錄按著的指標（capture：在選擇區的 pointerdown 處理之前），給結束畫面的防誤觸用。
window.addEventListener('pointerdown', (ev) => {
  if (ev.isPrimary) pointersDown.clear(); // 第一根手指（或滑鼠）：之前沒有別的指標按著，清掉漏掉 pointerup 的舊紀錄
  pointersDown.add(ev.pointerId);
}, true);
function pointerReleased(ev) {
  pointersDown.delete(ev.pointerId);
  lastPointerUpAt = performance.now();
  if (endGuard?.pending.delete(ev.pointerId)) endGuard.releasedAt = lastPointerUpAt;
}
window.addEventListener('pointerup', pointerReleased, true);
window.addEventListener('pointercancel', pointerReleased, true);
endOverlay.addEventListener('click', (ev) => {
  if (!endClicksGuarded()) return;
  ev.preventDefault();
  ev.stopPropagation();
}, true);

window.addEventListener('keydown', (ev) => {
  if (screen !== 'game') return;
  if (overlay === 'win' || overlay === 'lose') {
    // 結束畫面：剛出現時（或按住不放的連發）空白鍵和 Enter 不會按到焦點所在的「再玩一次」。
    if (isActivationKey(ev) && (ev.repeat || endKeysGuarded())) ev.preventDefault();
    return;
  }
  const act = gameKeyAction(ev);
  if (overlay === 'pause') {
    // 暫停中：Esc、P、Shift+P 繼續；其他鍵留給對話框裡的按鈕。
    if (act?.type === 'pause' || (ev.code === 'KeyP' && !ev.ctrlKey && !ev.metaKey && !ev.altKey)) {
      ev.preventDefault();
      resumeGame();
    }
    return;
  }
  if (!act) return;
  ev.preventDefault();
  if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
    document.activeElement.blur(); // 避免之後的空白鍵／Enter 按到剛剛點過的按鈕
  }
  if (act.type === 'pause') {
    pauseGame();
    return;
  }
  if (act.repeat) return; // 按住數字鍵不放不會一直選
  const option = game?.getState().options[act.index];
  if (option !== undefined) choose(option);
});

window.addEventListener('keyup', (ev) => {
  if (screen !== 'game' || !isActivationKey(ev)) return;
  if (overlay === 'none' || ((overlay === 'win' || overlay === 'lose') && endKeysGuarded())) ev.preventDefault();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    pauseGame();
    sync.flush();
    sync.left();
  } else {
    sync.check();
  }
});

// 都接好了：設定畫面可以用了（index.html 一開始是 body.booting：沒載入時只顯示怎麼打開遊戲的說明）
document.body.classList.remove('booting');
chooser.focus();

if (options.test) {
  window.__zhuyinDrop = Object.freeze({
    getState() {
      return {
        screen,
        overlay,
        loops: loop.live.size,
        frames: loop.frames,
        timescale: options.timescale,
        seed: options.seed,
        view: view.debug(),
        choices: choices.debug(),
        uiTimers: uiTimers.size,
        endGuard: endGuard ? { clicks: endClicksGuarded(), keys: endKeysGuarded() } : null,
        setup: setup.snapshot(),
        sync: sync.debug(),
        conflicts: sync.conflicts(),
        chooser: chooser.isOpen(),
        game: game ? game.getState() : null,
      };
    },
  });
}
