// `node --test tests/` 在 Node 24 會把 tests/ 當成模組路徑（解析成 tests/index.js），
// 所以這裡把同一個資料夾裡所有的 *.test.mjs 載入。
import { readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
for (const name of readdirSync(here).filter((f) => f.endsWith('.test.mjs')).sort()) {
  await import(pathToFileURL(`${here}/${name}`).href);
}
