/**
 * 進入點：把設定畫面、遊戲邏輯、繪製、鍵盤和音效接起來，並負責唯一的 requestAnimationFrame 迴圈。
 */
import { createSound } from './audio.js';
import { createGame } from './game.js';
import { parseUrlOptions } from './options.js';
import { mulberry32 } from './rng.js';
import { createGameView } from './ui/gameView.js';
import { GAME_EXTRA_KEYS, buildKeyboard } from './ui/keyboard.js';
import { createSetup } from './ui/setup.js';
import { keyAction } from './zhuyin.js';

/** 每一幀最多推進的真實時間（切回分頁、卡頓時不會一次掉很遠）。 */
const MAX_FRAME_MS = 100;
const FOCUS_DELAY_MS = 400;
/** 結束畫面出現後這段時間內，空白鍵（一聲）和 Enter（確定）不會按到「再玩一次」：玩家可能還在打字。 */
const END_KEY_GUARD_MS = 1500;
/**
 * 結束畫面出現時還按著（或剛放開）的手指，放開後這段時間內的 click 不算：
 * 觸控螢幕會在放開時補送 click，而結束畫面的按鈕可能剛好蓋在那個鍵上。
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
  hud: { remaining: $('hud-remaining'), correct: $('hud-correct'), missed: $('hud-missed') },
  bufferBox: $('buffer-box'),
  bufferText: $('buffer'),
  bufferHint: $('buffer-hint'),
});
const keyboard = buildKeyboard($('game-keyboard'), {
  extraKeys: GAME_EXTRA_KEYS,
  showHints: true,
  onKey: (def) => handleInput(def),
});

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
      sound.play('correct');
      break;
    case 'land':
      view.landed(ev.block);
      sound.play('land');
      break;
    case 'wrong':
      view.shake();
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

function startGame(entries, settings) {
  stopLoop();
  clearUiTimers();
  view.reset();
  hideOverlays();
  current = { entries, settings };
  sound.setEnabled(settings.sound);
  sound.unlock();
  view.setShowHint(settings.showHint);
  showScreen('game');
  view.layout();
  generation += 1;
  const gen = generation;
  game = createGame({
    entries,
    totalBlocks: settings.totalBlocks,
    speed: settings.speed,
    requireTones: settings.requireTones,
    rng,
    onEvent: (ev) => {
      if (gen === generation) onGameEvent(ev);
    },
  });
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
  hideOverlays();
  showScreen('setup');
}

function restart() {
  if (current) startGame(current.entries, current.settings);
}

function handleInput(def) {
  if (!game || screen !== 'game' || overlay !== 'none') return;
  switch (def.action) {
    case 'symbol':
      game.press(def.symbol);
      break;
    case 'backspace':
      game.backspace();
      break;
    case 'clear':
      game.clear();
      break;
    case 'confirm':
      game.confirm();
      break;
    default:
      return;
  }
  render();
}

// ---------------------------------------------------------------------------
// 事件

const setup = createSetup({
  els: {
    chars: $('chars'),
    chips: $('chips'),
    errors: $('char-errors'),
    warnings: $('char-warnings'),
    oskToggle: $('osk-toggle'),
    osk: $('setup-keyboard'),
    speedInputs: Array.from(document.querySelectorAll('input[name="speed"]')),
    total: $('total'),
    totalAuto: $('total-auto'),
    totalNote: $('total-note'),
    requireTones: $('require-tones'),
    showHint: $('show-hint'),
    sound: $('sound'),
    start: $('start'),
    startNote: $('start-note'),
    sourcesBtn: $('sources-btn'),
    sourcesPanel: $('sources-panel'),
    sourcesClose: $('sources-close'),
    sourcesTitle: $('sources-title'),
  },
  storage: safeStorage(),
  onStart: ({ entries, settings }) => startGame(entries, settings),
});

pauseBtn.addEventListener('click', () => {
  pauseBtn.blur();
  togglePause();
});
$('resume-btn').addEventListener('click', resumeGame);
$('pause-setup-btn').addEventListener('click', backToSetup);
$('again-btn').addEventListener('click', restart);
$('end-setup-btn').addEventListener('click', backToSetup);

// 記錄按著的指標（capture：在鍵盤的 pointerdown 處理之前），給結束畫面的防誤觸用。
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
  const act = keyAction(ev);
  if (!act) return;
  if (overlay === 'pause') {
    // 暫停中：Esc、P、Shift+P 繼續；其他鍵留給對話框裡的按鈕。
    if (act.type === 'pause' || act.code === 'KeyP') {
      ev.preventDefault();
      resumeGame();
    }
    return;
  }
  if (overlay !== 'none') {
    // 結束畫面：剛出現時（或按住不放的連發）空白鍵和 Enter 不會按到焦點所在的「再玩一次」。
    if (isActivationKey(ev) && (ev.repeat || endKeysGuarded())) ev.preventDefault();
    return;
  }
  ev.preventDefault();
  if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
    document.activeElement.blur(); // 避免空白鍵／Enter 按到剛剛點過的按鈕
  }
  if (act.type === 'pause') {
    pauseGame();
    return;
  }
  if (act.repeat && act.type === 'symbol') return;
  keyboard.flash(act.type === 'symbol' ? act.symbol : act.type);
  handleInput(act.type === 'symbol' ? { action: 'symbol', symbol: act.symbol } : { action: act.type });
});

window.addEventListener('keyup', (ev) => {
  if (screen !== 'game' || !isActivationKey(ev)) return;
  if (overlay === 'none' || ((overlay === 'win' || overlay === 'lose') && endKeysGuarded())) ev.preventDefault();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') pauseGame();
});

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
        uiTimers: uiTimers.size,
        endGuard: endGuard ? { clicks: endClicksGuarded(), keys: endKeysGuarded() } : null,
        setup: setup.snapshot(),
        game: game ? game.getState() : null,
      };
    },
  });
}
