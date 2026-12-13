/** 可重現的亂數（mulberry32）。同一個 seed 一定產生同一串數字，回傳值在 [0, 1)。 */
export function mulberry32(seed) {
  let a = Number(seed) >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
