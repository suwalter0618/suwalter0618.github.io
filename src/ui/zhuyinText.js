/**
 * 一組注音的顯示（方塊上、設定畫面的預覽）：每個音節一個不拆開的 span（.syl），只在音節之間換行，
 * 聲調符號或韻母不會被擠到下一行。
 */

/** 把 zhuyin（音節之間一個空格，例如 'ㄏㄨㄛˇ ㄔㄜ'）一個音節一個 span 放進 el。 */
export function appendSyllables(el, zhuyin) {
  String(zhuyin ?? '').split(' ').forEach((syllable, i) => {
    if (i > 0) el.append(' ');
    const s = document.createElement('span');
    s.className = 'syl';
    s.textContent = syllable;
    el.append(s);
  });
  return el;
}
