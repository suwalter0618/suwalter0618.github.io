/** 用 WebAudio 合成的簡單音效，不需要音效檔。瀏覽器不支援時安靜地什麼都不做。 */
const SOUNDS = {
  correct: [[660, 0, 0.09, 'sine', 0.18], [990, 0.08, 0.14, 'sine', 0.16]],
  wrong: [[180, 0, 0.18, 'square', 0.06], [140, 0.06, 0.16, 'square', 0.05]],
  land: [[120, 0, 0.12, 'triangle', 0.22]],
  win: [[523, 0, 0.14, 'sine', 0.16], [659, 0.12, 0.14, 'sine', 0.16], [784, 0.24, 0.14, 'sine', 0.16], [1047, 0.36, 0.3, 'sine', 0.16]],
  lose: [[392, 0, 0.2, 'triangle', 0.18], [330, 0.18, 0.2, 'triangle', 0.18], [262, 0.36, 0.35, 'triangle', 0.18]],
};

export function createSound() {
  let ctx = null;
  let enabled = true;

  function context() {
    if (!enabled) return null;
    if (!ctx) {
      const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AudioCtx) return null;
      try {
        ctx = new AudioCtx();
      } catch {
        return null;
      }
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }

  function note(c, [freq, at, dur, type, vol]) {
    const t0 = c.currentTime + at;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain).connect(c.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.03);
  }

  return {
    /** 在使用者點擊時呼叫，讓瀏覽器允許播放聲音。 */
    unlock() {
      context();
    },
    setEnabled(value) {
      enabled = Boolean(value);
    },
    play(name) {
      const c = context();
      if (!c || !SOUNDS[name]) return;
      try {
        for (const n of SOUNDS[name]) note(c, n);
      } catch {
        // 音效失敗不影響遊戲
      }
    },
  };
}
