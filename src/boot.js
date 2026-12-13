/**
 * 進入點：先確定瀏覽器用的不是快取裡上一版的檔案，再載入遊戲（main.js）。
 *
 * 以前的 run.sh（python3 -m http.server）送的檔案沒有 Cache-Control：換成新版、改用 server.py 以後，
 * 瀏覽器還會用快取裡的舊 JS、CSS 好幾個小時，一般的重新整理也只重新讀這一頁（舊的 JS 存不進 saved-state.json）。
 * server.py 從來不送 Last-Modified、ETag，所以瀏覽器問「快取裡的這一頁換過了嗎」（條件式請求）時，
 * 那份快取一定是別的伺服器送的：server.py 把 <meta name="zhuyin-drop-cache"> 換成 "stale"。
 * 這時候不用快取重新讀每個檔案（快取裡的也換成新的），再重新整理一次。這個檔案以前沒有，快取裡不會有舊的。
 * 純靜態主機（沒有 server.py）上不會是 "stale"：直接載入遊戲。
 */

/** 頁面用到的每個檔案（相對於遊戲資料夾）。 */
const FILES = Object.freeze([
  'styles.css',
  'favicon.svg',
  'src/audio.js',
  'src/boot.js',
  'src/data/readings.js',
  'src/game.js',
  'src/hanzi.js',
  'src/keys.js',
  'src/main.js',
  'src/matching.js',
  'src/options.js',
  'src/rng.js',
  'src/storage.js',
  'src/sync.js',
  'src/ui/choices.js',
  'src/ui/chooser.js',
  'src/ui/fit.js',
  'src/ui/gameView.js',
  'src/ui/keyboard.js',
  'src/ui/setup.js',
  'src/ui/zhuyinText.js',
  'src/zhuyin.js',
]);
/** sessionStorage：上一次因為快取重新整理的時間（最多 30 秒一次，不會一直重新整理）。 */
const RELOADED_KEY = 'zhuyinDrop.cacheReloadAt';
const RELOAD_GUARD_MS = 30_000;

/** 這個分頁剛剛才因為快取重新整理過嗎（sessionStorage 不能用時也當成是：不重新整理）。 */
function reloadedRecently() {
  try {
    const at = Number(window.sessionStorage.getItem(RELOADED_KEY));
    if (Number.isFinite(at) && Math.abs(Date.now() - at) < RELOAD_GUARD_MS) return true;
    window.sessionStorage.setItem(RELOADED_KEY, String(Date.now()));
    return false;
  } catch {
    return true;
  }
}

/** 每個檔案都不用快取再讀一次，快取裡的換成新的（讀不到的略過）。 */
function refetchAll() {
  return Promise.all(FILES.map((file) => window.fetch(new URL(`../${file}`, import.meta.url), {
    cache: 'reload',
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'manual',
  }).then((res) => res.arrayBuffer()).catch(() => null)));
}

/** 載入遊戲：和寫在 index.html 裡的 <script> 一樣（頁面的 load 事件等它跑完）。 */
function startGame() {
  const script = document.createElement('script');
  script.type = 'module';
  script.src = new URL('./main.js', import.meta.url).href;
  document.head.append(script);
}

const stale = document.querySelector('meta[name="zhuyin-drop-cache"]')?.getAttribute('content') === 'stale';
if (!stale) {
  startGame();
} else {
  await refetchAll();
  if (reloadedRecently()) startGame();
  else window.location.reload();
}
