// 靜態檢查：確保之後可以放到嚴格 CSP（不允許 inline script / inline 事件 / eval）的靜態主機上，
// 而且沒有任何對外的網路請求、沒有相依套件、不需要建置。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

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

test('沒有對外網路請求、外部字型或 CDN', () => {
  for (const p of shipped) {
    const text = read(p);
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
