// 靜態檢查：確保之後可以放到嚴格 CSP（不允許 inline script / inline 事件 / eval）的靜態主機上，
// 而且沒有任何對外的網路請求（只有同一個網站的存檔 api/state）、沒有相依套件、不需要建置。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { READINGS_META } from '../src/data/readings.js';
import { SERVER_MARKER, STATE_URL } from '../src/sync.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

function walk(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)]);
}
const jsFiles = walk('src').filter((p) => p.endsWith('.js'));
const shipped = ['index.html', 'styles.css', ...jsFiles];

test('index.html 只用外部 module script，沒有 inline script、inline 事件、inline style', () => {
  const html = read('index.html');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length >= 1);
  for (const [, attrs, body] of scripts) {
    assert.match(attrs, /\bsrc="[^"]+"/);
    assert.match(attrs, /\btype="module"/);
    assert.equal(body.trim(), '');
  }
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /<style\b/i);
  assert.match(html, /<html lang="zh-TW">/);
  assert.match(html, /Content-Security-Policy/);
});

/** 資料來源面板（授權要求標示出處）：裡面的網址只是給人看的文字。 */
const SOURCES_PANEL_RE = /<section id="sources-panel"[^>]*>([\s\S]*?)<\/section>/;

test('沒有對外網路請求、外部字型或 CDN；唯一的連線是 src/sync.js 連同一個網站的 api/state（遊戲資料夾的存檔）和這一頁自己，以及 src/boot.js 重新讀遊戲自己的檔案', () => {
  for (const p of shipped) {
    const text = p === 'index.html' ? read(p).replace(SOURCES_PANEL_RE, '') : read(p);
    assert.doesNotMatch(text, /https?:\/\//i, `${p} 有外部網址`);
    assert.doesNotMatch(text, /\b(XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts)\b/, `${p} 有網路請求`);
    assert.doesNotMatch(text, /@import|@font-face/, `${p} 有外部 CSS`);
    const fetches = text.match(/\bfetch\b/g)?.length ?? 0;
    if (p === 'src/main.js') {
      // main.js 只把瀏覽器的 fetch 交給 createSync
      assert.match(text, /fetch: \(url, init\) => window\.fetch\(url, init\),/);
      assert.equal(fetches, 2, p);
    } else if (p === 'src/sync.js') {
      // 呼叫 fetch 的網址只有 STATE_URL 和 pageUrl（快取裡的頁面再讀一次自己，見下面）
      assert.deepEqual([...text.matchAll(/\bfetch\s*\(([^,)]*)/g)].map((m) => m[1].trim()), ['STATE_URL', 'pageUrl']);
    } else if (p === 'src/boot.js') {
      // 只重新讀 FILES（遊戲資料夾裡的檔案，相對於 boot.js 的網址）
      assert.deepEqual([...text.matchAll(/\bfetch\s*\(([^,]*)/g)].map((m) => m[1].trim()), ['new URL(`../${file}`']);
      assert.match(text, /FILES\.map\(\(file\) => window\.fetch\(new URL\(`\.\.\/\$\{file\}`, import\.meta\.url\), \{/);
    } else {
      assert.equal(fetches, 0, `${p} 有網路請求`);
    }
  }
  // 相對網址：和遊戲同一個網站，不會連到別的地方；pageUrl 是這一頁自己的路徑
  assert.equal(STATE_URL, 'api/state');
  assert.match(read('src/main.js'), /pageUrl: !stateServer && pageFromCache\(\) \? window\.location\.pathname : null,/);
  const csp = read('index.html').match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] ?? '';
  assert.match(csp, /(?:^|; )connect-src 'self'(?:;|$)/);
  assert.match(csp, /(?:^|; )default-src 'self'(?:;|$)/);
});

test('src/boot.js 是唯一的進入點；快取裡是別的伺服器送的舊檔案時重新讀的 FILES 是頁面用到的每個檔案', () => {
  const html = read('index.html');
  // boot.js 一載入就會動到 document（不能在 Node 裡 import）：從原始碼讀 FILES
  const list = read('src/boot.js').match(/^const FILES = Object\.freeze\(\[([^\]]*)\]\);/m)?.[1];
  assert.ok(list, 'FILES');
  const FILES = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual([...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]), ['src/boot.js']);
  assert.deepEqual([...FILES].sort(), ['favicon.svg', 'styles.css', ...jsFiles].sort());
  assert.ok(FILES.every((f) => existsSync(join(ROOT, f))));
  for (const [, href] of html.matchAll(/<link\b[^>]*\bhref="([^"]+)"/g)) assert.ok(FILES.includes(href), href);
  assert.equal(html.match(/<meta name="zhuyin-drop-cache" content="">/g)?.length, 1);
  assert.match(read('server.py'), /CACHE_MARKER = b'<meta name="zhuyin-drop-cache" content="">'/);
  assert.match(read('server.py'), /STALE_CACHE_MARKER = b'<meta name="zhuyin-drop-cache" content="stale">'/);
  // boot.js 檢查完才載入 main.js（不是 static import：快取裡的舊 main.js 不會先跑）
  const boot = read('src/boot.js');
  assert.doesNotMatch(boot, /^import\b|\bimport\(/m);
  assert.match(boot, /script\.src = new URL\('\.\/main\.js', import\.meta\.url\)\.href;/);
});

test('純靜態主機上不連 api/state：index.html 說「local」，只有 server.py 送的頁面換成「server」', () => {
  const html = read('index.html');
  assert.equal(html.match(/<meta name="zhuyin-drop-state" content="([^"]*)">/g)?.length, 1);
  assert.match(html, /<meta name="zhuyin-drop-state" content="local">/);
  assert.match(read('server.py'), /SERVER_MARKER = b'<meta name="zhuyin-drop-state" content="server">'/);
  assert.equal(SERVER_MARKER, '<meta name="zhuyin-drop-state" content="server">');
  const main = read('src/main.js');
  assert.match(main, /const stateServer = document\.querySelector\('meta\[name="zhuyin-drop-state"\]'\)\?\.getAttribute\('content'\) === 'server';/);
  assert.match(main, /createSync\(\{\n  server: stateServer,/);
});

test('JS 沒有 eval、字串型計時器、innerHTML 或 inline style 屬性', () => {
  for (const p of jsFiles) {
    const text = read(p);
    assert.doesNotMatch(text, /\beval\s*\(|new\s+Function\b/, `${p} eval`);
    assert.doesNotMatch(text, /set(Timeout|Interval)\s*\(\s*['"`]/, `${p} 字串型計時器`);
    assert.doesNotMatch(text, /\.(innerHTML|outerHTML)\b|insertAdjacentHTML|document\.write/, `${p} HTML 字串`);
    assert.doesNotMatch(text, /setAttribute\(\s*['"]style['"]|\.cssText\b/, `${p} inline style 屬性`);
  }
});

test('相對 import 都存在；字型順序符合規格', () => {
  for (const p of jsFiles) {
    for (const [, spec] of read(p).matchAll(/from\s+'(\.[^']+)'/g)) {
      const target = resolve(ROOT, dirname(p), spec);
      assert.ok(existsSync(target), `${p} → ${relative(ROOT, target)}`);
    }
  }
  assert.match(read('styles.css'), /"PingFang TC", "Noto Sans TC", "Microsoft JhengHei", system-ui, sans-serif/);
});

test('零相依、零建置：沒有 package.json 或 node_modules', () => {
  assert.equal(existsSync(join(ROOT, 'package.json')), false);
  assert.equal(existsSync(join(ROOT, 'node_modules')), false);
});

test('資料來源：設定畫面有在同一頁打開的說明，網址只是文字（不是連結、不會載入），版本和注音表一致', () => {
  const html = read('index.html');
  const panel = html.match(SOURCES_PANEL_RE)?.[1];
  assert.ok(panel, '找不到 #sources-panel');
  assert.match(html, /<button type="button" id="sources-btn"[^>]*aria-controls="sources-panel"[^>]*>資料來源<\/button>/);
  assert.doesNotMatch(html, /\s(?:href|src|srcset|action|formaction|data|poster|content)\s*=\s*"[^"]*https?:/i);
  assert.doesNotMatch(panel, /<(?:a|link|img|iframe|script|object|embed|form|base)\b/i);
  const text = panel.replace(/<[^>]+>/g, '').replace(/\s+/g, '');
  for (const piece of [
    `注音資料：全字庫（數位發展部），依「政府資料開放授權條款－第1版」使用（https://data.gov.tw/license），版本${READINGS_META.cns}。`,
    // 全字庫授權聲明要求的來源出處
    '來源出處：數位發展部，CNS11643中文標準交換碼全字庫網站，https://www.cns11643.gov.tw。',
    '讀音篩選與排序參考：中華民國教育部（MinistryofEducation,R.O.C.）。',
    `《國語辭典簡編本》（版本編號：${READINGS_META.concised}）http://dict.concised.moe.edu.tw/；`,
    `《重編國語辭典修訂本》（版本編號：${READINGS_META.revised}）http://dict.revised.moe.edu.tw/；`,
    `《國語小字典》（版本編號：${READINGS_META.mini}）http://dict.mini.moe.edu.tw/；`,
    'CCBY-ND3.0TW',
  ]) {
    assert.ok(text.includes(piece), `資料來源少了：${piece}`);
  }
});

test('NOTICE.md 與 README 標示資料來源；公開前需要法務／開源審查', () => {
  const notice = read('NOTICE.md');
  const readme = read('README.md');
  for (const doc of [notice, readme]) {
    assert.match(doc, /全字庫/);
    assert.match(doc, /政府資料開放授權條款－第1版/);
    assert.match(doc, /CC BY-ND 3\.0 TW/);
    assert.match(doc, new RegExp(READINGS_META.cns));
    assert.match(doc, new RegExp(READINGS_META.concised));
    assert.match(doc, /來源出處：數位發展部，CNS11643中文標準交換碼全字庫網站，https:\/\/www\.cns11643\.gov\.tw/);
  }
  assert.match(readme, /## 資料來源/);
  assert.match(notice, /法務/);
});

test('src 沒有沒人用的 export（拿掉的功能不會留下死碼）', () => {
  const files = [...jsFiles, ...walk('tests').filter((p) => /\.m?js$/.test(p))].map((p) => [p, read(p)]);
  const unused = [];
  for (const [p, text] of files.filter(([q]) => q.startsWith('src'))) {
    for (const [, name] of text.matchAll(/export (?:async )?(?:function\*?|const|let|class) ([A-Za-z_]\w*)/g)) {
      const once = new RegExp(`\\b${name}\\b`);
      const inModule = text.match(new RegExp(`\\b${name}\\b`, 'g')).length > 1;
      if (!inModule && !files.some(([q, t]) => q !== p && once.test(t))) unused.push(`${p}: ${name}`);
    }
  }
  assert.deepEqual(unused, []);
});
