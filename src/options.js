/**
 * 測試用網址參數：?seed=<整數>、?timescale=<倍數>、?test=1。
 * 沒有這些參數時一律回傳正常值（真的亂數、1 倍速、不開放測試介面）。
 */
export const MAX_TIMESCALE = 1000;

export function parseUrlOptions(search) {
  const params = new URLSearchParams(search ?? '');
  const seedText = params.get('seed');
  const seed = seedText !== null && /^-?\d{1,15}$/.test(seedText.trim()) ? Number(seedText.trim()) : null;
  const tsText = params.get('timescale');
  const ts = tsText === null ? NaN : Number(tsText);
  const timescale = Number.isFinite(ts) && ts > 0 ? Math.min(ts, MAX_TIMESCALE) : 1;
  const test = params.get('test') === '1';
  return { seed, timescale, test };
}
