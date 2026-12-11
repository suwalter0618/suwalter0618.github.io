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
DEFAULT_CHARS = "你我他大小山水火人口日月"
#: 舊版（v1，詞語版）的預設詞語，測試搬資料用。
DEFAULT_V1_WORDS = f"ㄋㄧ{T3} ㄏㄠ{T3}, ㄏㄨㄛ{T3} ㄔㄜ, 蘋果=ㄆㄧㄥ{T2} ㄍㄨㄛ{T3}, ㄒㄧㄠ{T3} ㄇㄠ"
#: 不在注音表裡的字（U+2A6A5）。
RARE = "\U0002A6A5"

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


def set_chars(page: Page, chars: str) -> None:
    page.fill("#chars", chars)


def chip(page: Page, ch: str):
    return page.locator(f'#chips .chip[data-char="{ch}"]')


def reading_btn(page: Page, ch: str, reading: str):
    return page.locator(f'#chips button.reading[data-char="{ch}"][data-reading="{reading}"]')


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
    assert page.input_value("#chars") == DEFAULT_CHARS
    chips = page.locator("#chips .chip")
    expect(chips).to_have_count(12)
    expect(chips.locator(".chip-char")).to_have_text(list(DEFAULT_CHARS))
    # 只有一個讀音：純文字；多音字（大）：每個讀音一個開關，預設讀音是粗體
    ni = chip(page, "你")
    expect(ni.locator(".reading")).to_have_text([f"ㄋㄧ{T3}"])
    expect(ni.locator("button")).to_have_count(0)
    da = chip(page, "大")
    expect(da.locator("button.reading")).to_have_text([f"ㄉㄚ{T4}", f"ㄉㄞ{T4}"])
    expect(da.locator(".reading.reading-default")).to_have_text(f"ㄉㄚ{T4}")
    assert page.eval_on_selector('#chips .chip[data-char="大"] .reading.reading-default', "(el) => getComputedStyle(el).fontWeight") == "700"
    expect(page.locator("#start")).to_be_enabled()
    expect(page.locator("#start-note")).to_have_text("共 12 個字")
    expect(page.locator("#char-errors")).to_be_hidden()
    # 預設設定
    assert page.is_checked('input[name="speed"][value="slow"]')
    assert page.input_value("#total") == "24"
    expect(page.locator("#total-note")).to_have_text("（自動）")
    assert page.is_checked("#require-tones") and page.is_checked("#sound") and not page.is_checked("#show-hint")
    expect(page.locator('label:has(#show-hint) span')).to_have_text("顯示注音提示")
    assert st(page)["screen"] == "setup"

    # 讀音開關：關掉 ㄉㄞˋ；最後一個讀音關不掉；關掉預設讀音時，下一個讀音變成粗體
    reading_btn(page, "大", f"ㄉㄞ{T4}").click()
    expect(reading_btn(page, "大", f"ㄉㄞ{T4}")).to_have_attribute("aria-pressed", "false")
    assert st(page)["setup"]["readings"]["大"] == [f"ㄉㄚ{T4}"]
    expect(reading_btn(page, "大", f"ㄉㄚ{T4}")).to_have_attribute("aria-disabled", "true")
    reading_btn(page, "大", f"ㄉㄚ{T4}").click(force=True)  # aria-disabled：Playwright 預設不點
    assert st(page)["setup"]["readings"]["大"] == [f"ㄉㄚ{T4}"], "the last reading must stay on"
    expect(reading_btn(page, "大", f"ㄉㄚ{T4}")).to_have_attribute("aria-pressed", "true")
    reading_btn(page, "大", f"ㄉㄞ{T4}").click()
    reading_btn(page, "大", f"ㄉㄚ{T4}").click()
    assert st(page)["setup"]["readings"]["大"] == [f"ㄉㄞ{T4}"]
    expect(chip(page, "大").locator(".reading.reading-default")).to_have_text(f"ㄉㄞ{T4}")
    assert page.evaluate("document.activeElement.dataset.reading") == f"ㄉㄚ{T4}", "focus stays on the toggled reading"

    # 查不到注音的字：紅字、不能開始；用 X=注音 指定之後就可以
    set_chars(page, f"山{RARE}")
    expect(page.locator("#char-errors li")).to_have_text([f"查不到「{RARE}」的注音，請用 {RARE}=注音 指定"])
    assert color(page, "#char-errors") == "rgb(214, 40, 57)", color(page, "#char-errors")
    expect(page.locator("#start")).to_be_disabled()
    expect(page.locator("#start-note")).to_have_text("請先修正紅色的地方")
    expect(page.locator("#chips .chip-missing")).to_have_count(1)
    set_chars(page, f"山，{RARE}=ㄓㄜ{T2}")
    expect(page.locator("#char-errors")).to_be_hidden()
    expect(page.locator("#start")).to_be_enabled()
    expect(chip(page, RARE).locator(".reading")).to_have_text([f"ㄓㄜ{T2}"])
    expect(chip(page, RARE).locator(".chip-note")).to_have_text("指定")

    # 指定讀音：字=注音（/ 分開好幾個）、詞=注音 注音；正規化（一→ㄧ、˙ 放前面）
    set_chars(page, f"行=ㄒㄧㄥ{T2}/ㄏㄤ{T2}，銀行=ㄧㄣ{T2} ㄏㄤ{T2}，小=ㄒ一ㄠ{T3}，的=ㄉㄜ{T0}")
    expect(page.locator("#char-errors")).to_be_hidden()
    expect(page.locator("#chips .chip-char")).to_have_text(["行", "銀", "小", "的"])
    expect(chip(page, "行").locator(".reading")).to_have_text([f"ㄒㄧㄥ{T2}", f"ㄏㄤ{T2}"])
    expect(chip(page, "行").locator("button")).to_have_count(0)
    expect(chip(page, "銀").locator(".reading")).to_have_text([f"ㄧㄣ{T2}"])
    expect(chip(page, "小").locator(".reading")).to_have_text([f"ㄒㄧㄠ{T3}"])
    expect(chip(page, "的").locator(".reading")).to_have_text([f"{T0}ㄉㄜ"])
    set_chars(page, f"銀行=ㄏㄤ{T2}")
    expect(page.locator("#char-errors li")).to_contain_text(["有 2 個字"])
    expect(page.locator("#start")).to_be_disabled()
    set_chars(page, f"狗=ㄍㄡ{T3}x")
    expect(page.locator("#char-errors li")).to_contain_text(["不是注音的字元"])
    # 一個音節兩個聲調：紅字（照正確讀音打永遠打不掉）
    set_chars(page, f"行=ㄏㄤ{T2}{T4}，的={T0}ㄉㄜ{T2}")
    expect(page.locator("#char-errors li")).to_have_text([
        f"「行=ㄏㄤ{T2}{T4}」：「ㄏㄤ{T2}{T4}」有兩個聲調，一個音節只能有一個聲調",
        f"「的={T0}ㄉㄜ{T2}」：「{T0}ㄉㄜ{T2}」有兩個聲調，一個音節只能有一個聲調",
    ])
    expect(page.locator("#start")).to_be_disabled()
    # 黃字提醒：怪怪的音節、注音表沒有的讀音、沒有寫成「字=注音」的注音；仍然可以開始
    set_chars(page, f"家=ㄐㄚ，ㄋㄧ{T3}")
    expect(page.locator("#char-errors")).to_be_hidden()
    expect(page.locator("#char-warnings li")).to_have_count(3)
    assert color(page, "#char-warnings") == "rgb(122, 82, 0)", color(page, "#char-warnings")
    expect(page.locator("#char-warnings")).to_contain_text("前面沒有「字=」")
    expect(page.locator("#start")).to_be_enabled()
    set_chars(page, "abc，。")
    expect(page.locator("#start")).to_be_disabled()
    expect(page.locator("#start-note")).to_have_text("請輸入至少一個國字")
    # 從 PDF 複製的康熙部首字換成一般的國字；沒有對應國字的部首用黃字提醒
    set_chars(page, "你我\u2F08\u2F1D\u2F8F")
    expect(page.locator("#chips .chip-char")).to_have_text(["你", "我", "人", "口", "行"])
    expect(page.locator("#char-warnings")).to_be_hidden()
    expect(page.locator("#start-note")).to_have_text("共 5 個字")
    set_chars(page, "\u2EA0我")
    expect(page.locator("#chips .chip-char")).to_have_text(["我"])
    expect(page.locator("#char-warnings li")).to_have_text(["「\u2EA0」是部首符號，不是一般的國字，會略過；請改打一般的國字"])

    # 方塊總數：自動 = max(10, 字數×2)，可以改，也可以改回自動
    set_chars(page, "一二三四五六七")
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

    # 畫面鍵盤（打指定讀音用）：插入在游標位置，= / ， ⌫
    expect(page.locator("#setup-keyboard")).to_be_hidden()
    page.check("#osk-toggle")
    expect(page.locator("#setup-keyboard")).to_be_visible()
    assert page.get_attribute("#chars", "inputmode") == "none"
    set_chars(page, "貓")
    page.evaluate("() => { const t = document.getElementById('chars'); t.setSelectionRange(1, 1); }")
    osk = lambda sel: page.locator(f"#setup-keyboard {sel}").click()  # noqa: E731
    osk('button[aria-label="等號（指定讀音）"]')
    osk('button[data-symbol="ㄇ"]')
    osk('button[data-symbol="ㄠ"]')
    osk('button[aria-label="斜線（另一個讀音）"]')
    osk('button[data-symbol="ㄇ"]')
    osk('button[data-symbol="ㄠ"]')
    osk(f'button[data-symbol="{T2}"]')
    osk('button[aria-label="逗號（分開）"]')
    osk('button[data-symbol="ㄋ"]')
    osk('button[data-action="backspace"]')
    assert page.input_value("#chars") == f"貓=ㄇㄠ/ㄇㄠ{T2}，", page.input_value("#chars")
    expect(chip(page, "貓").locator(".reading")).to_have_text(["ㄇㄠ", f"ㄇㄠ{T2}"])
    page.uncheck("#osk-toggle")
    expect(page.locator("#setup-keyboard")).to_be_hidden()
    assert page.get_attribute("#chars", "inputmode") is None

    # 資料來源：在同一頁打開，不會連到外面
    url = page.url
    expect(page.locator("#sources-panel")).to_be_hidden()
    page.click("#sources-btn")
    panel = page.locator("#sources-panel")
    expect(panel).to_be_visible()
    expect(page.locator("#sources-btn")).to_have_attribute("aria-expanded", "true")
    expect(panel).to_contain_text("注音資料：全字庫（數位發展部），依「政府資料開放授權條款－第1版」使用")
    expect(panel).to_contain_text("版本 20260805")
    expect(panel).to_contain_text("來源出處：數位發展部，CNS11643中文標準交換碼全字庫網站，https://www.cns11643.gov.tw")
    expect(panel).to_contain_text("《國語辭典簡編本》（版本編號：2014_20260929）")
    expect(panel).to_contain_text("CC BY-ND 3.0 TW")
    expect(panel.locator("a")).to_have_count(0)
    assert page.evaluate("document.activeElement.id") == "sources-title"
    page.click("#sources-close")
    expect(panel).to_be_hidden()
    assert page.evaluate("document.activeElement.id") == "sources-btn"
    assert page.url == url

    # localStorage：重新整理後還在（讀音開關也是）
    set_chars(page, "大山")
    page.check('input[name="speed"][value="fast"]')
    page.uncheck("#sound")
    page.check("#show-hint")
    page.uncheck("#require-tones")
    page.fill("#total", "7")
    page.reload()
    page.wait_for_function("window.__zhuyinDrop")
    assert page.input_value("#chars") == "大山"
    assert page.is_checked('input[name="speed"][value="fast"]')
    assert not page.is_checked("#sound") and page.is_checked("#show-hint") and not page.is_checked("#require-tones")
    assert page.input_value("#total") == "7"
    assert st(page)["setup"]["readings"]["大"] == [f"ㄉㄞ{T4}"]
    expect(reading_btn(page, "大", f"ㄉㄚ{T4}")).to_have_attribute("aria-pressed", "false")
    saved = json.loads(page.evaluate("localStorage.getItem('zhuyinDrop.v2')"))
    assert saved == {
        "chars": "大山",
        "disabled": {"大": [f"ㄉㄚ{T4}"]},
        "settings": {"speed": "fast", "totalBlocks": 7, "requireTones": False, "showHint": True, "sound": False},
    }, saved
    shot(page, "setup-desktop")
    guard.verify(page)
    page.context.close()


def scenario_storage_migration(browser: Browser, base: str) -> None:
    """舊版（v1，詞語版）的資料：設定和有國字的項目搬過來；壞掉的資料不會讓畫面壞掉。"""
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1")
    v1 = {"words": DEFAULT_V1_WORDS, "settings": {"speed": "medium", "totalBlocks": 9, "requireTones": False, "showHint": True, "sound": False}}
    page.evaluate("(v1) => { localStorage.clear(); localStorage.setItem('zhuyinDrop.v1', JSON.stringify(v1)); }", v1)
    page.reload()
    page.wait_for_function("window.__zhuyinDrop")
    assert page.input_value("#chars") == f"蘋果=ㄆㄧㄥ{T2} ㄍㄨㄛ{T3}"
    expect(page.locator("#chips .chip-char")).to_have_text(["蘋", "果"])
    assert page.is_checked('input[name="speed"][value="medium"]') and page.input_value("#total") == "9"
    assert page.is_checked("#show-hint") and not page.is_checked("#require-tones") and not page.is_checked("#sound")
    saved = json.loads(page.evaluate("localStorage.getItem('zhuyinDrop.v2')"))
    assert saved["chars"] == f"蘋果=ㄆㄧㄥ{T2} ㄍㄨㄛ{T3}" and saved["settings"]["speed"] == "medium", saved
    # 舊標籤的字數和音節數不一樣、標籤裡有空白：只搬國字，打開時沒有紅字
    page.evaluate("() => { localStorage.clear(); localStorage.setItem('zhuyinDrop.v1', JSON.stringify({ words: '雅=ㄧˇㄚ, ㄇㄠ, 小狗 汪汪=ㄒㄧㄠˇ ㄍㄡˇ' })); }")
    page.reload()
    page.wait_for_function("window.__zhuyinDrop")
    assert page.input_value("#chars") == "雅，小狗汪", page.input_value("#chars")
    expect(page.locator("#char-errors")).to_be_hidden()
    expect(page.locator("#char-warnings")).to_be_hidden()
    expect(page.locator("#start")).to_be_enabled()
    assert f"ㄒㄧㄠ{T3}" not in st(page)["setup"]["readings"]["汪"], st(page)["setup"]["readings"]
    # 存的讀音開關把 行 的讀音全部關掉（舊資料）：畫面上全部打開，而且點得動
    page.evaluate("() => { localStorage.clear(); localStorage.setItem('zhuyinDrop.v2', JSON.stringify({ chars: '行', disabled: { 行: ['ㄒㄧㄥˊ', 'ㄒㄧㄥˋ', 'ㄏㄤˊ', 'ㄏㄤˋ'] }, settings: {} })); }")
    page.reload()
    page.wait_for_function("window.__zhuyinDrop")
    buttons = page.locator('#chips button.reading[data-char="行"]')
    expect(buttons).to_have_count(4)
    for i in range(4):
        expect(buttons.nth(i)).to_have_attribute("aria-pressed", "true")
    assert json.loads(page.evaluate("localStorage.getItem('zhuyinDrop.v2')"))["disabled"] == {}
    reading_btn(page, "行", f"ㄏㄤ{T2}").click()
    expect(reading_btn(page, "行", f"ㄏㄤ{T2}")).to_have_attribute("aria-pressed", "false")
    assert st(page)["setup"]["readings"]["行"] == [f"ㄒㄧㄥ{T2}", f"ㄒㄧㄥ{T4}", f"ㄏㄤ{T4}"], st(page)["setup"]["readings"]
    # 只有注音的舊詞語：用預設的字
    page.evaluate("() => { localStorage.clear(); localStorage.setItem('zhuyinDrop.v1', JSON.stringify({ words: 'ㄇㄠ, ㄍㄡˇ', settings: { speed: 'fast' } })); }")
    page.reload()
    page.wait_for_function("window.__zhuyinDrop")
    assert page.input_value("#chars") == DEFAULT_CHARS
    assert page.is_checked('input[name="speed"][value="fast"]')
    # 壞掉的資料：用預設值，照樣可以開始
    for bad in ("{oops", "[1,2]", json.dumps({"chars": 3, "disabled": [1], "settings": "x"})):
        page.evaluate("(bad) => { localStorage.clear(); localStorage.setItem('zhuyinDrop.v2', bad); localStorage.setItem('zhuyinDrop.v1', '{also bad'); }", bad)
        page.reload()
        page.wait_for_function("window.__zhuyinDrop")
        assert page.input_value("#chars") == DEFAULT_CHARS, bad
        expect(page.locator("#start")).to_be_enabled()
    start(page)
    guard.verify(page)
    page.context.close()


def scenario_gameplay_desktop(browser: Browser, base: str) -> None:
    timescale = 3
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=5&timescale={timescale}")
    set_chars(page, "山水火")
    page.fill("#total", "4")
    s = start(page)
    g = s["game"]
    assert s["loops"] == 1 and g["phase"] == "playing"
    assert len(g["blocks"]) == 1 and g["stats"]["spawned"] == 1 and g["stats"]["remaining"] == 4, g["stats"]
    expect(page.locator("#hud-remaining")).to_have_text("4")
    expect(page.locator("#hud-correct")).to_have_text("0")
    expect(page.locator("#hud-missed")).to_have_text("0")
    expect(page.locator("#pause-btn")).to_have_text("暫停")
    # 方塊上是一個國字；沒有開注音提示
    first = g["blocks"][0]
    expect(page.locator(f'.block[data-id="{first["id"]}"] .block-char')).to_have_text(first["char"])
    assert first["char"] in "山水火"
    expect(page.locator(".block .block-hint")).to_have_count(0)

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

    # 再玩一次：完全重來（同樣的字與設定），只有一個 rAF 迴圈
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
        assert page.input_value("#chars") == "山水火"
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
    set_chars(page, "媽，麻")
    expect(chip(page, "媽").locator(".reading")).to_have_text(["ㄇㄚ"])
    expect(chip(page, "麻").locator(".reading")).to_have_text([f"ㄇㄚ{T2}"])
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
    expect(page.locator(".block.exact .block-char")).to_have_text("媽")
    page.keyboard.press("Enter")
    s = st(page)
    assert s["game"]["stats"]["correct"] == 1
    assert [b["char"] for b in falling(s)] == ["麻"]
    type_physical(page, f"ㄇㄚ{T2}")
    s = wait_state(page, "s.overlay === 'win'")
    expect(page.locator("#end-accuracy")).to_have_text("100%")
    # 中 ㄓㄨㄥ 和 種 ㄓㄨㄥˇ：打 ㄓㄨㄥ 先等；按空白鍵（一聲）表示打完了，就是 中
    page.click("#end-setup-btn")
    set_chars(page, "中，種")
    start(page)
    wait_state(page, "g.blocks.filter((b) => b.state === 'falling').length === 2", timeout=6000)
    type_physical(page, "ㄓㄨㄥ")
    assert st(page)["game"]["bufferStatus"] == "pending", st(page)["game"]["bufferStatus"]
    page.keyboard.press("Space")
    s = st(page)
    assert s["game"]["stats"]["correct"] == 1 and s["game"]["buffer"] == "", s["game"]
    assert [b["char"] for b in falling(s)] == ["種"], falling(s)
    expect(page.locator("#buffer-hint")).to_have_text("")
    type_physical(page, f"ㄓㄨㄥ{T3}")
    s = wait_state(page, "s.overlay === 'win'")
    assert s["game"]["stats"]["wrongPresses"] == 0, s["game"]["stats"]
    guard.verify(page)
    page.context.close()


def scenario_tone1_key(browser: Browser, base: str) -> None:
    """手機的畫面鍵盤：分 ㄈㄣ／ㄈㄣˋ 單獨落下時打 ㄈㄣ 就飛走；媽、麻 一起落下時打 ㄇㄚ 先等，點「一聲」就是 媽。"""
    page, guard = new_page(browser, base, **mobile_context(390, 844))
    page.goto(f"{base}/?test=1&seed=3&timescale=2")
    set_chars(page, "分")
    page.fill("#total", "3")
    start(page, tap=True)
    type_onscreen(page, "ㄈㄣ", tap=True)
    s = st(page)
    assert s["game"]["stats"]["correct"] == 1 and s["game"]["buffer"] == "", s["game"]
    type_onscreen(page, T1, tap=True)  # 大千的習慣：一聲的字後面按一聲
    assert st(page)["game"]["buffer"] == ""
    # 要打 ㄈㄣˋ 的人：打到 ㄈㄣ 就飛走，補打的 ˋ 不算錯
    fresh_falling(page)
    type_onscreen(page, f"ㄈㄣ{T4}", tap=True)
    s = st(page)
    assert s["game"]["stats"]["correct"] == 2 and s["game"]["buffer"] == "", s["game"]
    fresh_falling(page)
    type_onscreen(page, "ㄈㄣ", tap=True)
    s = wait_state(page, "s.overlay === 'win'")
    assert s["game"]["stats"]["correct"] == 3 and s["game"]["stats"]["wrongPresses"] == 0, s["game"]["stats"]
    wait_state(page, "s.endGuard && !s.endGuard.clicks", timeout=5000)  # 結束畫面的防誤觸
    page.tap("#end-setup-btn")
    set_chars(page, "媽，麻")
    page.tap('label:has(input[name="speed"][value="fast"])')
    start(page, tap=True)
    wait_state(page, "g.blocks.filter((b) => b.state === 'falling').length === 2", timeout=6000)
    type_onscreen(page, "ㄇㄚ", tap=True)
    assert st(page)["game"]["bufferStatus"] == "pending"
    expect(page.locator("#buffer-hint")).to_have_text("按「確定」送出")
    type_onscreen(page, T1, tap=True)
    s = st(page)
    assert s["game"]["stats"]["correct"] == 1 and s["game"]["buffer"] == "", s["game"]
    assert [b["char"] for b in falling(s)] == ["麻"], falling(s)
    type_onscreen(page, f"ㄇㄚ{T2}", tap=True)
    s = wait_state(page, "s.overlay === 'win'")
    assert s["game"]["stats"]["wrongPresses"] == 0, s["game"]["stats"]
    guard.verify(page)
    page.context.close()


CHIPS_TOP_JS = "() => document.getElementById('chips').getBoundingClientRect().top"


def scenario_ime_composition(browser: Browser, base: str) -> None:
    """用注音輸入法打國字：組字中的注音不會閃黃字、預覽不會跳、也不會存起來；選好字才更新。"""
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1")
    set_chars(page, "你我")
    page.focus("#chars")
    page.evaluate("() => { const t = document.getElementById('chars'); t.setSelectionRange(t.value.length, t.value.length); }")
    top = page.evaluate(CHIPS_TOP_JS)
    cdp = page.context.new_cdp_session(page)
    for comp in ("ㄊ", "ㄊㄚ"):
        cdp.send("Input.imeSetComposition", {"text": comp, "selectionStart": len(comp), "selectionEnd": len(comp)})
        assert page.input_value("#chars") == f"你我{comp}", page.input_value("#chars")
        expect(page.locator("#char-warnings")).to_be_hidden()
        assert page.evaluate(CHIPS_TOP_JS) == top, "chips moved while composing"
        assert json.loads(page.evaluate("localStorage.getItem('zhuyinDrop.v2')"))["chars"] == "你我"
    cdp.send("Input.insertText", {"text": "他"})
    expect(page.locator("#chips .chip-char")).to_have_text(["你", "我", "他"])
    expect(page.locator("#char-warnings")).to_be_hidden()
    assert json.loads(page.evaluate("localStorage.getItem('zhuyinDrop.v2')"))["chars"] == "你我他"
    # 不是用輸入法打的注音（例如貼上）照樣馬上提醒
    set_chars(page, "你我ㄊㄚ")
    expect(page.locator("#char-warnings")).to_contain_text("前面沒有「字=」")
    guard.verify(page)
    page.context.close()


def scenario_polyphones(browser: Browser, base: str) -> None:
    """多音字：任何一個讀音都算對；同一個字的讀音互為開頭（中）要先等；設定畫面關掉的讀音不算。"""
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=4&timescale=3")
    set_chars(page, "行")
    page.fill("#total", "2")
    page.check('input[name="speed"][value="fast"]')
    start(page)
    type_physical(page, f"ㄏㄤ{T2}")
    s = st(page)
    assert s["game"]["stats"]["correct"] == 1 and s["game"]["buffer"] == "", s["game"]
    fresh_falling(page)
    type_physical(page, f"ㄒㄧㄥ{T2}")
    s = wait_state(page, "s.overlay === 'win'")
    assert s["game"]["stats"]["correct"] == 2 and s["game"]["stats"]["wrongPresses"] == 0, s["game"]["stats"]
    page.click("#end-setup-btn")
    # 關掉 ㄏㄤˊ 之後，打 ㄏ 就是錯的
    for r in (f"ㄏㄤ{T2}", f"ㄏㄤ{T4}"):
        reading_btn(page, "行", r).click()
    assert st(page)["setup"]["readings"]["行"] == [f"ㄒㄧㄥ{T2}", f"ㄒㄧㄥ{T4}"]
    page.fill("#total", "1")
    start(page)
    assert st(page)["game"]["blocks"][0]["readings"] == [f"ㄒㄧㄥ{T2}", f"ㄒㄧㄥ{T4}"]
    page.keyboard.press(CODE["ㄏ"])
    assert st(page)["game"]["bufferStatus"] == "wrong"
    page.keyboard.press("Delete")
    page.keyboard.press("Escape")
    page.click("#pause-setup-btn")
    # 中 ㄓㄨㄥ／ㄓㄨㄥˋ：只有 中 在落下時，打 ㄓㄨㄥ 就飛走（不用按確定）；
    # 要打 ㄓㄨㄥˋ 的人接著補打的 ˋ 不算打錯、也不會留在目前輸入
    set_chars(page, "中")
    page.fill("#total", "2")
    start(page)
    type_physical(page, "ㄓㄨㄥ")
    s = st(page)
    assert s["game"]["stats"]["correct"] == 1 and s["game"]["buffer"] == "", s["game"]
    type_physical(page, T4)
    s = st(page)
    assert s["game"]["buffer"] == "" and s["game"]["stats"]["wrongPresses"] == 0, s["game"]
    expect(page.locator("#buffer")).to_have_text("")
    expect(page.locator("#buffer-box")).to_have_attribute("data-status", "empty")
    fresh_falling(page)
    type_physical(page, f"ㄓㄨㄥ{T4}")
    s = wait_state(page, "s.overlay === 'win'")
    assert s["game"]["stats"]["correct"] == 2 and s["game"]["stats"]["wrongPresses"] == 0, s["game"]["stats"]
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
    set_chars(page, "貓")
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


CHAR_SIZE_JS = """() => [...document.querySelectorAll('.block:not(.flying)')].map((b) => ({
  font: parseFloat(getComputedStyle(b.querySelector('.block-char')).fontSize), h: b.getBoundingClientRect().height }))"""


def scenario_hints_and_tones(browser: Browser, base: str) -> None:
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=8")
    # 注音提示：方塊的字下面用小字顯示預設讀音（教育部寫法，輕聲在前）
    set_chars(page, "的")
    page.check("#show-hint")
    start(page)
    expect(page.locator(".block .block-char")).to_have_text("的")
    expect(page.locator(".block .block-hint")).to_have_text(f"{T0}ㄉㄜ")
    assert_blocks_fit(page)
    sizes = page.evaluate(CHAR_SIZE_JS)
    assert all(x["font"] >= 0.3 * x["h"] for x in sizes), f"the 國字 should be large: {sizes}"
    # ˙ 寫在後面也可以
    type_physical(page, f"ㄉㄜ{T0}")
    assert st(page)["game"]["stats"]["correct"] == 1
    page.keyboard.press("Escape")
    page.click("#pause-setup-btn")
    page.uncheck("#show-hint")
    start(page)
    expect(page.locator(".block .block-hint")).to_have_count(0)
    assert_blocks_fit(page)
    page.keyboard.press("Escape")
    page.click("#pause-setup-btn")
    # 不需要聲調：不用打聲調；中 的兩個讀音一樣，打完就飛走
    set_chars(page, "中")
    page.uncheck("#require-tones")
    start(page)
    type_physical(page, "ㄓㄨㄥ")
    assert st(page)["game"]["stats"]["correct"] == 1
    # 飛走之後才補打的 ˋ 和一聲（空白鍵）不會留在目前輸入
    type_physical(page, f"{T4}{T1}")
    assert st(page)["game"]["buffer"] == "", st(page)["game"]["buffer"]
    expect(page.locator("#buffer")).to_have_text("")
    guard.verify(page)
    page.context.close()


def scenario_neutral_after_fly(browser: Browser, base: str) -> None:
    """照注音提示打：啦 ㄌㄚ（也有 ˙ㄌㄚ）飛走後接著打 們 ˙ㄇㄣ，開頭的 ˙ 不會被當成 啦 的補打吞掉。

    桌機用實體鍵盤打 啦們，手機用畫面鍵盤打 呀的（呀 ㄧㄚ／˙ㄧㄚ、的 ˙ㄉㄜ）。
    """
    for ctx, tap, chars in (
        ({"viewport": {"width": 1280, "height": 800}}, False, "啦們"),
        (mobile_context(390, 844), True, "呀的"),
    ):
        page, guard = new_page(browser, base, **ctx)
        page.goto(f"{base}/?test=1&seed=1&timescale=2")
        set_chars(page, chars)
        page.fill("#total", "2")
        page.tap("#show-hint") if tap else page.check("#show-hint")
        assert page.is_checked("#show-hint")
        start(page, tap=tap)
        s = wait_state(page, "g.blocks.filter((b) => b.state === 'falling').length === 2", timeout=8000)
        hints = {b["char"]: page.locator(f'#board .block[data-id="{b["id"]}"] .block-hint').inner_text() for b in falling(s)}
        first, second = chars
        assert hints[second].startswith(T0) and not hints[first].startswith(T0), hints
        typer = (lambda t: type_onscreen(page, t, tap=True)) if tap else (lambda t: type_physical(page, t))
        typer(hints[first])
        s = st(page)
        assert s["game"]["stats"]["correct"] == 1 and [b["char"] for b in falling(s)] == [second], s["game"]
        typer(hints[second])
        s = wait_state(page, "s.overlay === 'win'", timeout=5000)
        assert s["game"]["stats"]["correct"] == 2 and s["game"]["stats"]["wrongPresses"] == 0, s["game"]["stats"]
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
    expect(page.locator("#board .block .block-char")).to_have_text(re.compile(f"^[{DEFAULT_CHARS}]$"))
    before = page.eval_on_selector("#board .block", "(el) => el.style.transform")
    page.wait_for_timeout(700)
    after = page.eval_on_selector("#board .block", "(el) => el.style.transform")
    assert before != after, "block should fall in real time"
    guard.verify(page)
    page.context.close()


def scenario_neutral_and_keys(browser: Browser, base: str) -> None:
    """媽 ㄇㄚ 和 嗎 ˙ㄇㄚ 一起落下：˙ 先打的 ˙ㄇㄚ 立刻是 嗎、接著 ㄇㄚ 是 媽；` 鍵不會打出 ˋ。"""
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=5&timescale=3")
    set_chars(page, "媽，嗎")
    page.check('input[name="speed"][value="fast"]')
    page.fill("#total", "2")
    start(page)
    s = wait_state(page, "g.blocks.filter((b) => b.state === 'falling').length === 2", timeout=6000)
    assert sorted(b["char"] for b in falling(s)) == ["嗎", "媽"], falling(s)
    # ` 鍵（1 左邊，沒有大千對應）：不打字、也不閃 ˋ 鍵
    page.keyboard.press("Backquote")
    s = st(page)
    assert s["game"]["buffer"] == "" and s["game"]["stats"]["wrongPresses"] == 0, s["game"]["buffer"]
    assert not page.evaluate(f"() => document.querySelector('#game-keyboard button[data-symbol=\"{T4}\"]').classList.contains('pressed')")
    type_physical(page, f"{T0}ㄇㄚ")
    s = st(page)
    assert s["game"]["stats"]["correct"] == 1 and s["game"]["buffer"] == "", (s["game"]["bufferStatus"], s["game"]["buffer"])
    # 打完後習慣性按的空白鍵（一聲）不會留在下一個字前面
    page.keyboard.press("Space")
    expect(page.locator("#buffer")).to_have_text("")
    assert [b["char"] for b in falling(s)] == ["媽"], falling(s)
    type_physical(page, "ㄇㄚ")
    s = wait_state(page, "s.overlay === 'win'")
    assert s["game"]["stats"]["correct"] == 2 and s["game"]["stats"]["wrongPresses"] == 0, s["game"]["stats"]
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


SHAKE_DONE_JS = "() => document.getAnimations().every((a) => a.animationName !== 'shake' || a.playState !== 'running')"


def scenario_phone_buffer(browser: Browser, base: str) -> None:
    """直向手機：打錯時「目前輸入」完整顯示，不會被提示擠掉；太長時一定看得到最後打的符號。"""
    for vw, vh in ((390, 844), (360, 640)):
        page, guard = new_page(browser, base, **mobile_context(vw, vh))
        page.goto(f"{base}/?test=1&seed=1")
        set_chars(page, "好")
        start(page, tap=True)
        type_onscreen(page, f"ㄏㄠ{T2}ㄅ", tap=True)  # 聲調打錯
        b = page.evaluate(BUFFER_JS)
        try:
            assert b["status"] == "wrong" and b["text"] == f"ㄏㄠ{T2}ㄅ", b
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
            # 打錯時的搖晃動畫（0.35 秒）會暫時把輸入框往左右移，量版面前先等它結束
            page.wait_for_function(SHAKE_DONE_JS)
            assert_fits(page, 40)
        except AssertionError as exc:
            raise AssertionError(f"{vw}x{vh}: {exc}") from exc
        guard.verify(page)
        page.context.close()


MANY_CHARS = "春夏秋冬東南西北上下左右前後裡外天地日月星雲風雨雪電山川河海花草樹木鳥獸蟲魚馬牛羊豬狗貓雞鴨鵝爸媽哥姊弟妹"


def scenario_phone_long_content(browser: Browser, base: str) -> None:
    """很多字或很長的英文不會把手機的設定畫面撐寬；橫向手機上有注音提示的方塊也不會被切掉。"""
    page, guard = new_page(browser, base, **mobile_context(390, 844))
    page.goto(f"{base}/?test=1&seed=2")
    for text_ in (MANY_CHARS, "W" * 45, f"{MANY_CHARS}，{RARE}，" + "家=ㄐㄚ" * 3):
        set_chars(page, text_)
        m = page.evaluate("""() => ({ vw: innerWidth, sw: document.documentElement.scrollWidth,
          chips: [...document.querySelectorAll('#chips .chip, #char-warnings li, #char-errors li')].map((c) => c.getBoundingClientRect().right) })""")
        assert m["vw"] == 390 and m["sw"] <= 390, f"{text_[:8]}…: page widened {m}"
        assert not m["chips"] or max(m["chips"]) <= 390 + 0.5, f"{text_[:8]}…: chip overflows {m}"
    set_chars(page, MANY_CHARS)
    expect(page.locator("#chips .chip")).to_have_count(len(MANY_CHARS))
    page.click("#sources-btn")
    m = page.evaluate("() => ({ sw: document.documentElement.scrollWidth, right: document.getElementById('sources-panel').getBoundingClientRect().right })")
    assert m["sw"] <= 390 and m["right"] <= 390 + 0.5, f"sources panel widens the page: {m}"
    start(page, tap=True)
    assert_fits(page, 40)
    assert_blocks_fit(page)
    guard.verify(page)
    page.context.close()

    page, guard = new_page(browser, base, **mobile_context(844, 390))
    page.goto(f"{base}/?test=1&seed=2")
    set_chars(page, "龍")
    page.check("#show-hint")
    start(page, tap=True)
    expect(page.locator(".block .block-hint")).to_have_text(f"ㄌㄨㄥ{T2}")
    assert_fits(page, 40)
    assert_blocks_fit(page)
    guard.verify(page)
    page.context.close()


def mobile_context(width: int, height: int) -> dict:
    return {"viewport": {"width": width, "height": height}, "is_mobile": True, "has_touch": True, "device_scale_factor": 3}


def scenario_phone_portrait(browser: Browser, base: str) -> None:
    page, guard = new_page(browser, base, **mobile_context(390, 844))
    page.goto(f"{base}/?test=1&seed=4&timescale=2")
    # 設定畫面的畫面鍵盤用手指點（指定讀音）
    page.tap("#osk-toggle")
    expect(page.locator("#setup-keyboard")).to_be_visible()
    set_chars(page, "狗")
    page.evaluate("() => document.getElementById('chars').setSelectionRange(1, 1)")
    for sel in ('button[aria-label="等號（指定讀音）"]', 'button[data-symbol="ㄍ"]', 'button[data-symbol="ㄡ"]', f'button[data-symbol="{T3}"]'):
        page.locator(f"#setup-keyboard {sel}").tap()
    assert page.input_value("#chars") == f"狗=ㄍㄡ{T3}"
    page.tap("#osk-toggle")
    set_chars(page, "貓狗")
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


def setup_single(page: Page, base: str, chars: str, query: str = "") -> None:
    page.goto(f"{base}/?test=1&seed=3{query}")
    set_chars(page, chars)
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
        setup_single(page, base, "貓")
        type_physical(page, "ㄇㄠ")
        wait_state(page, "s.overlay === 'win'")
        under = {sel: page.evaluate(OVERLAP_JS, sel) for sel in ("#end-setup-btn", "#again-btn")}
        assert under["#end-setup-btn"], f"{width}x{height}: no key under 回到設定"
        name = f"{width}x{height}"

        # A：最後一個鍵（剛好在按鈕下面）一按就贏：用「字=那個注音」讓答案只有一個符號
        for sel, k in under.items():
            if not k:
                continue
            setup_single(page, base, f"字={k['symbol']}")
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
        setup_single(page, base, "豬", "&timescale=10")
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
    set_chars(page, "貓")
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
    scenario_storage_migration,
    scenario_gameplay_desktop,
    scenario_pending_confirm,
    scenario_tone1_key,
    scenario_ime_composition,
    scenario_polyphones,
    scenario_lose,
    scenario_hints_and_tones,
    scenario_neutral_after_fly,
    scenario_no_hooks,
    scenario_phone_portrait,
    scenario_phone_landscape,
    scenario_other_sizes,
    scenario_neutral_and_keys,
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
