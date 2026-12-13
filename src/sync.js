/**
 * 遊戲資料夾的存檔（server.py 的 api/state）：這台電腦的所有瀏覽器共用同一份兩個區的內容與設定。
 * 純邏輯：fetch、localStorage、計時器、時鐘、設定畫面的讀寫都由外部注入。
 *
 * 資料：六個欄位（掉方塊區、玩家選擇區、落下時間、方塊總數、音效、選項順序）各自有
 *   value（內容）、time（最後一次修改的時間，毫秒）、pending（這個瀏覽器改了、還沒確定存進 saved-state.json）、
 *   rev（這個瀏覽器裡這個欄位換過幾次：分頁之間比誰的比較新，不送給 server）。
 * - 修改：只有改到的欄位變成 pending，time 是現在（至少比原本的 time 新 1 毫秒，時鐘倒退時也一樣），rev 加 1。
 * - 這個瀏覽器的每個分頁共用 localStorage 的 zhuyinDrop.v3（內容加上 sync：每個欄位的 time、rev、哪些 pending）。
 *   每次寫之前先把 localStorage 合併進來（每個欄位留 rev 比較大的），別的分頁收到 storage 事件就合併、換上畫面：
 *   分頁之間不會互相蓋掉，拿掉了的 pending 也不會被還沒收到事件的分頁寫回來。
 * - PUT 送六個欄位的內容和 time，加上 edited（pending 的欄位）。server 只看 edited 的欄位：
 *   送來的 time 比存檔裡那個欄位的新（或一樣新、內容不一樣）才換（最後改的算數），其他欄位照存檔的；回應是合併後的整份存檔。
 *   所以不用先 GET：分頁隱藏、關掉時馬上送，讀存檔讀不到或很慢時也一樣，都不會蓋掉別的瀏覽器改的欄位。
 *   還沒有存檔（204）時 server 整份收下：第一個瀏覽器的內容就變成大家的（檔案壞了、被刪了的話，server 用它記著的最後一份合併）。
 *   server 記著處理過的修改：關掉分頁時送的 PUT（沒等到回應，修改還是 pending）下次再送時，不會蓋掉之後換上的檔案。
 * - pending 的修改只在 server 確認過時拿掉：PUT 的回應（送出的那一份 server 處理過了：存進去了，或比不過比較晚的修改），
 *   或存檔裡那個欄位比它新、或一樣新而且內容一樣。其他欄位都用存檔的，就算比較舊也一樣
 *   （換成了從別台電腦複製過來的檔案、備份、衝突的複本）。
 * - 一打開：不是 server.py 送的頁面（純靜態主機、Harmony、python -m http.server）→ 不連 api/state，只用 localStorage
 *   （改的照樣記成 pending，之後用 server.py 打開時存進去）。
 *   頁面是瀏覽器快取裡的（這個網址可能已經換成 server.py）：先不用快取再讀一次這一頁（pageUrl），是 server.py 送的就連。
 *   有 pending 的修改就 PUT，沒有就 GET（最多等 1.5 秒）；204 而且內容不是預設的 → PUT（edited 是空的）。
 *   連不到、逾時、5xx →「存到遊戲資料夾失敗，會再試一次」：下次修改、切回來、分頁隱藏或關掉時再送。
 *   先讀存檔再送的時候（見下面）讀不到存檔：可以送的修改照樣 PUT，存不進去就是「失敗，會再試一次」（不會一直顯示「已存到」）。
 *   403、404、不是存檔的回應 →「只存在這個瀏覽器」：只在切回來時再問，最多 30 秒一次（console 不會一直有錯誤）。
 * - 每次修改：localStorage 馬上存；0.5 秒後 PUT（連續修改只送最後一次）。同時只有一個請求，分頁隱藏或關掉時的 PUT 例外。
 * - 切回這個分頁或視窗：PUT（有 pending）或 GET，存檔換過了就換上畫面，游標所在的欄位也一樣（游標留在原來的位置）：
 *   畫面上的修改每打一個字就記下來了，所以換上的只有別的地方改的；之後在那裡打字是接著新的內容打，不會用舊的內容蓋掉別人的修改。
 * - 用輸入法組字的時候：欄位裡還沒選好的注音不算修改、不會送出，那個欄位也先不換（不打斷組字）；選好字時設定畫面會再呼叫 changed()。
 * - 存檔兩個區都還是以前的預設內容時，和 localStorage 一樣兩區一起換成現在的預設內容（再存回去）。
 * - 自動合併猜不出來的時候問使用者（conflict）：畫面上是存檔的內容（和別的瀏覽器一樣），這個瀏覽器的那一份記在 conflict，
 *   設定畫面上的對話框把兩份都列出來，選了才用（resolve）；沒選以前兩份都留著（關掉分頁、重新打開也還會問），也不會送出這個瀏覽器的那一份。
 *   同一個瀏覽器的分頁共用（localStorage），一個分頁選了，別的分頁的對話框也關掉。存檔後來變成和這個瀏覽器的一樣時就不用問了。
 * - 沒有真的修改時間的內容（以前的版本留下的、從來沒有人改過的）：time 是 1970-01-01T00:00:00.00xZ，記著是怎麼來的
 *   （OLD_TIME、NEVER_EDITED_TIME、UNKNOWN_EDIT_TIME、CARRIED_TIME，見下面）。比任何真的修改都舊；兩邊都沒有真的修改時間時見 decide()。
 * - 還沒有 server.py 的版本（只有 localStorage）留下的內容：和預設內容不一樣的欄位記成 legacy，不是 pending（不知道是什麼時候改的，不送出）。
 *   收到存檔時才比：一樣 → 好了；存檔裡那個欄位從來沒有人改過（還是預設內容）→ 補進去（pending、fill，時間 UNKNOWN_EDIT_TIME）；
 *   存檔裡有別的內容 → 問使用者（不知道哪一份比較晚：可能是快取裡的舊版頁面在更新以後才改的）。
 *   還沒有存檔（204）→ 整份存進去（CARRIED_TIME）。補進去的被別的內容比下去（例如那時候別的瀏覽器也存了）→ 也是問。
 * - 上一版的修改，時間是猜的（guess：上一版的 zhuyinDrop.sync 記著還沒存進去的修改、上一版的分頁在這一版的分頁都關了以後改的）：
 *   base 是那個修改之前的內容。先讀存檔再送：存檔還是 base（之後沒有人改過）→ 當成現在改的送出；已經一樣 → 好了；別的內容 → 問使用者。
 * - 存檔裡的區比這個瀏覽器記著的（存檔確認過的）舊，而且那一份存檔是這個瀏覽器上次看過存檔以後才寫的（seen：看過的最後一份存檔的 updatedAt；
 *   PUT 的回應看 X-Zhuyin-Drop-Based-On：合併進去的那一份的 updatedAt）：不是有人放回比較舊的檔案（還原備份，那樣的檔案比 seen 舊，照用），
 *   是別的地方沒看過這裡的內容就寫了存檔（例如整個遊戲資料夾換過、saved-state.json 不見了，別的瀏覽器用它比較舊的內容重新做了存檔）：
 *   存檔裡那個區從來沒有人改過 → 這個瀏覽器的送回去；有別的內容 → 問使用者。
 *   兩邊都沒有真的修改時間（例如兩邊都是以前的版本留下的清單）：存檔是同一份接著寫的（OLD_TIME）→ 用存檔的；
 *   重新做存檔時帶進去的（CARRIED_TIME），這裡也有以前的內容 → 問使用者（看不出哪一份比較新）。
 * - 打的字是接在比較舊的內容上的（切回來時 GET 還沒回來就打了字、點了畫面鍵盤）：收到存檔時，別的地方改的那一段和這裡改的那一段不重疊的話，
 *   兩個都留著（mergeText；base 是打字之前畫面上的內容），重疊的話照「最後改的算數」。
 *   離開過這個視窗（left：視窗失焦、分頁隱藏）以後的第一次存檔先讀存檔再送，這樣才合併得到。
 * - 上一版（沒有 sync）的分頁還開著（更新了遊戲資料夾以後還沒重新整理）：它每次修改都把整個畫面寫進 zhuyinDrop.v3。
 *   和它上一次寫的（記在 OLD_TAB_KEY）比，不一樣的欄位就是它改的，變成 pending 存進去，不會被這一版的分頁蓋掉。
 *   這一版的資料另外存一份在 MODEL_KEY：這一版的分頁都關了以後，上一版的分頁蓋掉 zhuyinDrop.v3 時，這一版還沒存進去的修改也還在。
 */
import { DEFAULT_OPTIONS, DEFAULT_SETTINGS, DEFAULT_ZHUYIN, MAX_TEXT, STORAGE_KEY, replaceOldDefaults, sanitizeSettings } from './storage.js';

/** 相對網址：和遊戲同一個網站（server.py 在 /api/state）。 */
export const STATE_URL = 'api/state';
export const STATE_VERSION = 2;
/** server.py 送 index.html 時換上的 <meta>（靜態主機原樣送出的是 content="local"）。 */
export const SERVER_MARKER = '<meta name="zhuyin-drop-state" content="server">';
/** 上一版記還沒存進去的修改的 key（{ unsynced, base }）：只在第一次用這一版時讀一次，之後刪掉。 */
export const LEGACY_SYNC_KEY = 'zhuyinDrop.sync';
/** 上一版的分頁最後一次寫進 zhuyinDrop.v3 的內容（{ values, at }）：它下一次寫的和這個不一樣的欄位就是它改的。 */
export const OLD_TAB_KEY = 'zhuyinDrop.oldTab';
/** 和 zhuyinDrop.v3 一樣的內容（這一版的格式）：上一版的分頁只寫 zhuyinDrop.v3，蓋掉的時候這裡還有這一版的修改。 */
export const MODEL_KEY = 'zhuyinDrop.model';
/** 這個瀏覽器看過的最後一份存檔的 updatedAt（毫秒）：比它舊的存檔是有人放回去的比較舊的檔案。 */
export const SEEN_KEY = 'zhuyinDrop.seen';
/** server.py 收的 PUT 內容上限（位元組）。 */
export const MAX_BODY_BYTES = 64 * 1024;
export const LOAD_TIMEOUT_MS = 1500;
export const SAVE_TIMEOUT_MS = 5000;
export const SAVE_DELAY_MS = 500;
/** server.py 不接受這個網址（403、404）時，切回來時最多這麼久才再問一次。 */
export const REFUSED_RETRY_MS = 30_000;
/** 時間的上限（和 server.py 一樣，要比 9999-12-31T23:59:59.999Z 早）。 */
export const MAX_TIME = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
export const SYNC_MESSAGES = Object.freeze({
  shared: '已存到遊戲資料夾，這台電腦的所有瀏覽器共用',
  local: '只存在這個瀏覽器（沒有找到遊戲的存檔 server）',
  failed: '存到遊戲資料夾失敗，會再試一次',
  tooLarge: '內容太長，存不到遊戲資料夾（只存在這個瀏覽器）',
});
/** 各自記修改時間、各自合併的六個欄位（和 server.py 的 FIELDS 一樣）。 */
export const FIELDS = Object.freeze(['zhuyin', 'options', 'fallSeconds', 'totalBlocks', 'sound', 'optionOrder']);
const SETTING_FIELDS = Object.freeze(FIELDS.slice(2));
const TEXT_FIELDS = new Set(['zhuyin', 'options']);
/** PUT 的回應：這次合併進去的那一份存檔的 updatedAt（server.py 送的標頭；沒有存檔、整份收下時沒有）。 */
export const BASED_ON_HEADER = 'X-Zhuyin-Drop-Based-On';
/**
 * 問使用者的原因：還沒有 server.py 的版本或上一版的內容（legacy）；兩邊都是以前的版本留下的、沒有修改時間（unknown）；
 * 存檔比這個瀏覽器的舊（older）。
 */
export const CONFLICT_REASONS = Object.freeze(['legacy', 'unknown', 'older']);
/** 和 server.py 一樣：只收 ASCII 數字的 2026-12-12T03:04:05.678Z。 */
const ISO_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isTime = (t) => Number.isInteger(t) && t >= 0 && t < MAX_TIME;

/** 落單的 surrogate（切在字的中間）換成 U+FFFD：server 只收合法的 UTF-8。 */
function wellFormed(text) {
  return Array.from(text, (ch) => (ch.length === 1 && ch >= '\uD800' && ch <= '\uDFFF' ? '\uFFFD' : ch)).join('');
}

/** 換行一律是 \n：畫面上的 textarea 會把 \r\n、\r 換成 \n（不然畫面和記著的內容永遠不一樣，看起來像使用者改了）。 */
const text = (v, fallback) => wellFormed((typeof v === 'string' ? v : fallback).replace(/\r\n?/g, '\n').slice(0, MAX_TEXT));

/** { zhuyin, options, settings } → 六個欄位的內容（整理過；不是文字的區用預設內容）。 */
export function toFields(state = {}) {
  return {
    zhuyin: text(state.zhuyin, DEFAULT_ZHUYIN),
    options: text(state.options, DEFAULT_OPTIONS),
    ...sanitizeSettings(state.settings),
  };
}

/** 六個欄位 → { zhuyin, options, settings }。 */
export function fromFields(f) {
  return { zhuyin: f.zhuyin, options: f.options, settings: Object.fromEntries(SETTING_FIELDS.map((k) => [k, f[k]])) };
}

const DEFAULT_FIELDS = Object.freeze(toFields({ zhuyin: DEFAULT_ZHUYIN, options: DEFAULT_OPTIONS, settings: DEFAULT_SETTINGS }));
/**
 * 沒有真的修改時間的內容，「時間」記著它是怎麼來的（1970-01-01T00:00:00.00xZ：比任何真的修改都舊，server.py 照時間合併）。
 * - OLD_TIME（0）：以前的版本留下的（version 1 的存檔沒有修改時間，之前的版本也用 0）：不知道有沒有人改過、什麼時候改的
 *   （改回預設內容的也是 0）。同一份存檔接著寫下去的（更新時沒換掉 saved-state.json），比這個瀏覽器上次看到的新。
 * - OLD_FILL_TIME（1）：前兩版補進存檔的舊版內容（和 UNKNOWN_EDIT_TIME 一樣）。
 * - NEVER_EDITED_TIME（2）：從來沒有人改過（預設內容）。
 * - UNKNOWN_EDIT_TIME（3）：還沒有 server.py 的版本留下的內容，補進存檔裡從來沒有人改過的區。
 * - CARRIED_TIME（4）：不知道是什麼時候改的內容，沒和存檔比過就放進存檔的（還沒有 saved-state.json 時整份存進去的，
 *   例如整個遊戲資料夾換過以後先打開的瀏覽器記著的內容）：和別的地方的內容誰比較新不知道。
 */
export const OLD_TIME = 0;
export const OLD_FILL_TIME = 1;
export const NEVER_EDITED_TIME = 2;
export const UNKNOWN_EDIT_TIME = 3;
export const CARRIED_TIME = 4;
/** 真的修改時間（使用者改的，或比過、決定要用的）。 */
const isReal = (t) => t > CARRIED_TIME;
const isFillTime = (t) => t === OLD_FILL_TIME || t === UNKNOWN_EDIT_TIME;

/**
 * 存檔裡還是預設內容（兩個區都是以前的預設內容也算）、沒有真的修改時間的欄位：
 * never：從來沒有人改過（NEVER_EDITED_TIME）；old：以前的版本留下的（OLD_TIME，可能是改回預設內容的）；
 * fillable：舊版的內容可以補進去的（never，加上 version 2 的存檔裡 old 的：version 1 的存檔沒有記修改時間，改回預設內容的也是 0）。
 */
function untouchedFields(record) {
  const oldDefaults = replaceOldDefaults(record.values.zhuyin, record.values.options).replaced;
  const plain = (f) => record.values[f] === DEFAULT_FIELDS[f] || (oldDefaults && TEXT_FIELDS.has(f));
  const never = new Set(FIELDS.filter((f) => record.times[f] === NEVER_EDITED_TIME && plain(f)));
  const old = new Set(FIELDS.filter((f) => record.times[f] === OLD_TIME && plain(f)));
  return { never, old, fillable: new Set([...never, ...(record.v1 ? [] : old)]) };
}

/**
 * 這個瀏覽器存檔確認過的 e 和存檔的 saved 不一樣，而且那份存檔是這個瀏覽器上次看過以後才寫的（不是放回去的舊檔案）：
 * 'take'（用存檔的）| 'send'（存檔裡的是沒有人改過的：這裡的送回去）| 'older'、'unknown'（問使用者）。
 * - 存檔裡是比較晚的真的修改 → take。
 * - 這裡是真的修改，存檔的比較舊（例如資料夾換過、比較舊的瀏覽器重新做了存檔）：存檔裡沒有人改過 → send，其他 → older。
 * - 兩邊都沒有修改時間（以前的版本留下的）：這裡從來沒改過 → take；存檔裡從來沒有人改過 → send；
 *   存檔是以前的版本寫的（OLD_TIME，同一份存檔接著寫下去的）→ take；補進去的舊版內容、這裡是預設內容 → take；
 *   其他（重新做存檔時帶進去的、這裡也有以前的內容）→ unknown：看不出哪一份比較新。
 */
function decide(f, e, saved, untouched) {
  if (isReal(saved.time) && !(isReal(e.time) && e.time > saved.time)) return 'take';
  if (isReal(e.time)) return untouched.never.has(f) || untouched.old.has(f) ? 'send' : 'older';
  if (e.time === NEVER_EDITED_TIME) return 'take';
  if (untouched.never.has(f)) return 'send';
  if (saved.time === OLD_TIME) return 'take';
  if (isFillTime(saved.time) && e.time === OLD_TIME && e.value === DEFAULT_FIELDS[f]) return 'take';
  return 'unknown';
}

export function sameState(a, b) {
  const x = toFields(a);
  const y = toFields(b);
  return FIELDS.every((f) => x[f] === y[f]);
}

/** 毫秒 ↔ 2026-12-12T03:04:05.678Z；格式不對 → null。 */
export const formatTime = (ms) => new Date(ms).toISOString();
export function parseTime(value) {
  if (typeof value !== 'string' || !ISO_RE.test(value)) return null;
  const ms = Date.parse(value);
  return isTime(ms) ? ms : null;
}

/** a 比 b 新嗎：time 比較晚；一樣晚的話內容比較「大」（同一毫秒的兩個修改，每個分頁都選同一個）。 */
function newer(a, b) {
  if (a.time !== b.time) return a.time > b.time;
  return JSON.stringify(a.value) > JSON.stringify(b.value);
}

/** 兩個欄位的資料是不是一樣（寫 localStorage、比分頁之間的內容用）。 */
const sameEntry = (a, b) => a.value === b.value && a.time === b.time && a.pending === b.pending
  && Boolean(a.legacy) === Boolean(b.legacy) && Boolean(a.guess) === Boolean(b.guess) && Boolean(a.fill) === Boolean(b.fill)
  && a.base === b.base && a.conflict?.value === b.conflict?.value && a.conflict?.reason === b.conflict?.reason;

/** a 改成 b 改的那一段：a 的 [start, end) 換成 text（前面、後面一樣的部分都不算）。 */
function changedPart(a, b) {
  const max = Math.min(a.length, b.length);
  let start = 0;
  while (start < max && a[start] === b[start]) start += 1;
  let tail = 0;
  while (tail < max - start && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  return { start, end: a.length - tail, text: b.slice(start, b.length - tail) };
}

/**
 * 同一段文字 base，這裡改成 mine、別的地方改成 theirs：兩邊改的那一段不重疊時兩個都留著，重疊（改了同一段）→ null。
 * 兩邊都在同一個地方加字時：在最後面的話這裡加的放在後面（游標在最後面，接著打的字接在別人加的後面），
 * 其他地方這裡加的放在前面（游標在原來的位置）。和 setup.js 的 caretAfter 一樣。
 */
export function mergeText(base, mine, theirs) {
  if (mine === theirs || theirs === base) return mine;
  if (mine === base) return theirs;
  const m = changedPart(base, mine);
  const t = changedPart(base, theirs);
  let first;
  let second;
  if (m.start === m.end && t.start === t.end && m.start === t.start) [first, second] = m.start === base.length ? [t, m] : [m, t];
  else if (m.end <= t.start) [first, second] = [m, t];
  else if (t.end <= m.start) [first, second] = [t, m];
  else return null;
  return base.slice(0, first.start) + first.text + base.slice(first.end, second.start) + second.text + base.slice(second.end);
}

/**
 * 上一版（沒有 rev）的規則，只用在上一版的分頁寫的 localStorage：和它用一樣的規則才不會兩邊一直互相寫回去。
 * 都是 pending：比較新的修改；一份 pending：存檔的一樣新或更新就用存檔的；都不是：incoming。
 */
function pickByTime(mine, incoming) {
  let pick;
  if (mine.pending && incoming.pending) pick = newer(incoming, mine) ? incoming : mine;
  else if (mine.pending) pick = incoming.time >= mine.time ? incoming : mine;
  else if (incoming.pending) pick = mine.time >= incoming.time ? mine : incoming;
  else pick = incoming;
  if (pick === mine || sameEntry(pick, mine)) return mine;
  return { value: pick.value, time: pick.time, pending: pick.pending, rev: mine.rev + 1 };
}

/**
 * 同一個欄位，這個分頁的 mine 和 localStorage（別的分頁寫的）incoming 留哪一份：rev 比較大的（這個瀏覽器裡比較晚的狀態）。
 * rev 一樣（兩個分頁同時換了）：pending 的修改優先，都是或都不是就比 newer（每個分頁都選同一個）。
 * 所以拿掉了的 pending（rev 加過 1）不會被還沒看到的分頁寫回來；同時打的新修改也不會被拿掉。
 */
export function pickEntry(mine, incoming) {
  if (!Number.isInteger(incoming.rev)) return pickByTime(mine, incoming);
  if (incoming.rev !== mine.rev) return incoming.rev > mine.rev ? incoming : mine;
  if (mine.pending !== incoming.pending) return mine.pending ? mine : incoming;
  return newer(incoming, mine) ? incoming : mine;
}

/**
 * 收到的存檔（GET 或 PUT 的回應）裡的這個欄位 { value, time }，能不能拿掉 pending 的修改 e：
 * 存檔的比它新，或一樣新、一樣的內容（存進去了，或別的地方後來又改了）；sent：PUT 送出的就是 e（server 處理過了）。
 * 一樣新、內容不一樣不算（兩個瀏覽器剛好用了同一個時間）：再送一次，server 會收。
 */
export function settles(e, { value, time }, sent = null) {
  if (sent && sent.time === e.time && sent.value === e.value) return true;
  return time > e.time || (time === e.time && value === e.value);
}

/**
 * GET／PUT 回應的存檔 → { updatedAt, values: 六個欄位, times: 毫秒 }；格式不對 → null。
 * 上一版的 server.py（version 1，沒有 changedAt）也讀得懂：每個欄位當成 1970 年改的。
 */
export function parseServerState(data) {
  if (!isObject(data) || (data.version !== STATE_VERSION && data.version !== 1)) return null;
  if (typeof data.zhuyin !== 'string' || typeof data.options !== 'string' || !isObject(data.settings)) return null;
  const updatedAt = parseTime(data.updatedAt);
  const changed = data.changedAt ?? {};
  if (updatedAt === null || !isObject(changed)) return null;
  const times = {};
  for (const f of FIELDS) {
    times[f] = changed[f] === undefined ? OLD_TIME : parseTime(changed[f]);
    if (times[f] === null) return null;
  }
  return { updatedAt, values: toFields(data), times };
}

const isRev = (n) => Number.isSafeInteger(n) && n >= 0;

/** localStorage 裡記著的一個欄位的內容（base、conflict）→ 整理過的內容；文字的區不是文字 → undefined。 */
function cleanValue(f, v) {
  if (TEXT_FIELDS.has(f)) return typeof v === 'string' ? text(v, '') : undefined;
  return sanitizeSettings({ [f]: v })[f];
}

/**
 * localStorage 的 zhuyinDrop.v3 → 六個欄位的資料；沒有 sync（上一版寫的、或手動放的）→ null。
 * 沒有 revs（前一版的分頁寫的）：rev 是 undefined，合併時用前一版的規則（pickByTime）。
 * legacy：還沒有 server.py 的版本留下的內容、還沒和存檔比過的欄位（pending 的不算）。
 * guess、fill、bases：pending 的修改是上一版的（時間是猜的）、是補進去的舊版內容、修改之前的內容；conflicts：在問使用者的欄位。
 */
function parseStored(raw) {
  try {
    const data = JSON.parse(raw ?? 'null');
    const meta = data?.sync;
    if (!isObject(data) || !isObject(meta) || !isObject(meta.times) || !Array.isArray(meta.pending)) return null;
    const values = toFields(data);
    const revs = isObject(meta.revs) ? meta.revs : null;
    const list = (key) => (Array.isArray(meta[key]) ? meta[key] : []);
    const [legacy, guess, fill] = [list('legacy'), list('guess'), list('fill')];
    const bases = isObject(meta.bases) ? meta.bases : {};
    const conflicts = isObject(meta.conflicts) ? meta.conflicts : {};
    return Object.fromEntries(FIELDS.map((f) => {
      const pending = meta.pending.includes(f);
      const base = pending && Object.hasOwn(bases, f) ? cleanValue(f, bases[f]) : undefined;
      const c = !pending && isObject(conflicts[f]) && CONFLICT_REASONS.includes(conflicts[f].reason) ? cleanValue(f, conflicts[f].value) : undefined;
      return [f, {
        value: values[f],
        time: isTime(meta.times[f]) ? meta.times[f] : 0,
        pending,
        rev: revs ? (isRev(revs[f]) ? revs[f] : 0) : undefined,
        ...(!pending && legacy.includes(f) ? { legacy: true } : {}),
        ...(pending && guess.includes(f) ? { guess: true } : {}),
        ...(pending && fill.includes(f) ? { fill: true } : {}),
        ...(base !== undefined ? { base } : {}),
        ...(c !== undefined && c !== values[f] ? { conflict: { value: c, reason: conflicts[f].reason } } : {}),
      }];
    }));
  } catch {
    return null;
  }
}

/** zhuyinDrop.v3 是上一版的分頁寫的（只有內容，沒有 sync）→ 那個分頁畫面上的六個欄位；不是 → null。 */
function parseOldTab(raw) {
  try {
    const data = JSON.parse(raw ?? 'null');
    return isObject(data) && data.sync === undefined ? toFields(data) : null;
  } catch {
    return null;
  }
}

/** 六個欄位的資料 → 存進 zhuyinDrop.v3 的文字（loadSaved() 讀得懂：多一個 sync）。 */
function storedText(model) {
  const values = Object.fromEntries(FIELDS.map((f) => [f, model[f].value]));
  const each = (key) => Object.fromEntries(FIELDS.map((f) => [f, model[f][key]]));
  const flagged = (key) => {
    const list = FIELDS.filter((f) => model[f][key]);
    return list.length ? { [key]: list } : {};
  };
  const pick = (key, get) => {
    const list = FIELDS.filter((f) => model[f][key] !== undefined);
    return list.length ? { [`${key}s`]: Object.fromEntries(list.map((f) => [f, get(model[f])])) } : {};
  };
  return JSON.stringify({
    ...fromFields(values),
    sync: {
      times: each('time'),
      revs: each('rev'),
      pending: FIELDS.filter((f) => model[f].pending),
      ...flagged('legacy'),
      ...flagged('guess'),
      ...flagged('fill'),
      ...pick('base', (e) => e.base),
      ...pick('conflict', (e) => e.conflict),
    },
  });
}

/** 上一版的 zhuyinDrop.sync → { unsynced, base: 六個欄位, baseTime（那份存檔的 updatedAt；沒看過存檔是 null） }；沒有或壞掉 → null。 */
function readLegacySync(storage) {
  let old = null;
  try {
    old = JSON.parse(storage?.getItem(LEGACY_SYNC_KEY) ?? 'null');
  } catch {
    old = null;
  }
  if (!(isObject(old) && typeof old.unsynced === 'boolean' && isObject(old.base) && typeof old.base.zhuyin === 'string' && typeof old.base.options === 'string')) return null;
  const baseTime = Number.isFinite(old.base.updatedAt) ? Math.min(Math.max(0, Math.trunc(old.base.updatedAt)), MAX_TIME - 2) : null;
  return { unsynced: old.unsynced, base: toFields(old.base), baseTime };
}

/**
 * 第一次用這一版（zhuyinDrop.v3 沒有 sync）：內容是設定畫面從 localStorage 讀到的（screen），
 * 上一版記在 zhuyinDrop.sync 的「還沒存進去的修改」（和那時候看過的存檔 base 不一樣的欄位）變成 pending。
 * 上一版沒有記修改的時間：先當成那時候看過的存檔之後馬上改的（base 的 updatedAt + 1 毫秒），但這是猜的（guess）：
 * 先讀存檔，存檔裡那個區還是 base（之後沒有人改過）才送出；別的地方改過了 → 問使用者（可能是更新以後才在舊版的分頁改的）。
 * 沒改的區是那時候看過的存檔裡的內容，那份存檔沒有記修改的時間：OLD_TIME（不是那份存檔的 updatedAt：那不是修改的時間，
 * 整個資料夾換過以後重新做存檔時，會讓比較舊的內容看起來比較新）。seen 是那份存檔的 updatedAt。
 * 沒有看過存檔（一直是用靜態主機打開的）：不知道和存檔誰比較晚，當成現在改的（和上一版一樣，存進去）；預設內容的區沒有人改過。
 * 連 zhuyinDrop.sync 都沒有，但有 zhuyinDrop.v3（oldContent：還沒有 server.py 的版本存的）：和預設內容不一樣的欄位是使用者改的，
 * 但不知道是什麼時候：記成 legacy（不送出），收到存檔時才比（accept）。
 * 存檔裡從來沒有人改過的區補進去，一樣的就好了，不一樣的問使用者；還沒有存檔時補進去、整份存進去。
 * 回傳 { model, seen }。
 */
function legacyModel(storage, screen, now, oldContent) {
  const old = readLegacySync(storage);
  const plain = (f) => screen[f] === DEFAULT_FIELDS[f];
  if (old === null) {
    // 第一次打開（沒有 localStorage），或還沒有 server.py 的版本的內容：預設內容的區從來沒有人改過，其他的是舊版的內容（legacy）
    const model = Object.fromEntries(FIELDS.map((f) => {
      if (plain(f)) return [f, { value: screen[f], time: NEVER_EDITED_TIME, pending: false, rev: 0 }];
      return [f, { value: screen[f], time: OLD_TIME, pending: false, rev: oldContent ? 1 : 0, ...(oldContent ? { legacy: true } : {}) }];
    }));
    return { model, seen: null };
  }
  const guess = old.baseTime !== null;
  const editTime = guess ? old.baseTime + 1 : Math.min(MAX_TIME - 1, now);
  const model = Object.fromEntries(FIELDS.map((f) => {
    const edited = old.unsynced && screen[f] !== old.base[f];
    if (edited) return [f, { value: screen[f], time: editTime, pending: true, rev: 1, ...(guess ? { guess: true, base: old.base[f] } : {}) }];
    // 上一版看過的存檔裡的內容：那個存檔沒有記修改時間（預設內容也可能是改回去的）。沒看過存檔（靜態主機）的預設內容沒有人改過
    return [f, { value: screen[f], time: !guess && plain(f) ? NEVER_EDITED_TIME : OLD_TIME, pending: false, rev: 0 }];
  }));
  return { model, seen: old.baseTime };
}

/**
 * fetch：瀏覽器的 window.fetch；storage：localStorage（可以是 null）；
 * clock：{ setTimeout, clearTimeout, now }；read() → 設定畫面現在的 { zhuyin, options, settings }；
 * apply(state)：把內容放到設定畫面；editing() → 游標所在的打字欄位（'zhuyin'、'options'、'totalBlocks' 或 null）；
 * composing() → 那個欄位是不是正在用輸入法組字（組字中先不換；選好字時一定會再呼叫 changed()）；onStatus(key, text)：狀態改變；
 * server：頁面是不是 server.py 送的（false → 不連 api/state，只用 localStorage）；
 * pageUrl：server 是 false、而且頁面是瀏覽器快取裡的時候，這一頁的網址（同一個網站）：再讀一次，看看現在是不是 server.py 送的。
 * onConflicts(info)：要問使用者用哪一份的欄位變了（info 見 conflicts()；都選好了是 null）。
 */
export function createSync({ fetch, storage, clock, read, apply, editing = () => null, composing = () => false, onStatus = () => {}, onConflicts = () => {}, server = true, pageUrl = null }) {
  const now = () => (typeof clock.now === 'function' ? clock.now() : Date.now());
  /**
   * 'pending'（還在問）| 'server'（有存檔 server）|
   * 'offline'（server.py 送的頁面，但現在讀不到存檔）| 'local'（靜態主機：只用 localStorage）
   */
  let mode = 'pending';
  let status = null;
  /** 不是 null：server.py 不接受這個網址（403、404、不是存檔的回應），最後一次問的時間。 */
  let refusedAt = null;
  /** 畫面上顯示的（最後放上畫面的內容，或使用者最後的修改）：和畫面不一樣的就是使用者剛改的。 */
  let shown;
  /** 先不換的欄位（正在組字）：存檔的內容和畫面上的不一樣，組字完、離開欄位才換。 */
  const deferred = new Set();
  /** 收到的存檔：套用了幾次、最後一次的 updatedAt（比較晚回來的舊回應不套用）。 */
  let appliedSeq = 0;
  let lastUpdatedAt = -Infinity;
  let timer = null;
  let inflight = null;
  let again = false;
  /** 收到的存檔是以前的預設內容、換成了現在的：馬上存回去。 */
  let resend = false;
  let checking = 0;
  let flushing = 0;
  let lastFlushBody = null;
  /** 離開過這個視窗（失焦、分頁隱藏）以後還沒讀過存檔：打的字可能是接在舊的內容上的，先讀存檔再送（才合併得到）。 */
  let returning = false;
  /** GET 還在問。 */
  let looking = false;
  /** 離開過視窗以後、或 GET 還在問的時候打的字（可能接在舊的內容上）：收到存檔時合併，就算是放回去的比較舊的檔案也一樣。 */
  const staleEdits = new Set();
  /** 這個瀏覽器看過的最後一份存檔的 updatedAt（SEEN_KEY；不知道 → null）。 */
  let seen = null;
  /** 最後一次告訴 onConflicts 的內容（一樣就不再說）。 */
  let lastConflicts = 'null';
  const counts = { gets: 0, puts: 0, applied: 0, pageChecks: 0 };

  function getItem(key) {
    try {
      return storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }
  const getStored = () => getItem(STORAGE_KEY);

  /** 同一個瀏覽器的分頁看過的最後一份存檔（每個分頁都只會把它往後推）。 */
  function readSeen() {
    const n = Number(getItem(SEEN_KEY) ?? NaN);
    return isTime(n) ? n : null;
  }
  function saw(updatedAt) {
    const known = readSeen();
    if (known !== null) seen = Math.max(seen ?? known, known);
    if (seen !== null && updatedAt <= seen) return;
    seen = updatedAt;
    try {
      storage?.setItem(SEEN_KEY, String(updatedAt));
    } catch {
      // 存不了：這個分頁還記著
    }
  }

  function setStored(value) {
    try {
      storage?.setItem(STORAGE_KEY, value);
      storage?.setItem(MODEL_KEY, value);
      return true;
    } catch {
      return false; // 存不了（無痕模式、空間滿了）：這個分頁還記著
    }
  }

  /** 上一版的分頁最後寫的內容（OLD_TAB_KEY；存不了時記在這個分頁裡）。 */
  let oldTab = null;
  function readOldTab() {
    try {
      const data = JSON.parse(getItem(OLD_TAB_KEY) ?? 'null');
      if (isObject(data) && isObject(data.values) && isTime(data.at)) return { values: toFields(fromFields(data.values)), at: data.at };
    } catch {
      // 壞掉的：用這個分頁記著的
    }
    return oldTab;
  }
  function writeOldTab(values) {
    oldTab = { values, at: now() };
    try {
      storage?.setItem(OLD_TAB_KEY, JSON.stringify(oldTab));
    } catch {
      // 存不了：這個分頁還記著
    }
  }

  const nextTime = (t) => Math.min(MAX_TIME - 1, Math.max(now(), t + 1));
  /** 正在用輸入法組字的欄位：還沒選好的注音不算修改，畫面上也先不換（換掉會打斷組字）。 */
  const held = () => (composing() ? editing() : null);
  const pendingFields = () => FIELDS.filter((f) => model[f].pending);
  /** 現在可以送出的 pending 修改（時間是猜的上一版的修改要先和存檔比過）。 */
  const sendable = () => FIELDS.filter((f) => model[f].pending && !model[f].guess);

  /**
   * f 的新修改（使用者打的，或上一版的分頁改的）：pending，時間至少比原本的新 1 毫秒。
   * 兩個區記著修改之前的內容（base，合併別的地方同時改的用；舊版的內容不是存檔裡來的，不算）。
   * 改的是上一版的修改（guess）：還是要先和存檔比，base 是上一版那個修改之前的內容。
   */
  function edit(f, value, time = nextTime(model[f].time)) {
    const e = model[f];
    const base = e.pending ? e.base : e.legacy ? undefined : e.value;
    model[f] = {
      value,
      time,
      pending: true,
      rev: e.rev + 1,
      ...(e.guess ? { guess: true } : {}),
      ...(base !== undefined && (e.guess || TEXT_FIELDS.has(f)) ? { base } : {}),
    };
  }

  /** 畫面上使用者改了、還沒記下來的欄位 → pending（組字中的欄位不算）。 */
  function capture() {
    const screen = toFields(read());
    const skip = held();
    for (const f of FIELDS) {
      if (f === skip || screen[f] === shown[f]) continue;
      edit(f, screen[f]);
      shown[f] = screen[f];
      if (returning || looking) staleEdits.add(f);
    }
  }

  /** 上一版的分頁上一次寫的內容（沒有紀錄時：上一版的 zhuyinDrop.sync 記著的 base）。 */
  function oldTabBefore() {
    const before = readOldTab();
    if (before) return before;
    const legacy = readLegacySync(storage);
    return legacy?.unsynced ? { values: legacy.base, at: legacy.baseTime ?? now() } : null;
  }

  /**
   * localStorage 的 raw 是上一版的分頁寫的（整個畫面，沒有 sync）：和它上一次寫的（OLD_TAB_KEY）不一樣的欄位是它改的
   * → pending（這個分頁已經有一樣的內容就不用）。回傳 { old: raw 是不是上一版寫的, merged: 有沒有合併到它的修改 }。
   */
  function mergeOldTab(raw) {
    const values = parseOldTab(raw);
    if (!values) return { old: false, merged: false };
    const before = oldTabBefore();
    let merged = false;
    if (before) {
      for (const f of FIELDS) {
        if (values[f] === before.values[f] || values[f] === model[f].value) continue;
        edit(f, values[f]);
        merged = true;
      }
    }
    writeOldTab(values);
    return { old: true, merged };
  }

  /**
   * 打開時讀到的、或收到的存檔的兩個區都是以前的預設內容（使用者剛打的不算）→ 兩區一起換成現在的預設內容。
   * fromServer：是存檔的內容，換了以後要存回去（pending，時間只比原本的新一點：不會蓋掉別的地方後來的修改）。
   */
  function normalize(fromServer) {
    if (model.zhuyin.pending || model.options.pending) return;
    const { replaced, zhuyin, options } = replaceOldDefaults(model.zhuyin.value, model.options.value);
    if (!replaced) return;
    for (const [f, value] of [['zhuyin', zhuyin], ['options', options]]) {
      const e = model[f];
      // 存回去的時間：真的修改之後 1 毫秒；沒有修改時間的是「從來沒有人改過」（以前的預設內容不是誰打的），一樣新時 server 也會換
      const time = isReal(e.time) ? Math.min(MAX_TIME - 1, e.time + 1) : Math.max(e.time, NEVER_EDITED_TIME);
      model[f] = fromServer ? { value, time, pending: true, rev: e.rev + 1 } : { ...e, value, rev: e.rev + 1 };
    }
    if (fromServer) resend = true;
  }

  /** 內容放上畫面；正在組字的欄位先不換。 */
  function render() {
    const screen = toFields(read());
    const hold = held();
    const next = { ...screen };
    let change = false;
    for (const f of FIELDS) {
      const { value } = model[f];
      if (f === hold) {
        if (value === screen[f]) deferred.delete(f);
        else deferred.add(f);
        continue;
      }
      deferred.delete(f);
      shown[f] = value;
      if (screen[f] !== value) {
        next[f] = value;
        change = true;
      }
    }
    if (change) {
      apply(fromFields(next));
      counts.applied += 1;
      // 畫面上顯示的是放進去以後讀得到的（欄位可能整理過內容）：之後和它不一樣的才是使用者改的
      const after = toFields(read());
      for (const f of FIELDS) if (f !== hold) shown[f] = after[f];
    }
  }

  /**
   * 每次動到資料都經過這裡：localStorage（別的分頁寫的）合併進來 → 畫面上的修改 → mutate（例如收到的存檔）
   * → 寫回 localStorage → 放上畫面。localStorage 是上一版的分頁寫的：它改的欄位合併進來，寫成這一版的格式。
   * 不是存檔的格式（壞掉、手動放的）時不合併，自己有改才寫。
   * written：storage 事件帶來的、別的分頁寫的內容（上一版的分頁寫的、之後又被別的分頁蓋掉的也要合併）。
   */
  function update(mutate, written = null) {
    let merged = written !== null && parseStored(written) === null && mergeOldTab(written).merged;
    const raw = getStored();
    const stored = parseStored(raw);
    let old = false;
    if (stored) {
      for (const f of FIELDS) model[f] = pickEntry(model[f], stored[f]);
    } else {
      const result = mergeOldTab(raw);
      old = result.old;
      merged ||= result.merged;
    }
    const before = storedText(model);
    capture();
    mutate?.();
    const after = storedText(model);
    if (stored || old ? after !== raw : after !== before) setStored(after);
    render();
    notify();
    return merged;
  }

  /**
   * 要問使用者的欄位 → { fields, reasons, mine, file }：mine 是這個瀏覽器的那一份、file 是存檔的（畫面上的）
   * （都是 { zhuyin, options, settings }，沒有在問的欄位兩份一樣）；沒有 → null。
   */
  function conflicts() {
    const fields = FIELDS.filter((f) => model[f].conflict);
    if (!fields.length) return null;
    const file = Object.fromEntries(FIELDS.map((f) => [f, model[f].value]));
    const mine = Object.fromEntries(FIELDS.map((f) => [f, model[f].conflict ? model[f].conflict.value : model[f].value]));
    const reasons = CONFLICT_REASONS.filter((r) => fields.some((f) => model[f].conflict.reason === r));
    return { fields, reasons, mine: fromFields(mine), file: fromFields(file) };
  }

  function notify() {
    const info = conflicts();
    const key = JSON.stringify(info);
    if (key === lastConflicts) return;
    lastConflicts = key;
    onConflicts(info);
  }

  function setStatus(key) {
    if (key === status) return;
    status = key;
    onStatus(key, SYNC_MESSAGES[key]);
  }

  /**
   * 收到的存檔合併進來（送出以後又套用過別的存檔、這個又沒有比較新：比較晚回來的舊回應，不套用）。
   * sent：PUT 的回應時，送出的 pending 修改（{ 欄位: { value, time } }）：server 處理過了，拿掉（沒有又改過的話）。
   * basedOn：PUT 的回應時，合併進去的那一份存檔的 updatedAt（GET 的回應就是 record.updatedAt）。
   * 其他 pending 的修改只在存檔確認過時拿掉（settles）；不是 pending 的欄位用存檔的，
   * 例外（見最上面）：舊版的內容、時間是猜的修改、在問使用者的欄位，和這個瀏覽器上次看過以後才寫的、比這裡舊的存檔。
   */
  function accept(record, seq, sent = null, basedOn = null) {
    if (seq !== appliedSeq && record.updatedAt <= lastUpdatedAt) return;
    appliedSeq += 1;
    lastUpdatedAt = record.updatedAt;
    update(() => {
      // 存檔確認的是這個瀏覽器剛打的內容：就算剛好是以前的預設內容也不換（不會打完字就跳掉）
      const ours = model.zhuyin.pending || model.options.pending;
      const untouched = untouchedFields(record);
      const known = readSeen();
      const lastSeen = known === null ? seen : Math.max(seen ?? known, known);
      // 這一份存檔是這個瀏覽器上次看過存檔以後才寫的（不是放回去的比較舊的檔案）
      const later = lastSeen === null || (basedOn ?? record.updatedAt) > lastSeen;
      for (const f of FIELDS) {
        const e = model[f];
        const saved = { value: record.values[f], time: record.times[f] };
        const take = (extra = {}) => ({ ...saved, pending: false, rev: e.rev + 1, ...extra });
        const ask = (reason) => take({ conflict: { value: e.value, reason } });
        if (e.conflict) {
          // 還在問：畫面上是存檔的（換成存檔現在的），這個瀏覽器的那一份等使用者選；存檔變成一樣的就不用問了
          if (saved.value === e.conflict.value) model[f] = take();
          else if (saved.value !== e.value || saved.time !== e.time) model[f] = take({ conflict: e.conflict });
        } else if (e.legacy) {
          // 還沒有 server.py 的版本的內容：一樣 → 好了；存檔裡這個區從來沒有人改過 → 補進去，馬上存；別的內容 → 問
          if (saved.value === e.value) model[f] = take();
          else if (untouched.fillable.has(f)) {
            model[f] = { value: e.value, time: UNKNOWN_EDIT_TIME, pending: true, rev: e.rev + 1, fill: true };
            resend = true;
          } else model[f] = ask('legacy');
        } else if (e.guess) {
          // 上一版的修改（時間是猜的）：存檔還是它之前的內容 → 當成現在改的送出；一樣 → 好了；別的地方改過了 → 問
          if (saved.value === e.value) model[f] = take();
          else if (saved.value === e.base) {
            model[f] = { value: e.value, time: nextTime(Math.max(e.time, saved.time)), pending: true, rev: e.rev + 1, ...(TEXT_FIELDS.has(f) ? { base: saved.value } : {}) };
            resend = true;
          } else model[f] = ask('legacy');
        } else if (e.fill) {
          // 補進去的舊版內容：存進去了 → 好了；被別的內容比下去了（同時有別的瀏覽器存了）→ 問
          if (saved.value === e.value) model[f] = take();
          else if (!untouched.fillable.has(f)) model[f] = ask('legacy');
        } else if (e.pending) {
          if (settles(e, saved, sent?.[f])) model[f] = take();
          else if ((later || staleEdits.has(f)) && typeof e.base === 'string' && saved.value !== e.base && saved.value !== e.value) {
            // 這裡打的字接在比較舊的內容上（別的地方之後改了這個區、這裡還沒看到）：改的地方不重疊就兩個都留著。
            // 放回去的比較舊的檔案只合併剛剛回來時打的字（以前留下的 pending，例如關分頁時送出、server.py 處理過的修改：
            // 照樣送出，server.py 不會再用它蓋掉換上的檔案）
            const merged = mergeText(e.base, e.value, saved.value);
            if (merged !== null) model[f] = { value: merged, time: nextTime(Math.max(e.time, saved.time)), pending: true, rev: e.rev + 1, base: saved.value };
          }
        } else if (e.value !== saved.value || e.time !== saved.time) {
          // 存檔是這裡上次看過以後才寫的，內容不一樣：通常是別的地方後來改的（用存檔的）；
          // 也可能是別的地方沒看過這裡的內容就做的（例如資料夾換過），見 decide()
          const how = later && e.value !== saved.value ? decide(f, e, saved, untouched) : 'take';
          if (how === 'send') {
            // 存檔裡那個區從來沒有人改過 → 這裡的送回去（這裡的也不知道修改的時間時：CARRIED_TIME）
            model[f] = { value: e.value, time: isReal(e.time) ? e.time : CARRIED_TIME, pending: true, rev: e.rev + 1, ...(TEXT_FIELDS.has(f) ? { base: saved.value } : {}) };
            resend = true;
          } else model[f] = how === 'take' ? take() : ask(how);
        }
      }
      if (!ours) normalize(true);
      saw(record.updatedAt);
    });
  }

  async function call(method, body, { keepalive = false } = {}) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const t = clock.setTimeout(() => controller?.abort(), method === 'PUT' ? SAVE_TIMEOUT_MS : LOAD_TIMEOUT_MS);
    try {
      const init = {
        method,
        headers: method === 'PUT' ? { 'Content-Type': 'application/json', 'X-Zhuyin-Drop': '1' } : { Accept: 'application/json' },
        cache: 'no-store',
        credentials: 'omit',
        mode: 'same-origin',
        redirect: 'error',
        signal: controller?.signal,
      };
      if (body !== undefined) init.body = body;
      if (keepalive) init.keepalive = true;
      if (method === 'PUT') counts.puts += 1;
      else counts.gets += 1;
      const res = await fetch(STATE_URL, init);
      const type = res.headers?.get?.('content-type') ?? '';
      // 不是 JSON（或壞掉的 JSON）：不是存檔 server 的回應，和連不到分開
      const data = res.status === 200 && /^application\/json\b/i.test(type) ? await res.json().catch(() => null) : null;
      return { status: res.status, data, basedOn: parseTime(res.headers?.get?.(BASED_ON_HEADER) ?? null) };
    } catch {
      return { status: 0, data: null, basedOn: null }; // 連不到、逾時
    } finally {
      clock.clearTimeout(t);
    }
  }

  /**
   * 回應 → 'record'（收到存檔）| 'empty'（GET 204：還沒有存檔）| 'failed' | 'refused' | 'tooLarge'。
   * 連不到、逾時、5xx、PUT 400（例如還是上一版的 server.py）→ 失敗，會再試；403、404、不是存檔的回應 → server 不接受這個網址。
   * 已經連上過時，切回來的 GET 失敗不算存檔失敗（狀態不變）。
   */
  function handle(method, res, seq, sent = null) {
    const record = res.status === 200 ? parseServerState(res.data) : null;
    // 上一版的 server.py 寫的存檔（version 1）：沒有記修改時間，改回預設內容的區也是 0
    if (record) record.v1 = res.data.version === 1;
    if (record || (method === 'GET' && res.status === 204)) {
      mode = 'server';
      refusedAt = null;
      setStatus('shared');
      if (record) accept(record, seq, method === 'PUT' ? sent : null, method === 'PUT' ? res.basedOn : null);
      return record ? 'record' : 'empty';
    }
    if (method === 'PUT' && res.status === 413) {
      mode = 'server';
      setStatus('tooLarge');
      return 'tooLarge';
    }
    const failed = res.status === 0 || res.status >= 500 || (method === 'PUT' && res.status === 400);
    if (mode === 'server') {
      if (method === 'PUT') setStatus('failed');
      return 'failed';
    }
    mode = 'offline';
    refusedAt = failed ? null : now();
    setStatus(failed ? 'failed' : 'local');
    return failed ? 'failed' : 'refused';
  }

  /** 要送出的 pending 修改：{ 欄位: { value, time } }。 */
  const sentEdits = () => Object.fromEntries(sendable().map((f) => [f, { value: model[f].value, time: model[f].time }]));

  /**
   * PUT 的內容：六個欄位的內容和修改時間，edited 是可以送出的 pending 的欄位；太長 → null。
   * 沒有修改時間的區（OLD_TIME：以前的版本留下的）送 CARRIED_TIME：server.py 只在還沒有存檔、整份收下時用這些時間，
   * 那時候這些內容是沒和存檔比過就放進去的（別的瀏覽器有不一樣的內容時會問，不會當成從來沒有人改過，也不會當成同一份存檔接著寫的）。
   */
  function payload() {
    const values = Object.fromEntries(FIELDS.map((f) => [f, model[f].value]));
    const wire = (e) => (!e.pending && e.time === OLD_TIME ? CARRIED_TIME : e.time);
    const body = JSON.stringify({
      version: STATE_VERSION,
      ...fromFields(values),
      changedAt: Object.fromEntries(FIELDS.map((f) => [f, formatTime(wire(model[f]))])),
      edited: sendable(),
    });
    return new TextEncoder().encode(body).length > MAX_BODY_BYTES ? null : body;
  }

  async function put({ keepalive = false } = {}) {
    const body = payload();
    if (body === null) {
      setStatus('tooLarge');
      return 'tooLarge';
    }
    const seq = appliedSeq;
    const sent = sentEdits();
    return handle('PUT', await call('PUT', body, { keepalive }), seq, sent);
  }

  /**
   * 一次 GET 或 PUT：有 pending 的修改就 PUT（回應就是合併後的存檔），沒有就 GET；204 而且不是預設內容 → PUT 一次。
   * 先 GET 再送的時候：離開過這個視窗以後（打的字可能接在舊的內容上）、有時間是猜的上一版的修改（要先和存檔比）。
   * 還沒有存檔（204）時沒有可以比的：舊版的內容補進去（fill），上一版的修改照樣送出。
   */
  async function exchangeOnce() {
    update();
    if (sendable().length && !returning && !pendingFields().some((f) => model[f].guess)) return put();
    const seq = appliedSeq;
    looking = true;
    let got;
    try {
      got = handle('GET', await call('GET'), seq);
    } finally {
      looking = false;
    }
    if (got === 'record' || got === 'empty') {
      returning = false;
      staleEdits.clear();
    }
    if (got === 'failed') {
      // 讀不到存檔（server.py 停了、很慢）：可以送的修改照樣 PUT（server 一個區一個區合併，不會蓋掉別的地方改的區）；
      // 存不進去時狀態是「存到遊戲資料夾失敗，會再試一次」，不會一直顯示「已存到」
      if (sendable().length) {
        const result = await put();
        if (result === 'record') {
          returning = false;
          staleEdits.clear();
        }
        return result;
      }
      if (pendingFields().length) setStatus('failed');
    }
    if (got === 'empty') {
      // 還沒有存檔：舊版的內容、上一版的修改（時間是猜的）照樣整份存進去，但沒和存檔比過、不知道是什麼時候改的：CARRIED_TIME
      // （別的瀏覽器有不一樣的、也是以前的內容時會問，不會因為猜的時間就不聲不響地用這裡的）
      update(() => {
        for (const f of FIELDS) {
          const e = model[f];
          if (e.legacy) model[f] = { value: e.value, time: CARRIED_TIME, pending: true, rev: e.rev + 1, fill: true };
          else if (e.guess) model[f] = { value: e.value, time: CARRIED_TIME, pending: true, rev: e.rev + 1 };
        }
      });
      if (sendable().length || FIELDS.some((f) => model[f].value !== DEFAULT_FIELDS[f])) return put();
    }
    // 讀過存檔了，還有要送的（離開過這個視窗以後打的字、和存檔比過的上一版的修改）：馬上再來一次（PUT）
    if (got === 'record' && sendable().length) resend = true;
    return got;
  }

  /**
   * 同時只有一個請求。還在送的時候又要存 → 送完再來一次；又要看存檔（join：切回來）→ 等那一個就好
   * （PUT 的回應也是整份存檔，GET 是剛剛才送的）。
   */
  function exchange({ join = false } = {}) {
    if (inflight) {
      if (!join) again = true;
      return inflight;
    }
    inflight = (async () => {
      try {
        let result;
        do {
          again = false;
          resend = false;
          result = await exchangeOnce();
        } while (again || (resend && result === 'record'));
        // 比較晚回來的舊回應沒套用：pending 的修改還在，再送一次
        if (result === 'record' && mode === 'server' && pendingFields().length && timer === null) schedule();
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  function schedule() {
    if (timer !== null) clock.clearTimeout(timer);
    timer = clock.setTimeout(() => {
      timer = null;
      save();
    }, SAVE_DELAY_MS);
  }

  /** 存修改（0.5 秒的計時器到了）。 */
  async function save() {
    if (timer !== null) {
      clock.clearTimeout(timer);
      timer = null;
    }
    // 還不知道是不是 server.py 送的頁面（快取裡的頁面還在問）、靜態主機、server 不接受這個網址：不連 api/state
    if (!server || mode === 'local' || refusedAt !== null) return;
    update();
    if (pendingFields().length) await exchange();
  }

  /** 不用快取再讀一次這一頁：是 server.py 送的（有 SERVER_MARKER）→ true；靜態主機、連不到、逾時 → false。 */
  async function servedByServer() {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const t = clock.setTimeout(() => controller?.abort(), LOAD_TIMEOUT_MS);
    try {
      counts.pageChecks += 1;
      // 和打開這一頁時一樣（同一個網站的 cookie、轉址不跟著走也不算錯誤）：靜態主機上讀自己不會有 console 錯誤
      const res = await fetch(pageUrl, {
        method: 'GET',
        headers: { Accept: 'text/html' },
        cache: 'no-store',
        credentials: 'same-origin',
        mode: 'same-origin',
        redirect: 'manual',
        signal: controller?.signal,
      });
      return res.status === 200 && (await res.text()).includes(SERVER_MARKER);
    } catch {
      return false;
    } finally {
      clock.clearTimeout(t);
    }
  }

  // 一開始：localStorage 的資料（這一版的格式），或從上一版搬過來
  let model = null;
  {
    const screen = toFields(read());
    const raw = getStored();
    const stored = parseStored(raw);
    const values = stored ? null : parseOldTab(raw);
    const copy = values ? parseStored(getItem(MODEL_KEY)) : null;
    if (stored || copy) {
      // 這一版的資料；zhuyinDrop.v3 被上一版的分頁蓋掉了的話用另外存的那一份
      model = Object.fromEntries(FIELDS.map((f) => [f, { ...(stored ?? copy)[f], rev: (stored ?? copy)[f].rev ?? 0 }]));
      // 還沒存進去的舊版內容（07de30e 把它記成 1 毫秒的 pending，或補進去時沒存成）：再和存檔比一次才送
      for (const f of FIELDS) {
        const e = model[f];
        if (e.pending && (e.fill || isFillTime(e.time))) model[f] = { value: e.value, time: OLD_TIME, pending: false, rev: e.rev + 1, legacy: true };
      }
    } else {
      ({ model, seen } = legacyModel(storage, screen, now(), values !== null));
    }
    if (values) {
      // 上一版的分頁在這一版的分頁都關掉以後又改過：和它上一次寫的不一樣的欄位是它改的。
      // 不知道是什麼時候改的：先當成那時候之後馬上改的，但時間是猜的（guess）：先和存檔比（base 是它改之前的內容）
      const before = copy ? oldTabBefore() : readOldTab();
      for (const f of FIELDS) {
        if (!before || values[f] === before.values[f] || values[f] === model[f].value) continue;
        const e = model[f];
        const time = Math.max(e.pending ? e.time : 0, Math.min(MAX_TIME - 1, before.at + 1));
        model[f] = { value: values[f], time, pending: true, rev: e.rev + 1, guess: true, base: before.values[f] };
      }
    }
    // 看過的最後一份存檔：沒記的話（前一版的資料）是存檔確認過的內容裡最晚的修改時間，或上一版記著的那份存檔的 updatedAt
    const legacySeen = seen;
    seen = readSeen();
    if (seen === null) {
      const confirmed = Math.max(0, ...FIELDS.map((f) => (model[f].pending || model[f].legacy || model[f].conflict || !isReal(model[f].time) ? 0 : model[f].time)));
      seen = confirmed > 0 ? confirmed : legacySeen;
    }
    // 上一版的分頁（如果還開著）畫面上的內容：它下一次寫的和這個比
    if (values || raw === null) writeOldTab(values ?? screen);
    shown = { ...screen };
    normalize(false);
    const initial = storedText(model);
    if (initial === raw || setStored(initial)) {
      try {
        storage?.removeItem?.(LEGACY_SYNC_KEY);
      } catch {
        // 刪不掉也沒關係：下次還是用 zhuyinDrop.v3 的
      }
    }
    render();
    notify();
  }

  return {
    /** 一打開時呼叫一次。 */
    async start() {
      if (!server && pageUrl !== null) server = await servedByServer();
      if (!server) {
        mode = 'local';
        setStatus('local');
        return;
      }
      await exchange();
    },
    /** 設定畫面改了。 */
    changed() {
      update();
      if (!server || mode === 'local' || refusedAt !== null || !pendingFields().length) return;
      schedule();
    },
    /** 切回這個分頁或視窗。 */
    async check() {
      if (!server || mode === 'local') return;
      if (refusedAt !== null && now() - refusedAt < REFUSED_RETRY_MS) return;
      checking += 1;
      try {
        await exchange({ join: true });
      } finally {
        checking -= 1;
      }
    },
    /** 分頁要隱藏或關掉了：pending 的修改馬上送（keepalive：頁面關掉也會送完；server 會合併，不用先 GET）。 */
    flush() {
      if (timer !== null) {
        clock.clearTimeout(timer);
        timer = null;
      }
      if (mode === 'local' || !server || refusedAt !== null) return undefined;
      update();
      if (!sendable().length) return undefined;
      const body = payload();
      if (body === null) {
        setStatus('tooLarge');
        return undefined;
      }
      if (flushing && body === lastFlushBody) return undefined; // 同一份（visibilitychange 之後馬上又 pagehide）
      lastFlushBody = body;
      flushing += 1;
      const seq = appliedSeq;
      const sent = sentEdits();
      return call('PUT', body, { keepalive: true }).then((res) => {
        handle('PUT', res, seq, sent);
      }).finally(() => {
        flushing -= 1;
      });
    },
    /** 別的分頁改了 localStorage（storage 事件；written：事件帶來的新內容）。上一版的分頁改的由這個分頁存。 */
    storageChanged(written = null) {
      const merged = update(undefined, typeof written === 'string' ? written : null);
      if (merged && server && mode !== 'local' && refusedAt === null) schedule();
    },
    /** 離開打字的欄位：先不換的欄位（組字到一半就離開）現在換。 */
    fieldLeft: () => (deferred.size ? update() : undefined),
    /** 離開了這個視窗（視窗失焦、分頁隱藏）：回來以後第一次存檔先讀存檔（回來時打的字可能接在舊的內容上）。 */
    left() {
      returning = true;
    },
    /** 要問使用者用哪一份的欄位（見 conflicts()）；沒有 → null。 */
    conflicts: () => conflicts(),
    /**
     * 使用者選了：'mine' → 這個瀏覽器的那一份（當成現在改的，馬上存）；'file' → 存檔的（這個瀏覽器的那一份不再用）。
     * 回傳存檔的 Promise（沒有要存的 → undefined）。
     */
    resolve(choice) {
      if (choice !== 'mine' && choice !== 'file') throw new TypeError(choice);
      update(() => {
        for (const f of FIELDS) {
          const e = model[f];
          if (!e.conflict) continue;
          if (choice === 'mine') edit(f, e.conflict.value);
          else model[f] = { value: e.value, time: e.time, pending: false, rev: e.rev + 1 };
        }
      });
      if (!server || mode === 'local' || refusedAt !== null || !pendingFields().length) return undefined;
      return exchange();
    },
    debug: () => ({
      mode,
      status,
      lastApplied: lastUpdatedAt,
      pending: pendingFields(),
      dirty: mode === 'server' && pendingFields().length > 0,
      saving: Boolean(inflight) || flushing > 0,
      stale: checking > 0,
      checkWhenDone: deferred.size > 0,
      deferred: [...deferred],
      refused: refusedAt !== null,
      ...counts,
    }),
  };
}
