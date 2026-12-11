// 靜態檢查：確保之後可以放到嚴格 CSP（不允許 inline script / inline 事件 / eval）的靜態主機上，
// 而且沒有任何對外的網路請求、沒有相依套件、不需要建置。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { READINGS_META } from '../src/data/readings.js';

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

test('沒有對外網路請求、外部字型或 CDN', () => {
  for (const p of shipped) {
    const text = p === 'index.html' ? read(p).replace(SOURCES_PANEL_RE, '') : read(p);
    assert.doesNotMatch(text, /https?:\/\//i, `${p} 有外部網址`);
    assert.doesNotMatch(text, /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b\s*\(/, `${p} 有網路請求`);
    assert.doesNotMatch(text, /@import|@font-face/, `${p} 有外部 CSS`);
  }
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
