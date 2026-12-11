#!/usr/bin/env python3
"""注音方塊雨 e2e 冒煙測試。

自己在隨機 port 開一個 http.server（加上嚴格的 Content-Security-Policy 標頭），
用無頭 Chromium 分別以桌機、手機直向、手機橫向、平板視窗測試，結束後關掉伺服器。

    /home/tester/.cache/zhuyin-tools/.venv/bin/python e2e/smoke.py

沙盒裡沒有中文字型，所以只檢查 DOM 和狀態，不比對畫面。

測試用瀏覽器的環境（只影響測試，不影響 app）：
- 系統缺少 Chromium 需要的函式庫時，用 ZHUYIN_E2E_LIBS 指定額外的 LD_LIBRARY_PATH
  （預設會用 ~/.cache/zhuyin-tools/chromium-libs，如果存在）。
- Linux 上會產生一份暫時的 fontconfig 設定：沿用 /etc/fonts/fonts.conf、排除 Chromium 讀不了的
  Type 1 字型（否則 sans-serif 會對到 .pfb，所有文字寬度變成 0，連 fill() 都會失效），
  並加入 ZHUYIN_E2E_FONTS（預設 ~/.cache/zhuyin-tools/fonts，如果存在）裡的字型。
"""
from __future__ import annotations

import contextlib
import functools
import http.server
import json
import os
import re
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path

from playwright.sync_api import Browser, Page, expect, sync_playwright

APP_DIR = Path(__file__).resolve().parent.parent
ARTIFACTS = APP_DIR / "e2e" / "artifacts"
DEFAULT_LIBS = Path.home() / ".cache/zhuyin-tools/chromium-libs/usr/lib/x86_64-linux-gnu"
DEFAULT_FONTS = Path.home() / ".cache/zhuyin-tools/fonts"
CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; "
    "font-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; "
    "frame-ancestors 'none'"
)

T2, T3, T4, T0, T1 = "\u02ca", "\u02c7", "\u02cb", "\u02d9", "\u02c9"  # ˊ ˇ ˋ ˙ ˉ
DEFAULT_WORDS = f"ㄋㄧ{T3} ㄏㄠ{T3}, ㄏㄨㄛ{T3} ㄔㄜ, 蘋果=ㄆㄧㄥ{T2} ㄍㄨㄛ{T3}, ㄒㄧㄠ{T3} ㄇㄠ"

# 依照規格獨立寫一份大千對照表（不從 app 匯入），用來打字，也順便驗證 app 的對照。
SPEC_ROWS = [
    f"ㄅ ㄉ {T3} {T4} ㄓ {T2} {T0} ㄚ ㄞ ㄢ ㄦ".split(),
    "ㄆ ㄊ ㄍ ㄐ ㄔ ㄗ ㄧ ㄛ ㄟ ㄣ".split(),
    "ㄇ ㄋ ㄎ ㄑ ㄕ ㄘ ㄨ ㄜ ㄠ ㄤ".split(),
    "ㄈ ㄌ ㄏ ㄒ ㄖ ㄙ ㄩ ㄝ ㄡ ㄥ".split(),
]
SPEC_KEYS = ["1234567890-", "qwertyuiop", "asdfghjkl;", "zxcvbnm,./"]
PUNCT = {"-": "Minus", ";": "Semicolon", ",": "Comma", ".": "Period", "/": "Slash"}


def code_for(key: str) -> str:
    if key.isalpha():
        return f"Key{key.upper()}"
    if key.isdigit():
        return f"Digit{key}"
    return PUNCT[key]


CODE = {sym: code_for(k) for row, keys in zip(SPEC_ROWS, SPEC_KEYS) for sym, k in zip(row, keys)}
CODE[T1] = "Space"


# ---------------------------------------------------------------------------- 伺服器


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript", ".mjs": "text/javascript", ".svg": "image/svg+xml"}

    def end_headers(self) -> None:
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *_args) -> None:  # 安靜
        pass


@contextlib.contextmanager
def serve():
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=str(APP_DIR)))
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}"
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


FONTCONFIG_TEMPLATE = """<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
  {extra_dir}
  <cachedir>{cache}</cachedir>
  <selectfont><rejectfont><pattern><patelt name="fontformat"><string>Type 1</string></patelt></pattern></rejectfont></selectfont>
</fontconfig>
"""


def browser_env(workdir: Path) -> dict[str, str]:
    env = dict(os.environ)
    libs = os.environ.get("ZHUYIN_E2E_LIBS") or (str(DEFAULT_LIBS) if DEFAULT_LIBS.is_dir() else "")
    if libs:
        env["LD_LIBRARY_PATH"] = ":".join(p for p in (libs, env.get("LD_LIBRARY_PATH", "")) if p)
    if Path("/etc/fonts/fonts.conf").is_file() and "FONTCONFIG_FILE" not in os.environ:
        fonts = os.environ.get("ZHUYIN_E2E_FONTS") or (str(DEFAULT_FONTS) if DEFAULT_FONTS.is_dir() else "")
        conf = workdir / "fonts.conf"
        conf.write_text(
            FONTCONFIG_TEMPLATE.format(extra_dir=f"<dir>{fonts}</dir>" if fonts else "", cache=workdir / "fc-cache"),
            encoding="utf-8",
        )
        env["FONTCONFIG_FILE"] = str(conf)
    return env


# ---------------------------------------------------------------------------- 工具


class Guard:
    """記錄 console error、未捕捉的例外、CSP 違規和任何對外請求。"""

    def __init__(self, page: Page, base: str):
        self.base = base
        self.problems: list[str] = []
        self.warnings: list[str] = []
        page.on("console", self._console)
        page.on("pageerror", lambda e: self.problems.append(f"pageerror: {e}"))
        page.on("request", self._request)
        page.add_init_script(
            "window.__csp = [];"
            "document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));"
        )

    def _console(self, msg) -> None:
        if msg.type == "error":
            self.problems.append(f"console.error: {msg.text}")
        elif msg.type == "warning":
            self.warnings.append(msg.text)

    def _request(self, req) -> None:
        if not req.url.startswith(self.base) and not req.url.startswith("data:"):
            self.problems.append(f"external request: {req.url}")

    def verify(self, page: Page) -> None:
        csp = page.evaluate("window.__csp")
        assert not csp, f"CSP violations: {csp}"
        assert not self.problems, "\n".join(self.problems)


def new_page(browser: Browser, base: str, **ctx_options) -> tuple[Page, Guard]:
    context = browser.new_context(locale="zh-TW", **ctx_options)
    context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(base) else route.abort())
    page = context.new_page()
    return page, Guard(page, base)


def st(page: Page) -> dict:
    return page.evaluate("window.__zhuyinDrop.getState()")


def wait_state(page: Page, predicate: str, timeout: float = 15000) -> dict:
    page.wait_for_function(f"() => {{ const s = window.__zhuyinDrop.getState(); const g = s.game; return Boolean({predicate}); }}", timeout=timeout)
    return st(page)


def falling(state: dict) -> list[dict]:
    return [b for b in state["game"]["blocks"] if b["state"] == "falling"]


def fresh_falling(page: Page) -> dict:
    """等一個剛出現不久（離落地還很遠）的方塊，打字時才不會剛好落地。"""
    s = wait_state(page, "g && g.blocks.some((b) => b.state === 'falling' && b.y < 2.5)")
    return min((b for b in falling(s) if b["y"] < 2.5), key=lambda b: b["y"])


def type_physical(page: Page, text: str) -> None:
    for ch in text:
        page.keyboard.press(CODE[ch])


def type_onscreen(page: Page, text: str, tap: bool = False) -> None:
    for ch in text:
        key = page.locator(f'#game-keyboard button[data-symbol="{ch}"]')
        key.tap() if tap else key.click()


def set_words(page: Page, words: str) -> None:
    page.fill("#words", words)


def start(page: Page, tap: bool = False) -> dict:
    page.tap("#start") if tap else page.click("#start")
    return wait_state(page, "s.screen === 'game' && g && g.blocks.length >= 1")


FIT_JS = """() => {
  const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
  const de = document.documentElement;
  window.scrollTo(0, 400);
  const scrolled = window.scrollY;
  window.scrollTo(0, 0);
  return {
    vw: innerWidth, vh: innerHeight, scrollW: de.scrollWidth, scrollH: de.scrollHeight, scrolled,
    hud: box(document.querySelector('.hud')),
    board: box(document.getElementById('board')),
    keyboard: box(document.getElementById('game-keyboard')),
    buffer: box(document.getElementById('buffer-box')),
    pause: box(document.getElementById('pause-btn')),
    keys: [...document.querySelectorAll('#game-keyboard .key')].map(box),
  };
}"""


def overlaps(a: dict, b: dict) -> bool:
    return a["left"] < b["right"] - 0.5 and b["left"] < a["right"] - 0.5 and a["top"] < b["bottom"] - 0.5 and b["top"] < a["bottom"] - 0.5


def assert_fits(page: Page, min_key_h: float = 40) -> dict:
    m = page.evaluate(FIT_JS)
    vw, vh = m["vw"], m["vh"]
    assert m["scrollH"] <= vh and m["scrollW"] <= vw, f"page scrolls: {m['scrollW']}x{m['scrollH']} in {vw}x{vh}"
    assert m["scrolled"] == 0, "window.scrollTo moved the page"
    for name in ("hud", "board", "keyboard", "buffer"):
        r = m[name]
        assert r["top"] >= -0.5 and r["left"] >= -0.5 and r["bottom"] <= vh + 0.5 and r["right"] <= vw + 0.5, f"{name} outside viewport: {r}"
    assert m["board"]["top"] >= m["hud"]["bottom"] - 0.5, "board overlaps HUD"
    assert not overlaps(m["board"], m["keyboard"]), "board overlaps keyboard"
    assert not overlaps(m["board"], m["buffer"]), "board overlaps buffer"
    assert m["board"]["width"] >= 150 and m["board"]["height"] >= 150, f"board too small: {m['board']}"
    assert len(m["keys"]) == 45, f"expected 41 + 4 keys, got {len(m['keys'])}"
    for k in m["keys"]:
        assert k["height"] >= min_key_h - 0.5, f"key too short: {k}"
        assert k["bottom"] <= vh + 0.5 and k["right"] <= vw + 0.5 and k["left"] >= -0.5, f"key outside viewport: {k}"
    assert m["pause"]["height"] >= 40 - 0.5, "pause button < 40px"
    return m


BLOCK_FIT_JS = """() => [...document.querySelectorAll('.block:not(.flying) .block-text')].map((t) => {
  const inner = t.parentElement;
  const cs = getComputedStyle(inner);
  const availH = inner.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  return { sw: t.scrollWidth, cw: t.clientWidth, h: t.offsetHeight, availH, font: parseFloat(inner.style.fontSize),
           ish: inner.scrollHeight, ich: inner.clientHeight, isw: inner.scrollWidth, icw: inner.clientWidth };
})"""


def assert_blocks_fit(page: Page, min_font: float = 8) -> None:
    items = page.evaluate(BLOCK_FIT_JS)
    assert items, "no blocks rendered"
    for it in items:
        assert it["sw"] <= it["cw"] + 1, f"block text overflows horizontally: {it}"
        assert it["h"] <= it["availH"] + 1, f"block text overflows vertically: {it}"
        assert it["ish"] <= it["ich"] + 1 and it["isw"] <= it["icw"] + 1, f"block content clipped: {it}"
        assert it["font"] >= min_font, f"font too small: {it}"


RAF_PROBE_JS = """() => new Promise((resolve) => {
  const before = window.__zhuyinDrop.getState();
  const t0 = performance.now();
  let ticks = 0;
  const tick = (now) => {
    ticks += 1;
    if (now - t0 < 1200) { requestAnimationFrame(tick); return; }
    const after = window.__zhuyinDrop.getState();
    resolve({ ticks, frames: after.frames - before.frames, gameMs: after.game.time - before.game.time, wallMs: now - t0 });
  };
  requestAnimationFrame(tick);
})"""


def rate_check(page: Page, timescale: float) -> dict:
    """遊戲只能有一個 rAF 迴圈：每個動畫幀只呼叫一次，而且遊戲時間 ≈ 真實時間 × timescale。"""
    r = page.evaluate(RAF_PROBE_JS)
    per_tick = r["frames"] / r["ticks"]
    rate = r["gameMs"] / (r["wallMs"] * timescale)
    assert 0.8 <= per_tick <= 1.2, f"{per_tick:.2f} game frames per animation frame (duplicate loops?) {r}"
    assert 0.55 <= rate <= 1.35, f"game time rate {rate:.2f} (expected ~1) {r}"
    return r


def text(page: Page, selector: str) -> str:
    return page.locator(selector).inner_text().strip()


def color(page: Page, selector: str) -> str:
    return page.eval_on_selector(selector, "(el) => getComputedStyle(el).color")


def shot(page: Page, name: str) -> None:
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(ARTIFACTS / f"{name}.png"))


# ---------------------------------------------------------------------------- 情境


def scenario_setup_screen(browser: Browser, base: str) -> None:
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=11")
    expect(page.locator("h1")).to_have_text("注音方塊雨")
    assert page.evaluate("document.documentElement.lang") == "zh-TW"
    assert page.input_value("#words") == DEFAULT_WORDS
    expect(page.locator("#chips .chip")).to_have_count(4)
    expect(page.locator("#chips .chip").nth(2).locator(".chip-label")).to_have_text("蘋果")
    expect(page.locator("#chips .chip").nth(2).locator(".chip-zhuyin")).to_have_text(f"ㄆㄧㄥ{T2} ㄍㄨㄛ{T3}")
    expect(page.locator("#start")).to_be_enabled()
    expect(page.locator("#word-errors")).to_be_hidden()
    # 預設設定
    assert page.is_checked('input[name="speed"][value="slow"]')
    assert page.input_value("#total") == "10"
    expect(page.locator("#total-note")).to_have_text("（自動）")
    assert page.is_checked("#require-tones") and page.is_checked("#sound") and not page.is_checked("#show-hint")
    assert st(page)["screen"] == "setup"

    # 不合法：紅色、說明原因、不能開始
    set_words(page, "abc，ㄇㄠ")
    expect(page.locator("#word-errors li")).to_have_count(1)
    expect(page.locator("#word-errors li")).to_contain_text("不是注音")
    assert color(page, "#word-errors") == "rgb(214, 40, 57)", color(page, "#word-errors")
    expect(page.locator("#start")).to_be_disabled()
    expect(page.locator("#start-note")).to_have_text("請先修正紅色的詞語")
    expect(page.locator("#chips .chip-error")).to_have_count(1)
    set_words(page, "蘋果")
    expect(page.locator("#word-errors li")).to_contain_text("國字=注音")

    # 怪怪的音節：黃色提醒、仍然可以開始
    set_words(page, "ㄅㄆ、ㄇㄠ")
    expect(page.locator("#word-errors")).to_be_hidden()
    expect(page.locator("#word-warnings li")).to_have_count(2)
    assert color(page, "#word-warnings") == "rgb(122, 82, 0)", color(page, "#word-warnings")
    expect(page.locator("#start")).to_be_enabled()
    # 寫反的音節（ㄍㄚㄨ）、˙ 夾在中間（ㄇㄚ˙ㄇㄚ）、字數和音節數不一樣：黃色提醒，預覽顯示怎麼切
    set_words(page, f"西瓜=ㄒㄧ ㄍㄚㄨ、媽媽=ㄇㄚ{T0}ㄇㄚ、雅=ㄧ{T3}ㄚ")
    expect(page.locator("#word-errors")).to_be_hidden()
    expect(page.locator("#word-warnings li")).to_have_count(3)
    expect(page.locator("#word-warnings li").nth(0)).to_contain_text("「ㄍㄚ ㄨ」")
    expect(page.locator("#word-warnings li").nth(1)).to_contain_text("可能屬於前面或後面的音節")
    expect(page.locator("#word-warnings li").nth(2)).to_contain_text("有 1 個字，注音卻是 2 個音節")
    expect(page.locator("#chips .chip .chip-zhuyin")).to_have_text(["ㄒㄧ ㄍㄚ ㄨ", f"ㄇㄚ ㄇㄚ{T0}", f"ㄧ{T3} ㄚ"])
    expect(page.locator("#chips .chip-warn")).to_have_count(3)
    expect(page.locator("#start")).to_be_enabled()

    # 正規化後的預覽：一→ㄧ、輕聲放後面、聲調替代符號、全形＝、空格可省略
    set_words(page, f"一ㄚ; {T0}ㄉㄜ\nㄏㄠ´、蘋果＝ㄆㄧㄥ{T2}ㄍㄨㄛ{T3}")
    zh = page.locator("#chips .chip .chip-zhuyin").all_inner_texts()
    assert zh == ["ㄧㄚ", f"ㄉㄜ{T0}", f"ㄏㄠ{T2}", f"ㄆㄧㄥ{T2} ㄍㄨㄛ{T3}"], zh
    # ˉ 後面緊接 ˙：˙ 屬於下一個音節，沒有提醒
    set_words(page, f"媽媽=ㄇㄚ{T1}{T0}ㄇㄚ")
    expect(page.locator("#chips .chip .chip-zhuyin")).to_have_text(f"ㄇㄚ ㄇㄚ{T0}")
    expect(page.locator("#word-warnings")).to_be_hidden()
    # 「=」前面沒有標籤：黃色提醒，仍然可以開始
    set_words(page, f"=ㄋㄧ{T3}")
    expect(page.locator("#word-errors")).to_be_hidden()
    expect(page.locator("#word-warnings li")).to_have_count(1)
    expect(page.locator("#word-warnings li")).to_contain_text("「=」前面沒有標籤")
    expect(page.locator("#start")).to_be_enabled()
    set_words(page, "")
    expect(page.locator("#start")).to_be_disabled()
    expect(page.locator("#start-note")).to_have_text("請輸入至少一個詞語")

    # 方塊總數：自動 = max(10, 詞語數×2)，可以改，也可以改回自動
    set_words(page, "ㄅㄚ,ㄆㄚ,ㄇㄚ,ㄈㄚ,ㄉㄚ,ㄊㄚ,ㄋㄚ")
    assert page.input_value("#total") == "14"
    page.fill("#total", "5")
    page.locator("#total").press("Tab")
    assert st(page)["setup"]["settings"]["totalBlocks"] == 5
    expect(page.locator("#total-note")).to_have_text("")
    page.fill("#total", "150")
    page.locator("#total").press("Tab")
    assert page.input_value("#total") == "99"
    page.click("#total-auto")
    assert page.input_value("#total") == "14" and st(page)["setup"]["settings"]["totalBlocks"] is None

    # 畫面鍵盤：插入在游標位置，，= 下一個詞語，⌫ 刪除
    expect(page.locator("#setup-keyboard")).to_be_hidden()
    page.check("#osk-toggle")
    expect(page.locator("#setup-keyboard")).to_be_visible()
    assert page.get_attribute("#words", "inputmode") == "none"
    set_words(page, "")
    osk = lambda sel: page.locator(f"#setup-keyboard {sel}").click()  # noqa: E731
    osk('button[data-symbol="ㄇ"]')
    osk('button[data-symbol="ㄠ"]')
    osk('button[aria-label="逗號（下一個詞語）"]')
    osk('button[data-symbol="ㄋ"]')
    osk('button[data-action="backspace"]')
    assert page.input_value("#words") == "ㄇㄠ，"
    page.evaluate("() => { const t = document.getElementById('words'); t.value = 'ㄇㄠ'; t.setSelectionRange(0, 0); }")
    osk('button[data-symbol="ㄒ"]')
    assert page.input_value("#words") == "ㄒㄇㄠ"
    osk(f'button[data-symbol="{T3}"]')
    assert page.input_value("#words") == f"ㄒ{T3}ㄇㄠ"
    expect(page.locator("#chips .chip")).to_have_count(1)
    page.uncheck("#osk-toggle")
    expect(page.locator("#setup-keyboard")).to_be_hidden()
    assert page.get_attribute("#words", "inputmode") is None

    # localStorage：重新整理後還在
    set_words(page, f"ㄇㄠ, 狗=ㄍㄡ{T3}")
    page.check('input[name="speed"][value="fast"]')
    page.uncheck("#sound")
    page.check("#show-hint")
    page.uncheck("#require-tones")
    page.fill("#total", "7")
    page.reload()
    page.wait_for_function("window.__zhuyinDrop")
    assert page.input_value("#words") == f"ㄇㄠ, 狗=ㄍㄡ{T3}"
    assert page.is_checked('input[name="speed"][value="fast"]')
    assert not page.is_checked("#sound") and page.is_checked("#show-hint") and not page.is_checked("#require-tones")
    assert page.input_value("#total") == "7"
    saved = json.loads(page.evaluate("localStorage.getItem('zhuyinDrop.v1')"))
    assert saved["settings"] == {"speed": "fast", "totalBlocks": 7, "requireTones": False, "showHint": True, "sound": False}, saved
    shot(page, "setup-desktop")
    guard.verify(page)
    page.context.close()


def scenario_gameplay_desktop(browser: Browser, base: str) -> None:
    timescale = 3
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=5&timescale={timescale}")
    set_words(page, f"ㄇㄠ, ㄋㄧ{T3} ㄏㄠ{T3}, 蘋果=ㄆㄧㄥ{T2} ㄍㄨㄛ{T3}")
    page.fill("#total", "4")
    s = start(page)
    g = s["game"]
    assert s["loops"] == 1 and g["phase"] == "playing"
    assert len(g["blocks"]) == 1 and g["stats"]["spawned"] == 1 and g["stats"]["remaining"] == 4, g["stats"]
    expect(page.locator("#hud-remaining")).to_have_text("4")
    expect(page.locator("#hud-correct")).to_have_text("0")
    expect(page.locator("#hud-missed")).to_have_text("0")
    expect(page.locator("#pause-btn")).to_have_text("暫停")

    # 鍵盤排列完全照大千；最下面一排是 一聲 / ⌫ / 清除 / 確定；聲調鍵另外上色
    rows = page.evaluate("() => [...document.querySelectorAll('#game-keyboard .key-row')].map((r) => [...r.querySelectorAll('.key')].map((k) => k.dataset.symbol || k.dataset.action))")
    assert rows[:4] == SPEC_ROWS, rows
    assert rows[4] == [T1, "backspace", "clear", "confirm"], rows[4]
    extra = page.locator("#game-keyboard .key-row-extra .key .key-main").all_inner_texts()
    assert extra == ["一聲", "⌫", "清除", "確定"], extra
    hints = page.locator("#game-keyboard .key-row-extra .key-hint").all_inner_texts()
    assert hints == ["空白鍵", "退格鍵", "刪除鍵", "輸入鍵"], hints
    for h in page.locator("#game-keyboard .key-hint").all_inner_texts():
        assert len(h) == 1 or not re.search(r"[A-Za-z]", h), f"hint should be zh-TW: {h!r}"
    tone_bg = page.eval_on_selector(f'#game-keyboard button[data-symbol="{T3}"]', "(el) => getComputedStyle(el).backgroundColor")
    letter_bg = page.eval_on_selector('#game-keyboard button[data-symbol="ㄅ"]', "(el) => getComputedStyle(el).backgroundColor")
    assert tone_bg != letter_bg, "tone keys should look different"
    assert_fits(page, 40)
    assert_blocks_fit(page)

    # 實體鍵盤打字：符合開頭的方塊標示出來，打完立刻飛走
    target = fresh_falling(page)
    answer = target["answer"]
    type_physical(page, answer[:-1])
    pressed = page.evaluate(f"() => document.querySelector('#game-keyboard button[data-symbol=\"{answer[-2]}\"]').classList.contains('pressed')")
    assert pressed, "on-screen key should flash when its physical key is used"
    s = st(page)
    assert s["game"]["buffer"] == answer[:-1] and s["game"]["bufferStatus"] == "partial", s["game"]["buffer"]
    expect(page.locator(f'.block[data-id="{target["id"]}"]')).to_have_class(re.compile(r"\bmatch\b"))
    expect(page.locator("#buffer")).to_have_text(answer[:-1])
    type_physical(page, answer[-1])
    s = st(page)
    assert s["game"]["stats"]["correct"] == 1 and s["game"]["buffer"] == ""
    assert all(b["id"] != target["id"] for b in s["game"]["blocks"]), "flown block must leave game logic at once"
    expect(page.locator(f'.block.flying[data-id="{target["id"]}"]')).to_have_count(1)
    expect(page.locator(f'.block[data-id="{target["id"]}"]')).to_have_count(0, timeout=2000)
    expect(page.locator("#hud-correct")).to_have_text("1")

    # 打錯：紅色 + 搖晃，不會自動清掉；⌫ 與 Delete（清除）
    page.keyboard.press(CODE["ㄈ"])
    s = st(page)
    assert s["game"]["bufferStatus"] == "wrong" and s["game"]["buffer"] == "ㄈ"
    assert s["game"]["stats"]["wrongPresses"] == 1
    expect(page.locator("#buffer-box")).to_have_attribute("data-status", "wrong")
    expect(page.locator("#buffer-box")).to_have_class(re.compile(r"\bshake\b"))
    assert color(page, "#buffer") == "rgb(214, 40, 57)"
    page.wait_for_timeout(300)
    assert st(page)["game"]["buffer"] == "ㄈ", "wrong input must not auto-clear"
    page.keyboard.press("Backspace")
    assert st(page)["game"]["buffer"] == ""
    page.keyboard.press(CODE["ㄈ"])
    page.keyboard.press(CODE["ㄈ"])
    page.keyboard.press("Delete")
    assert st(page)["game"]["buffer"] == ""
    # 一聲（空白鍵）：輸入是空的時候不收；打到一半時接受（顯示）但不影響比對
    page.keyboard.press("Space")
    s = st(page)
    assert s["game"]["buffer"] == "" and s["game"]["bufferStatus"] == "empty", s["game"]["buffer"]
    page.keyboard.press(CODE["ㄈ"])
    page.keyboard.press("Space")
    s = st(page)
    assert s["game"]["buffer"] == f"ㄈ{T1}" and s["game"]["bufferStatus"] == "wrong", (s["game"]["buffer"], s["game"]["bufferStatus"])
    expect(page.locator("#buffer")).to_have_text(f"ㄈ{T1}")
    page.locator('#game-keyboard button[data-action="clear"]').click()
    assert st(page)["game"]["buffer"] == ""

    # 畫面鍵盤打字 + 確定鍵在還沒打完時只搖一下
    target = fresh_falling(page)
    answer = target["answer"]
    type_onscreen(page, answer[:1])
    page.keyboard.press("Enter")
    s = st(page)
    assert s["game"]["buffer"] == answer[:1], "confirm with incomplete input keeps the buffer"
    type_onscreen(page, answer[1:])
    s = wait_state(page, "g.stats.correct === 2")
    assert s["game"]["buffer"] == ""

    # 暫停：Esc、P、Shift+P、按鈕；暫停時時間不走
    page.keyboard.press("Escape")
    s = st(page)
    assert s["overlay"] == "pause" and s["game"]["phase"] == "paused" and s["loops"] == 0
    expect(page.locator("#pause-overlay")).to_be_visible()
    expect(page.locator("#pause-btn")).to_have_text("繼續")
    t = s["game"]["time"]
    page.wait_for_timeout(400)
    assert st(page)["game"]["time"] == t, "time must not advance while paused"
    page.keyboard.press(CODE["ㄇ"])
    assert st(page)["game"]["buffer"] == ""
    page.keyboard.press("KeyP")
    s = st(page)
    assert s["game"]["phase"] == "playing" and s["overlay"] == "none"
    expect(page.locator("#pause-overlay")).to_be_hidden()
    page.keyboard.press("Shift+KeyP")
    assert st(page)["game"]["phase"] == "paused"
    page.click("#resume-btn")
    assert st(page)["game"]["phase"] == "playing"
    page.click("#pause-btn")
    assert st(page)["game"]["phase"] == "paused"
    page.keyboard.press("Escape")
    assert st(page)["game"]["phase"] == "playing"

    # 切到別的分頁（visibilitychange hidden）自動暫停
    page.evaluate("""() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    }""")
    assert st(page)["game"]["phase"] == "paused"
    page.evaluate("""() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    }""")
    assert st(page)["game"]["phase"] == "paused", "stays paused until the player resumes"
    page.click("#resume-btn")

    # 剩下的方塊落地鎖住（灰色）→ 你贏了！
    s = wait_state(page, "s.overlay === 'win' || s.overlay === 'lose'", timeout=30000)
    assert s["overlay"] == "win", s["game"]["stats"]
    assert s["loops"] == 0, "loop must stop after the game ends"
    expect(page.locator("#end-overlay")).to_be_visible()
    expect(page.locator("#end-title")).to_have_text("你贏了！")
    expect(page.locator("#end-correct")).to_have_text("2")
    expect(page.locator("#end-missed")).to_have_text("2")
    expect(page.locator("#end-accuracy")).to_have_text("50%")
    expect(page.locator("#pause-btn")).to_be_disabled()
    expect(page.locator(".block.locked")).to_have_count(2)
    grey = page.eval_on_selector(".block.locked .block-inner", "(el) => getComputedStyle(el).backgroundColor")
    assert grey == "rgb(142, 152, 164)", grey
    shot(page, "win-desktop")

    # 再玩一次：完全重來（同樣的詞語與設定），只有一個 rAF 迴圈
    page.click("#again-btn")
    s = wait_state(page, "s.overlay === 'none' && g.phase === 'playing'")
    g = s["game"]
    assert g["stats"]["correct"] == 0 and g["stats"]["missed"] == 0 and g["stats"]["spawned"] == 1 and g["stats"]["total"] == 4
    assert g["buffer"] == "" and s["loops"] == 1 and s["view"]["timers"] == 0 and s["uiTimers"] == 0, s
    expect(page.locator("#board .block")).to_have_count(1)
    expect(page.locator("#end-overlay")).to_be_hidden()
    expect(page.locator("#hud-correct")).to_have_text("0")
    rate_check(page, timescale)
    # 連續重來幾次（暫停 → 回到設定 → 開始）也不會留下重複的迴圈
    for _ in range(3):
        page.keyboard.press("Escape")
        page.click("#pause-setup-btn")
        s = st(page)
        assert s["screen"] == "setup" and s["game"] is None and s["loops"] == 0
        expect(page.locator("#setup-screen")).to_be_visible()
        assert page.input_value("#words") == f"ㄇㄠ, ㄋㄧ{T3} ㄏㄠ{T3}, 蘋果=ㄆㄧㄥ{T2} ㄍㄨㄛ{T3}"
        start(page)
        page.click("#pause-btn")
        page.click("#resume-btn")
    s = st(page)
    assert s["loops"] == 1, s["loops"]
    expect(page.locator("#board .block")).to_have_count(len(s["game"]["blocks"]))
    rate_check(page, timescale)
    guard.verify(page)
    page.context.close()


def scenario_pending_confirm(browser: Browser, base: str) -> None:
    page, guard = new_page(browser, base, viewport={"width": 1024, "height": 768})
    page.goto(f"{base}/?test=1&seed=3")
    set_words(page, f"ㄇㄚ, ㄇㄚ{T2}")
    page.check('input[name="speed"][value="fast"]')
    page.fill("#total", "2")
    start(page)
    s = wait_state(page, "g.blocks.filter((b) => b.state === 'falling').length === 2", timeout=6000)
    type_physical(page, "ㄇㄚ")
    s = st(page)
    assert s["game"]["bufferStatus"] == "pending", s["game"]["bufferStatus"]
    assert all(b["match"] for b in s["game"]["blocks"]), "both blocks start with ㄇㄚ"
    expect(page.locator("#buffer-hint")).to_have_text("按「確定」送出")
    expect(page.locator(".block.exact")).to_have_count(1)
    page.keyboard.press("Enter")
    s = st(page)
    assert s["game"]["stats"]["correct"] == 1
    assert [b["answer"] for b in falling(s)] == [f"ㄇㄚ{T2}"]
    type_physical(page, f"ㄇㄚ{T2}")
    s = wait_state(page, "s.overlay === 'win'")
    expect(page.locator("#end-accuracy")).to_have_text("100%")
    guard.verify(page)
    page.context.close()


SLIDING_JS = """() => {
  const g = window.__zhuyinDrop.getState().game;
  const b = g && g.blocks.find((x) => x.state === 'falling' && x.y < 0);
  const el = b && document.querySelector(`#board .block[data-id="${b.id}"]`);
  if (!el || el.classList.contains('locked')) return false;
  const r = el.getBoundingClientRect();
  return { y: b.y, top: r.top, bottom: r.bottom, boardTop: document.getElementById('board').getBoundingClientRect().top, heights: g.heights };
}"""


def scenario_lose(browser: Browser, base: str) -> None:
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=2&timescale=10")
    set_words(page, "ㄇㄠ")
    page.check('input[name="speed"][value="fast"]')
    page.fill("#total", "30")
    start(page)
    # 每一欄都疊到 5 個之後，新方塊從方塊區上面滑進來（畫面上看得到、還沒鎖住），不是一出現就鎖住
    sliding = page.wait_for_function(SLIDING_JS, polling="raf", timeout=30000).json_value()
    assert sliding["heights"] == [5, 5, 5, 5], sliding
    assert sliding["top"] < sliding["boardTop"] < sliding["bottom"], f"block should be partly above the board: {sliding}"
    s = wait_state(page, "s.overlay === 'win' || s.overlay === 'lose'", timeout=20000)
    assert s["overlay"] == "lose", s["overlay"]
    assert sorted(s["game"]["heights"]) == [5, 5, 5, 6], s["game"]["heights"]
    assert s["game"]["stats"]["spawned"] < 30
    expect(page.locator("#end-title")).to_have_text("方塊堆滿了，再試一次！")
    expect(page.locator("#end-correct")).to_have_text("0")
    expect(page.locator("#end-accuracy")).to_have_text("0%")
    shot(page, "lose-desktop")
    page.click("#end-setup-btn")
    s = st(page)
    assert s["screen"] == "setup" and s["game"] is None and s["loops"] == 0
    expect(page.locator("#board .block")).to_have_count(0)
    guard.verify(page)
    page.context.close()


def scenario_labels_and_tones(browser: Browser, base: str) -> None:
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=8")
    # 有標籤：顯示標籤；打開注音提示時下面多一行小注音
    set_words(page, f"蘋果=ㄆㄧㄥ{T2} ㄍㄨㄛ{T3}")
    page.check("#show-hint")
    start(page)
    expect(page.locator(".block .block-label")).to_have_text("蘋果")
    expect(page.locator(".block .block-hint .syl")).to_have_count(2)
    assert_blocks_fit(page)
    page.keyboard.press("Escape")
    page.click("#pause-setup-btn")
    page.uncheck("#show-hint")
    start(page)
    expect(page.locator(".block .block-hint")).to_have_count(0)
    page.keyboard.press("Escape")
    page.click("#pause-setup-btn")
    # 很長的標籤與很多音節的注音：自動縮小（必要時換行），不會超出方塊
    long_label = "我最喜歡吃巧克力冰淇淋和草莓蛋糕還有布丁"
    for words, hint in (
        (f"{long_label}=ㄅㄨ{T4} ㄉㄧㄥ", True),
        (f"ㄓㄨㄥ ㄏㄨㄚ{T2} ㄇㄧㄣ{T2} ㄍㄨㄛ{T2} ㄨㄢ{T4} ㄙㄨㄟ{T4}", False),
    ):
        set_words(page, words)
        page.set_checked("#show-hint", hint)
        start(page)
        assert_blocks_fit(page)
        page.keyboard.press("Escape")
        page.click("#pause-setup-btn")
    page.uncheck("#show-hint")
    # 只有注音：音節之間有空格；不需要聲調時不用打聲調
    set_words(page, f"ㄋㄧ{T3}ㄏㄠ{T3}")
    page.uncheck("#require-tones")
    start(page)
    expect(page.locator(".block .block-zhuyin .syl")).to_have_text([f"ㄋㄧ{T3}", f"ㄏㄠ{T3}"])
    type_physical(page, "ㄋㄧㄏㄠ")
    assert st(page)["game"]["stats"]["correct"] == 1
    # 飛走之後才補打的 ˇ 和一聲（空白鍵）不會留在目前輸入
    type_physical(page, f"{T3}{T1}")
    assert st(page)["game"]["buffer"] == "", st(page)["game"]["buffer"]
    expect(page.locator("#buffer")).to_have_text("")
    guard.verify(page)
    page.context.close()


def scenario_no_hooks(browser: Browser, base: str) -> None:
    """沒有測試參數時不提供 window.__zhuyinDrop，遊戲照常進行。"""
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/")
    expect(page.locator("#start")).to_be_enabled()
    assert page.evaluate("typeof window.__zhuyinDrop") == "undefined"
    page.click("#start")
    expect(page.locator("#board .block")).to_have_count(1)
    before = page.eval_on_selector("#board .block", "(el) => el.style.transform")
    page.wait_for_timeout(700)
    after = page.eval_on_selector("#board .block", "(el) => el.style.transform")
    assert before != after, "block should fall in real time"
    guard.verify(page)
    page.context.close()


def scenario_neutral_and_keys(browser: Browser, base: str) -> None:
    """嗎 ㄇㄚ˙ 和 媽媽 ㄇㄚˉ˙ㄇㄚ 一起落下：ㄇㄚ˙ 立刻飛走、ㄇㄚㄇㄚ˙ 打得出 媽媽；` 鍵不會打出 ˋ。"""
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=5&timescale=3")
    set_words(page, f"嗎=ㄇㄚ{T0}, 媽媽=ㄇㄚ{T1}{T0}ㄇㄚ")
    page.check('input[name="speed"][value="fast"]')
    page.fill("#total", "2")
    start(page)
    s = wait_state(page, "g.blocks.filter((b) => b.state === 'falling').length === 2", timeout=6000)
    assert sorted(b["answer"] for b in falling(s)) == sorted([f"ㄇㄚ{T0}", f"ㄇㄚㄇㄚ{T0}"]), falling(s)
    # ` 鍵（1 左邊，沒有大千對應）：不打字、也不閃 ˋ 鍵
    page.keyboard.press("Backquote")
    s = st(page)
    assert s["game"]["buffer"] == "" and s["game"]["stats"]["wrongPresses"] == 0, s["game"]["buffer"]
    assert not page.evaluate(f"() => document.querySelector('#game-keyboard button[data-symbol=\"{T4}\"]').classList.contains('pressed')")
    type_physical(page, f"ㄇㄚ{T0}")
    s = st(page)
    assert s["game"]["stats"]["correct"] == 1 and s["game"]["buffer"] == "", (s["game"]["bufferStatus"], s["game"]["buffer"])
    # 打完後習慣性按的空白鍵（一聲）不會留在下一個詞前面
    page.keyboard.press("Space")
    expect(page.locator("#buffer")).to_have_text("")
    assert [b["label"] for b in falling(s)] == ["媽媽"], falling(s)
    type_physical(page, f"ㄇㄚㄇㄚ{T0}")
    s = wait_state(page, "s.overlay === 'win'")
    assert s["game"]["stats"]["correct"] == 2 and s["game"]["stats"]["wrongPresses"] == 0, s["game"]["stats"]
    guard.verify(page)
    page.context.close()


def scenario_long_entry(browser: Browser, base: str) -> None:
    """25 個符號的詞語（超過以前的 24 個上限）用實體鍵盤打得完，中間按一聲鍵也可以。"""
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=3")
    zhuyin = f"ㄓㄨㄥ ㄏㄨㄚ{T2} ㄖㄣ{T2} ㄇㄧㄣ{T2} ㄍㄨㄥ{T4} ㄏㄜ{T2} ㄍㄨㄛ{T2}"
    set_words(page, f"中華人民共和國={zhuyin}")
    expect(page.locator("#word-errors")).to_be_hidden()
    page.fill("#total", "1")
    start(page)
    typed = f"ㄓㄨㄥ{T1}ㄏㄨㄚ{T2}ㄖㄣ{T2}ㄇㄧㄣ{T2}ㄍㄨㄥ{T4}ㄏㄜ{T2}ㄍㄨㄛ{T2}"
    type_physical(page, typed[:-1])
    s = st(page)
    assert s["game"]["bufferStatus"] == "partial" and s["game"]["stats"]["wrongPresses"] == 0, s["game"]["bufferStatus"]
    assert s["game"]["bufferLimit"] >= 25, s["game"]["bufferLimit"]
    type_physical(page, typed[-1])
    s = wait_state(page, "s.overlay === 'win'")
    assert s["game"]["stats"]["correct"] == 1, s["game"]["stats"]
    guard.verify(page)
    page.context.close()


BUFFER_JS = """() => {
  const el = document.getElementById('buffer');
  const hint = document.getElementById('buffer-hint');
  const r = el.getBoundingClientRect();
  const t = el.firstChild;
  let last = null;
  if (t && t.length) {
    const range = document.createRange();
    range.setStart(t, t.length - 1);
    range.setEnd(t, t.length);
    const c = range.getBoundingClientRect();
    last = { left: c.left, right: c.right };
  }
  return { status: document.getElementById('buffer-box').dataset.status, text: el.textContent,
           sw: el.scrollWidth, cw: el.clientWidth, left: r.left, right: r.right, last,
           clipped: el.classList.contains('clipped'), hintW: hint.clientWidth, hintText: hint.textContent };
}"""


def scenario_phone_buffer(browser: Browser, base: str) -> None:
    """直向手機：打錯時「目前輸入」完整顯示，不會被提示擠掉；太長時一定看得到最後打的符號。"""
    for vw, vh in ((390, 844), (360, 640)):
        page, guard = new_page(browser, base, **mobile_context(vw, vh))
        page.goto(f"{base}/?test=1&seed=1")
        set_words(page, f"ㄋㄧ{T3} ㄏㄠ{T3}")
        start(page, tap=True)
        type_onscreen(page, f"ㄋㄧ{T3}ㄏㄠ{T4}", tap=True)  # 第二個音節的聲調打錯
        b = page.evaluate(BUFFER_JS)
        try:
            assert b["status"] == "wrong" and b["text"] == f"ㄋㄧ{T3}ㄏㄠ{T4}", b
            assert b["sw"] <= b["cw"] + 1 and not b["clipped"], f"wrong buffer is truncated: {b}"
            assert b["hintW"] > 0, f"hint has no room: {b}"
            # 很長的錯誤輸入：捲到最後面，最後一個符號看得到
            type_onscreen(page, "ㄅ" * 14 + "ㄈ", tap=True)
            b = page.evaluate(BUFFER_JS)
            assert b["text"].endswith("ㄈ") and b["sw"] > b["cw"] and b["clipped"], b
            assert b["last"]["left"] >= b["left"] - 1 and b["last"]["right"] <= b["right"] + 1, f"last symbol hidden: {b}"
            page.locator('#game-keyboard button[data-action="clear"]').tap()
            b = page.evaluate(BUFFER_JS)
            assert b["text"] == "" and not b["clipped"], b
            assert_fits(page, 40)
        except AssertionError as exc:
            raise AssertionError(f"{vw}x{vh}: {exc}") from exc
        guard.verify(page)
        page.context.close()


def scenario_phone_long_content(browser: Browser, base: str) -> None:
    """很長的英文標籤不會把手機的設定畫面撐寬；橫向手機上十個音節的方塊不會被切掉。"""
    page, guard = new_page(browser, base, **mobile_context(390, 844))
    page.goto(f"{base}/?test=1&seed=2")
    for words in ("W" * 30 + "=ㄇㄠ", "A" * 45):
        set_words(page, words)
        m = page.evaluate("""() => ({ vw: innerWidth, sw: document.documentElement.scrollWidth,
          chips: [...document.querySelectorAll('#chips .chip, #word-warnings li, #word-errors li')].map((c) => c.getBoundingClientRect().right) })""")
        assert m["vw"] == 390 and m["sw"] <= 390, f"{words[:8]}…: page widened {m}"
        assert m["chips"] and max(m["chips"]) <= 390 + 0.5, f"{words[:8]}…: chip overflows {m}"
    set_words(page, "W" * 30 + "=ㄇㄠ")
    start(page, tap=True)
    assert_fits(page, 40)
    assert_blocks_fit(page)
    guard.verify(page)
    page.context.close()

    page, guard = new_page(browser, base, **mobile_context(844, 390))
    page.goto(f"{base}/?test=1&seed=2")
    set_words(page, " ".join([f"ㄓㄨㄤ{T4}"] * 10))
    expect(page.locator("#word-warnings li")).to_contain_text("注音比較長")
    start(page, tap=True)
    assert_fits(page, 40)
    assert_blocks_fit(page, min_font=4)
    guard.verify(page)
    page.context.close()


def mobile_context(width: int, height: int) -> dict:
    return {"viewport": {"width": width, "height": height}, "is_mobile": True, "has_touch": True, "device_scale_factor": 3}


def scenario_phone_portrait(browser: Browser, base: str) -> None:
    page, guard = new_page(browser, base, **mobile_context(390, 844))
    page.goto(f"{base}/?test=1&seed=4&timescale=2")
    # 設定畫面的畫面鍵盤用手指點
    page.tap("#osk-toggle")
    expect(page.locator("#setup-keyboard")).to_be_visible()
    set_words(page, "")
    for sel in ('button[data-symbol="ㄍ"]', 'button[data-symbol="ㄡ"]', f'button[data-symbol="{T3}"]'):
        page.locator(f"#setup-keyboard {sel}").tap()
    assert page.input_value("#words") == f"ㄍㄡ{T3}"
    set_words(page, f"ㄇㄠ, ㄍㄡ{T3}")
    start(page, tap=True)
    m = assert_fits(page, 40)
    assert m["board"]["bottom"] <= m["buffer"]["top"] + 0.5 <= m["keyboard"]["top"] + 0.5, "portrait: board, then buffer, then keyboard"
    assert page.eval_on_selector("#game-keyboard .key-hint", "(el) => getComputedStyle(el).display") == "none"
    assert_blocks_fit(page)
    target = fresh_falling(page)
    type_onscreen(page, target["answer"], tap=True)
    assert st(page)["game"]["stats"]["correct"] == 1
    page.tap("#pause-btn")
    expect(page.locator("#pause-overlay")).to_be_visible()
    page.tap("#resume-btn")
    assert st(page)["game"]["phase"] == "playing"
    shot(page, "game-phone-portrait")
    guard.verify(page)
    page.context.close()


def scenario_phone_landscape(browser: Browser, base: str) -> None:
    page, guard = new_page(browser, base, **mobile_context(844, 390))
    page.goto(f"{base}/?test=1&seed=6&timescale=2")
    start(page, tap=True)
    m = assert_fits(page, 40)
    assert m["board"]["right"] <= m["keyboard"]["left"] + 0.5, "landscape: board beside the keyboard"
    assert_blocks_fit(page)
    target = fresh_falling(page)
    type_onscreen(page, target["answer"], tap=True)
    assert st(page)["game"]["stats"]["correct"] == 1
    shot(page, "game-phone-landscape")
    guard.verify(page)
    page.context.close()


def scenario_other_sizes(browser: Browser, base: str) -> None:
    for name, ctx in (
        ("tablet-portrait", mobile_context(768, 1024)),
        ("tablet-landscape", mobile_context(1024, 768)),
        ("phone-small", mobile_context(360, 640)),
        ("phone-small-landscape", mobile_context(640, 360)),
        ("desktop-small", {"viewport": {"width": 1024, "height": 600}}),
    ):
        page, guard = new_page(browser, base, **ctx)
        page.goto(f"{base}/?test=1&seed=9")
        start(page, tap=ctx.get("has_touch", False))
        try:
            assert_fits(page, 40)
            assert_blocks_fit(page)
        except AssertionError as exc:
            raise AssertionError(f"{name}: {exc}") from exc
        shot(page, f"game-{name}")
        guard.verify(page)
        page.context.close()


OVERLAP_JS = """(btnSel) => {
  const b = document.querySelector(btnSel).getBoundingClientRect();
  let best = null;
  for (const k of document.querySelectorAll('#game-keyboard button.key-letter')) {
    const r = k.getBoundingClientRect();
    const w = Math.min(r.right, b.right) - Math.max(r.left, b.left);
    const h = Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top);
    if (w > 6 && h > 6 && (!best || w * h > best.area)) {
      best = { symbol: k.dataset.symbol, area: w * h, x: Math.max(r.left, b.left) + w / 2, y: Math.max(r.top, b.top) + h / 2 };
    }
  }
  return best;
}"""


def touch(cdp, kind: str, x: float = 0, y: float = 0) -> None:
    """用 CDP 送真的觸控事件，讓 Chromium 自己在放開時補送 click（和真的手指一樣）。"""
    points = [] if kind == "touchEnd" else [{"x": x, "y": y, "radiusX": 4, "radiusY": 4, "force": 1, "id": 1}]
    cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": points})


def setup_single(page: Page, base: str, words: str, query: str = "") -> None:
    page.goto(f"{base}/?test=1&seed=3{query}")
    set_words(page, words)
    page.check('input[name="speed"][value="fast"]')
    page.fill("#total", "1")
    page.locator("#total").press("Tab")
    start(page, tap=True)


def scenario_touch_end_overlay(browser: Browser, base: str) -> None:
    """橫向觸控：結束畫面的按鈕蓋在鍵盤上。結束那一下的觸控在放開時補送的 click 不能按到「回到設定」或「再玩一次」。"""
    for width, height in ((1024, 768), (844, 390)):
        page, guard = new_page(browser, base, **mobile_context(width, height))
        cdp = page.context.new_cdp_session(page)
        # 先玩一局拿到結束畫面，量出哪個鍵在按鈕下面
        setup_single(page, base, "ㄇㄠ")
        type_physical(page, "ㄇㄠ")
        wait_state(page, "s.overlay === 'win'")
        under = {sel: page.evaluate(OVERLAP_JS, sel) for sel in ("#end-setup-btn", "#again-btn")}
        assert under["#end-setup-btn"], f"{width}x{height}: no key under 回到設定"
        name = f"{width}x{height}"

        # A：最後一個鍵（剛好在按鈕下面）一按就贏
        for sel, k in under.items():
            if not k:
                continue
            setup_single(page, base, k["symbol"])
            touch(cdp, "touchStart", k["x"], k["y"])
            page.wait_for_timeout(60)
            touch(cdp, "touchEnd")
            page.wait_for_timeout(400)
            s = st(page)
            assert s["screen"] == "game" and s["overlay"] == "win", f"{name} A {sel} {k['symbol']}: {s['screen']} {s['overlay']}"
            assert s["game"]["stats"]["correct"] == 1, f"{name} A {sel}: restarted {s['game']['stats']}"
            expect(page.locator("#end-overlay")).to_be_visible()

        # B：手指按在鍵上的時候，最後一個方塊落地（贏）
        k = under["#end-setup-btn"]
        setup_single(page, base, "ㄓㄨ", "&timescale=10")
        page.wait_for_function("() => { const g = window.__zhuyinDrop.getState().game; return g.time >= g.timing.fallMs - 1200; }", polling=5)
        touch(cdp, "touchStart", k["x"], k["y"])
        s = wait_state(page, "s.overlay === 'win'", timeout=3000)
        touch(cdp, "touchEnd")
        # 手指是在遊戲還在進行時按到鍵上的（不是結束後才點按鈕）
        assert s["game"]["buffer"] == k["symbol"], f"{name} B: touch did not start on the key: {s['game']['buffer']!r}"
        page.wait_for_timeout(400)
        s = st(page)
        assert s["screen"] == "game" and s["overlay"] == "win", f"{name} B: {s['screen']} {s['overlay']}"
        assert s["game"]["stats"]["missed"] == 1, s["game"]["stats"]

        # 之後真的點按鈕還是有用
        wait_state(page, "s.endGuard && !s.endGuard.clicks", timeout=5000)
        page.tap("#end-setup-btn")
        assert st(page)["screen"] == "setup"
        guard.verify(page)
        page.context.close()


def scenario_end_keys(browser: Browser, base: str) -> None:
    """結束畫面剛出現時，還在打字的空白鍵（一聲）和 Enter（確定）不會按到「再玩一次」；過一下子 Enter 才有用。"""
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=1")
    set_words(page, "ㄇㄠ")
    page.fill("#total", "1")
    start(page)
    type_physical(page, "ㄇㄠ")
    wait_state(page, "s.overlay === 'win'")
    page.wait_for_function("() => document.activeElement && document.activeElement.id === 'again-btn'")
    s = st(page)
    assert s["endGuard"]["keys"], s["endGuard"]
    for key in ("Space", "Enter", "NumpadEnter"):
        page.keyboard.press(key)
        s = st(page)
        assert s["overlay"] == "win" and s["game"]["stats"]["correct"] == 1, f"{key}: {s['overlay']} {s['game']['stats']}"
    # 在擋下來的時間內按下、過了才放開：也不算
    for key in ("Enter", "Space"):
        page.keyboard.down(key)
    s = wait_state(page, "s.endGuard && !s.endGuard.keys", timeout=5000)
    for key in ("Enter", "Space"):
        page.keyboard.up(key)
    page.wait_for_timeout(50)
    assert st(page)["overlay"] == "win", "Enter/Space held from before the guard ended must not restart"
    page.keyboard.press("Enter")
    s = wait_state(page, "s.overlay === 'none' && g.phase === 'playing'")
    assert s["game"]["stats"]["correct"] == 0 and s["game"]["stats"]["spawned"] == 1, s["game"]["stats"]
    guard.verify(page)
    page.context.close()


SCENARIOS = [
    scenario_setup_screen,
    scenario_gameplay_desktop,
    scenario_pending_confirm,
    scenario_lose,
    scenario_labels_and_tones,
    scenario_no_hooks,
    scenario_phone_portrait,
    scenario_phone_landscape,
    scenario_other_sizes,
    scenario_neutral_and_keys,
    scenario_long_entry,
    scenario_phone_buffer,
    scenario_phone_long_content,
    scenario_touch_end_overlay,
    scenario_end_keys,
]


def main() -> int:
    failures = 0
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-") as tmp, serve() as base, sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, env=browser_env(Path(tmp)))
        try:
            check = browser.new_page()
            check.set_content('<textarea id="t"></textarea><p id="p">Abc 注音 ㄅ</p>')
            check.fill("#t", "ok")
            assert check.input_value("#t") == "ok" and check.inner_text("#p"), (
                "這個 Chromium 沒有可用的字型（文字寬度是 0），無法測試；請安裝字型或設定 ZHUYIN_E2E_FONTS"
            )
            check.close()
            wanted = set(sys.argv[1:])
            for scenario in SCENARIOS:
                name = scenario.__name__.removeprefix("scenario_")
                if wanted and name not in wanted:
                    continue
                t0 = time.monotonic()
                try:
                    scenario(browser, base)
                    print(f"PASS {name} ({time.monotonic() - t0:.1f}s)", flush=True)
                except Exception:  # noqa: BLE001 - 每個情境都要跑完並回報
                    failures += 1
                    print(f"FAIL {name} ({time.monotonic() - t0:.1f}s)", flush=True)
                    traceback.print_exc()
        finally:
            browser.close()
    total = len([sc for sc in SCENARIOS if not sys.argv[1:] or sc.__name__.removeprefix("scenario_") in sys.argv[1:]])
    print(f"\n{total - failures}/{total} scenarios passed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
