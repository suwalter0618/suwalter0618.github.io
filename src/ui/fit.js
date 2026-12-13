/**
 * 把字級調到放得下的最大值：方塊上的注音、選擇區按鈕上的國字都用這個，字一定不會超出框框。
 */

/** text 的最後一個字自己在一行（中華民國萬 / 歲）：text 只有一個文字節點時才量。 */
function lastCharAlone(text) {
  const node = text.lastChild;
  if (!node || node !== text.firstChild || node.nodeType !== Node.TEXT_NODE) return false;
  const chars = Array.from(node.data);
  if (chars.length < 2) return false;
  const end = node.data.length;
  const last = chars[chars.length - 1].length;
  const top = (start, stop) => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, stop);
    return range.getBoundingClientRect().top;
  };
  return top(end - last, end) > top(end - last - chars[chars.length - 2].length, end - last) + 1;
}

/**
 * 在 box 裡調整字級（box.style.fontSize），讓 text（box 裡寬度 100% 的區塊）不超出 box 的內容區。
 * 二分搜尋 [floor, 上限] 之間放得下的最大字級；連 floor 都放不下時再用 hardFloor 試一次（寧可字更小，也不要被切掉）。
 * 上限是 ceiling 和內容區寬高 × fill 中最小的。
 * noOrphan：換行後最後一個字自己在一行時，改用不會這樣的最大字級（不小於 floor；找不到就照原本的）。
 * box 還沒有大小（例如畫面還沒顯示）時回傳 false，之後要再量一次。
 */
export function fitText(box, text, { floor = 8, hardFloor = 4, ceiling = Infinity, fill = 0.8, noOrphan = false } = {}) {
  const cs = getComputedStyle(box);
  const availW = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const availH = box.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  if (availW <= 0 || availH <= 0) return false;
  const fits = () => text.scrollWidth <= text.clientWidth + 0.5 && text.offsetHeight <= availH + 0.5;
  const search = (lo0) => {
    let lo = lo0;
    let hi = Math.max(lo0, Math.floor(Math.min(ceiling, availH * fill, availW * fill)));
    box.style.fontSize = `${hi}px`;
    if (fits()) return true;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      box.style.fontSize = `${mid}px`;
      if (fits()) lo = mid;
      else hi = mid;
    }
    box.style.fontSize = `${lo}px`;
    return fits();
  };
  if (!search(floor)) search(hardFloor);
  if (noOrphan && lastCharAlone(text)) {
    const best = parseFloat(box.style.fontSize);
    for (let size = best - 1; size >= floor; size -= 1) {
      box.style.fontSize = `${size}px`;
      if (fits() && !lastCharAlone(text)) return true;
    }
    box.style.fontSize = `${best}px`;
  }
  return true;
}
