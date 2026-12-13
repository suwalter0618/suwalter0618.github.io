#!/usr/bin/env python3
"""注音方塊雨 e2e 冒煙測試。

自己在隨機 port 開一個 http.server（加上嚴格的 Content-Security-Policy 標頭；純靜態，沒有存檔 server），
用無頭 Chromium 分別以桌機、手機直向、手機橫向、平板視窗測試，結束後關掉伺服器。
sync_* 情境另外在隨機 port 啟動 server.py（暫時的存檔），用兩個 browser context 當兩個瀏覽器。
可以只跑指定的情境：e2e/smoke.py lose end_keys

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
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path
from types import SimpleNamespace

from playwright.sync_api import Browser, Page, expect, sync_playwright

APP_DIR = Path(__file__).resolve().parent.parent
ARTIFACTS = APP_DIR / "e2e" / "artifacts"
DEFAULT_LIBS = Path.home() / ".cache/zhuyin-tools/chromium-libs/usr/lib/x86_64-linux-gnu"
DEFAULT_FONTS = Path.home() / ".cache/zhuyin-tools/fonts"
CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; "
    "font-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; "
    "frame-ancestors 'none'"
)

T2, T3, T4, T0, T1 = "\u02ca", "\u02c7", "\u02cb", "\u02d9", "\u02c9"  # ˊ ˇ ˋ ˙ ˉ
DEFAULT_ZHUYIN = f"ㄋㄧ{T3}，ㄏㄠ{T3}，ㄏㄨㄛ{T3}，ㄔㄜ，ㄆㄧㄥ{T2}，ㄍㄨㄛ{T3}，ㄒㄧㄠ{T3}，ㄇㄠ"
DEFAULT_OPTIONS = "你，好，火，車，蘋，果，小，貓，大，象，汽"
DEFAULT_GROUPS = [f"ㄋㄧ{T3}", f"ㄏㄠ{T3}", f"ㄏㄨㄛ{T3}", "ㄔㄜ", f"ㄆㄧㄥ{T2}", f"ㄍㄨㄛ{T3}", f"ㄒㄧㄠ{T3}", "ㄇㄠ"]
DEFAULT_ANSWERS = ["你", "好", "火", "車", "蘋", "果", "小", "貓"]
DEFAULT_OPTION_LIST = [*DEFAULT_ANSWERS, "大", "象", "汽"]
#: 好幾個音節的詞、好幾個字的選項（以前的預設內容）。
WORDS_ZHUYIN = f"ㄋㄧ{T3} ㄏㄠ{T3}，ㄏㄨㄛ{T3} ㄔㄜ，ㄆㄧㄥ{T2} ㄍㄨㄛ{T3}，ㄒㄧㄠ{T3} ㄇㄠ"
WORDS_OPTIONS = "你好，火車，蘋果，小貓，大象，汽車"
WORDS_GROUPS = [f"ㄋㄧ{T3} ㄏㄠ{T3}", f"ㄏㄨㄛ{T3} ㄔㄜ", f"ㄆㄧㄥ{T2} ㄍㄨㄛ{T3}", f"ㄒㄧㄠ{T3} ㄇㄠ"]
WORDS_OPTION_LIST = ["你好", "火車", "蘋果", "小貓", "大象", "汽車"]
#: 不在注音表裡的字（U+2A6A5）。
RARE = "\U0002A6A5"
#: 40 個不同的國字（選項上限）。
MANY_CHARS = "春夏秋冬東南西北上下左右前後裡外天地日月星雲風雨雪電山川河海花草樹木鳥獸蟲魚馬牛"
assert len(set(MANY_CHARS)) == 40
#: 十二個讀音都不一樣的字（量結束畫面按鈕下面是哪個選項用）。
NUMBERS = "一二三四五六七八九十百千"
#: 數字鍵：第 i 個選項（從 0 算）。
DIGIT = [f"Digit{(i + 1) % 10}" for i in range(10)]
#: 存檔狀態（開始按鈕下面）。
SYNC_SHARED = "已存到遊戲資料夾，這台電腦的所有瀏覽器共用"
SYNC_LOCAL = "只存在這個瀏覽器（沒有找到遊戲的存檔 server）"
SYNC_FAILED = "存到遊戲資料夾失敗，會再試一次"


# ---------------------------------------------------------------------------- 伺服器


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript", ".mjs": "text/javascript", ".svg": "image/svg+xml"}

    def end_headers(self) -> None:
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *_args) -> None:  # 安靜
        pass


class CachingHandler(Handler):
    """像 python3 -m http.server：瀏覽器會把頁面和檔案放進快取。http.server 沒有 Cache-Control，
    Chrome 用 Last-Modified 估一段時間（檔案年齡的 10%）；這裡直接給 max-age，測試才不會跟著檔案的修改時間變。"""

    def end_headers(self) -> None:
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Cache-Control", "max-age=600")
        http.server.SimpleHTTPRequestHandler.end_headers(self)


class SlowPageCheckHandler(CachingHandler):
    """CachingHandler，但頁面不用快取再讀自己的那個請求（Accept 只有 text/html）1.2 秒後才回答：很慢的網路。"""

    def do_GET(self) -> None:
        if self.headers.get("Accept") == "text/html":
            time.sleep(1.2)
        super().do_GET()


class PlainHttpServerHandler(http.server.SimpleHTTPRequestHandler):
    """和 python3 -m http.server（還沒有 server.py 的版本的 run.sh）一樣：有 Last-Modified，沒有 Cache-Control，
    Chrome 用檔案的年齡估快取可以用多久（10%：一天前改的檔案大約 2.4 小時）。"""

    extensions_map = Handler.extensions_map

    def log_message(self, *_args) -> None:
        pass


@contextlib.contextmanager
def serve(port: int = 0, handler: type = Handler, directory: Path = APP_DIR):
    """純靜態伺服器（隨機 port，或指定的 port：和 server.py 同一個網址）。"""
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(handler, directory=str(directory)))
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}"
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


#: 原封不動地跑 server.py，只是 slow_flag 這個檔案存在時，每次讀 saved-state.json 都先等它寫的秒數
#: （像雲端硬碟還沒下載下來的檔案、防毒軟體在掃）。不會在遊戲資料夾留下 __pycache__。
SLOW_READS = """
import os, sys, time
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(sys.argv[1])))
import server
flag = os.environ["ZHUYIN_SLOW_FLAG"]
read = server.StateStore._read
def slow_read(self):
    try:
        with open(flag) as f:
            time.sleep(float(f.read().strip() or 0))
    except OSError:
        pass
    return read(self)
server.StateStore._read = slow_read
sys.exit(server.main(sys.argv[2:]))
"""


@contextlib.contextmanager
def state_server(state_file: Path, port: int = 0, slow_flag: Path | None = None):
    """啟動 server.py（隨機 port，或指定的 port），存檔用 state_file；結束時用 Ctrl+C（SIGINT）停掉。
    slow_flag：這個檔案存在時讀存檔很慢（見 SLOW_READS）。

    yield SimpleNamespace(base, port, log, out)：log 是 server 的紀錄（一行一個請求），out 是啟動時印出的說明。
    """
    env = {k: v for k, v in os.environ.items() if k not in ("PORT", "BIND", "STATE_FILE", "ALLOWED_ORIGINS", "ALLOWED_HOSTS")}
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    args = ["--port", str(port), "--state-file", str(state_file)]
    if slow_flag is None:
        cmd = [sys.executable, str(APP_DIR / "server.py"), *args]
    else:
        env["ZHUYIN_SLOW_FLAG"] = str(slow_flag)
        cmd = [sys.executable, "-c", SLOW_READS, str(APP_DIR / "server.py"), *args]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
    log: list[str] = []
    try:
        out = []
        while not out or "Ctrl+C" not in out[-1]:
            line = proc.stdout.readline().decode("utf-8")
            if not line:
                raise RuntimeError("server.py did not start: " + "".join(out) + proc.stderr.read().decode("utf-8"))
            out.append(line)
        actual = int(re.search(r"http://localhost:(\d+)/", out[0]).group(1))
        assert actual not in (8765, 8766), "tests never use the live preview port or the default port"
        assert port in (0, actual)

        def read_log() -> None:
            for raw in proc.stderr:
                log.append(raw.decode("utf-8").rstrip("\n"))

        threading.Thread(target=read_log, daemon=True).start()
        yield SimpleNamespace(base=f"http://127.0.0.1:{actual}", port=actual, log=log, out="".join(out))
    finally:
        if proc.poll() is None:
            proc.send_signal(signal.SIGINT)
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        proc.stdout.close()
    assert proc.returncode == 0, f"server.py exited with {proc.returncode}"
    # 一個請求一行（方法、路徑、狀態碼）；另外只有存檔失敗（例如檔案被鎖住）的例外名稱、存檔格式不對的提醒
    bad = [line for line in log if not re.fullmatch(r"[A-Z]+ /\S* \d{3}|存檔失敗：\w+|\S+ 的格式不對，當成還沒有存檔（下次存檔時會換掉）", line)]
    assert not bad, f"server log lines should be 'METHOD PATH STATUS': {bad}"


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


#: 測試故意停掉 server.py 時，PUT api/state 連不到。
STATE_REFUSED = re.compile(r"^Failed to load resource: net::ERR_CONNECTION_REFUSED$")


class Guard:
    """記錄 console error、未捕捉的例外、CSP 違規和任何對外請求。

    純靜態伺服器（serve()）上頁面不連 api/state，所以連 404 的 console error 也沒有。
    """

    def __init__(self, page: Page, base: str):
        self.base = base
        self.problems: list[str] = []
        self.warnings: list[str] = []
        self.requests: list[tuple[str, str]] = []
        #: [(訊息的 regex, 出錯的網址)]：預期會有的 console error（測試故意停掉 server.py 時）。
        self.expected: list[tuple[re.Pattern, str]] = []
        self.expected_seen: list[str] = []
        page.on("console", self._console)
        page.on("pageerror", lambda e: self.problems.append(f"pageerror: {e}"))
        page.on("request", self._request)
        page.add_init_script(
            "window.__csp = [];"
            "document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));"
        )

    def _console(self, msg) -> None:
        if msg.type == "error":
            url = (msg.location or {}).get("url", "")
            if any(pattern.search(msg.text) and url == where for pattern, where in self.expected):
                self.expected_seen.append(msg.text)
            else:
                self.problems.append(f"console.error: {msg.text} ({url})")
        elif msg.type == "warning":
            self.warnings.append(msg.text)

    def _request(self, req) -> None:
        self.requests.append((req.method, req.url))
        if not req.url.startswith(self.base) and not req.url.startswith("data:"):
            self.problems.append(f"external request: {req.url}")

    def state_requests(self) -> list[str]:
        return [method for method, url in self.requests if url.split("?")[0] == f"{self.base}/api/state"]

    def verify(self, page: Page) -> None:
        csp = page.evaluate("window.__csp")
        assert not csp, f"CSP violations: {csp}"
        assert not self.problems, "\n".join(self.problems)
        # 「要用哪一份？」只在情境故意做出猜不出來的情況時出現，而且情境裡都選好了
        asking = page.evaluate("(() => { const o = document.getElementById('choose-overlay'); return !!o && !o.hidden; })()")
        assert not asking, "the 要用哪一份 dialog is open: " + page.inner_text("#choose-overlay")


def new_page(browser: Browser, base: str, **ctx_options) -> tuple[Page, Guard]:
    context = browser.new_context(locale="zh-TW", **ctx_options)
    context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(base) else route.abort())
    page = context.new_page()
    return page, Guard(page, base)


def new_unrouted_page(browser: Browser, base: str, **ctx_options) -> tuple[Page, Guard]:
    """和 new_page 一樣，但不攔請求（Guard 照樣抓對外請求）。攔請求時，分頁隱藏時用 keepalive 送的 PUT、
    頁面自己放棄（逾時）的請求之後的請求都送不到 server：要測這些的情境用這個。"""
    page = browser.new_context(locale="zh-TW", **ctx_options).new_page()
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


def set_zhuyin(page: Page, text_: str) -> None:
    page.fill("#zhuyin", text_)


def set_options(page: Page, text_: str) -> None:
    page.fill("#options", text_)


def set_fall(page: Page, seconds: float) -> None:
    page.eval_on_selector(
        "#fall-time",
        "(el, v) => { el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }",
        seconds,
    )


def group_chip(page: Page, zhuyin: str):
    return page.locator("#group-chips .chip").filter(has=page.locator(".chip-zhuyin", has_text=re.compile(f"^{re.escape(zhuyin)}$")))


def option_chip(page: Page, option: str):
    return page.locator(f'#option-chips .chip[data-option="{option}"]')


def choice(page: Page, option: str):
    return page.locator(f'#choices button.choice[data-option="{option}"]')


def press_choice(page: Page, option: str, tap: bool = False) -> None:
    btn = choice(page, option)
    btn.tap() if tap else btn.click()


def start(page: Page, tap: bool = False) -> dict:
    page.tap("#start") if tap else page.click("#start")
    return wait_state(page, "s.screen === 'game' && g && g.blocks.length >= 1")


def setup_game(page: Page, zhuyin: str, options: str, *, total: int, fall: float = 12, order: str = "fixed", tap: bool = False) -> dict:
    set_zhuyin(page, zhuyin)
    set_options(page, options)
    set_fall(page, fall)
    page.fill("#total", str(total))
    page.locator("#total").press("Tab")
    page.check(f'input[name="option-order"][value="{order}"]')
    return start(page, tap=tap)


FIT_JS = """() => {
  const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
  const de = document.documentElement;
  window.scrollTo(0, 400);
  const scrolled = window.scrollY;
  window.scrollTo(0, 0);
  const c = document.getElementById('choices');
  return {
    vw: innerWidth, vh: innerHeight, scrollW: de.scrollWidth, scrollH: de.scrollHeight, scrolled,
    hud: box(document.querySelector('.hud')),
    board: box(document.getElementById('board')),
    choices: box(c), choicesScrollH: c.scrollHeight, choicesClientH: c.clientHeight,
    pause: box(document.getElementById('pause-btn')),
    buttons: [...c.querySelectorAll('.choice')].map((b) => {
      const l = b.querySelector('.choice-text');
      const cs = getComputedStyle(b);
      const availH = b.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      return { ...box(b), option: b.dataset.option, sw: l.scrollWidth, cw: l.clientWidth, lh: l.offsetHeight, availH, font: parseFloat(b.style.fontSize) };
    }),
  };
}"""


def overlaps(a: dict, b: dict) -> bool:
    return a["left"] < b["right"] - 0.5 and b["left"] < a["right"] - 0.5 and a["top"] < b["bottom"] - 0.5 and b["top"] < a["bottom"] - 0.5


def inside(r: dict, vw: float, vh: float) -> bool:
    return r["top"] >= -0.5 and r["left"] >= -0.5 and r["bottom"] <= vh + 0.5 and r["right"] <= vw + 0.5


def assert_fits(page: Page, all_visible: bool = True, min_font: float = 14) -> dict:
    """畫面不捲動；HUD、方塊區、選擇區都在畫面裡、不重疊；選項按鈕夠大（≥ 44px），字不超出按鈕。

    all_visible：所有選項都看得到（選擇區裡不用捲動）；否則選擇區可以自己捲動，但方塊區一定整個看得到。
    剛答對／選錯的按鈕會放大或左右搖一下（transform，0.3 秒）：等動畫跑完才量，量的是按鈕本身的位置。
    """
    page.wait_for_function("() => [...document.querySelectorAll('#choices .choice')].every((b) => b.getAnimations().length === 0)", timeout=5000)
    m = page.evaluate(FIT_JS)
    vw, vh = m["vw"], m["vh"]
    assert m["scrollH"] <= vh and m["scrollW"] <= vw, f"page scrolls: {m['scrollW']}x{m['scrollH']} in {vw}x{vh}"
    assert m["scrolled"] == 0, "window.scrollTo moved the page"
    for name in ("hud", "board", "choices", "pause"):
        assert inside(m[name], vw, vh), f"{name} outside viewport: {m[name]}"
    assert m["board"]["top"] >= m["hud"]["bottom"] - 0.5, "board overlaps HUD"
    assert m["choices"]["top"] >= m["hud"]["bottom"] - 0.5, "choices overlap HUD"
    assert not overlaps(m["board"], m["choices"]), f"board overlaps choices: {m['board']} {m['choices']}"
    assert m["board"]["width"] >= 150 and m["board"]["height"] >= 150, f"board too small: {m['board']}"
    assert m["pause"]["height"] >= 40 - 0.5, "pause button < 40px"
    assert m["buttons"], "no choice buttons"
    scrolls = m["choicesScrollH"] > m["choicesClientH"] + 1
    if all_visible:
        assert not scrolls, f"choices need scrolling: {m['choicesScrollH']} > {m['choicesClientH']}"
    for b in m["buttons"]:
        assert b["height"] >= 44 - 0.5 and b["width"] >= 44 - 0.5, f"choice too small: {b}"
        assert b["left"] >= m["choices"]["left"] - 0.5 and b["right"] <= m["choices"]["right"] + 0.5, f"choice wider than the area: {b}"
        if all_visible:
            assert inside(b, vw, vh), f"choice outside viewport: {b}"
        assert b["sw"] <= b["cw"] + 1 and b["lh"] <= b["availH"] + 1, f"choice text overflows: {b}"
        assert b["font"] >= min_font, f"choice font too small: {b}"
    return m


BLOCK_FIT_JS = """() => [...document.querySelectorAll('.block:not(.flying) .block-text')].map((t) => {
  const inner = t.parentElement;
  const cs = getComputedStyle(inner);
  const availH = inner.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  return { text: t.textContent, sw: t.scrollWidth, cw: t.clientWidth, h: t.offsetHeight, availH, font: parseFloat(inner.style.fontSize),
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


def mobile_context(width: int, height: int) -> dict:
    return {"viewport": {"width": width, "height": height}, "is_mobile": True, "has_touch": True, "device_scale_factor": 3}


def accuracy(stats: dict) -> int:
    n = stats["correct"] + stats["missed"] + stats["wrong"]
    return round(100 * stats["correct"] / n) if n else 0


def saved_v3(page: Page) -> dict:
    """localStorage 的 zhuyinDrop.v3：兩個區和設定（sync 記的每個欄位的修改時間、還沒存進去的欄位拿掉）。"""
    data = json.loads(page.evaluate("localStorage.getItem('zhuyinDrop.v3')"))
    data.pop("sync", None)
    return data


def pending_in_storage(page: Page) -> list[str]:
    """localStorage 記著還沒存進 saved-state.json 的欄位。"""
    return json.loads(page.evaluate("localStorage.getItem('zhuyinDrop.v3')"))["sync"]["pending"]


def reload(page: Page) -> None:
    page.reload()
    page.wait_for_function("window.__zhuyinDrop")


# ---------------------------------------------------------------------------- 情境


def scenario_setup_screen(browser: Browser, base: str) -> None:
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=11")
    expect(page.locator("h1")).to_have_text("注音方塊雨")
    assert page.evaluate("document.documentElement.lang") == "zh-TW"
    # 兩個區預先填好的內容
    assert page.input_value("#zhuyin") == DEFAULT_ZHUYIN
    assert page.input_value("#options") == DEFAULT_OPTIONS
    expect(page.locator("#zhuyin-label")).to_have_text("掉方塊區（注音）")
    expect(page.locator("#options-label")).to_have_text("玩家選擇區（國字）")
    # 預覽：每組注音（一個音節）→ 答案（一個字）；干擾選項
    expect(page.locator("#group-chips .chip .chip-zhuyin")).to_have_text(DEFAULT_GROUPS)
    expect(page.locator("#group-chips .chip .chip-answers")).to_have_text(DEFAULT_ANSWERS)
    expect(page.locator("#option-chips .chip .chip-char")).to_have_text(DEFAULT_OPTION_LIST)
    expect(page.locator("#option-chips .chip-distractor .chip-char")).to_have_text(["大", "象", "汽"])
    expect(option_chip(page, "大").locator(".chip-note")).to_have_text("干擾選項")
    expect(option_chip(page, "你").locator(".reading")).to_have_text([f"ㄋㄧ{T3}"])
    expect(page.locator("#start")).to_be_enabled()
    expect(page.locator("#start-note")).to_have_text("共 8 組注音、11 個選項（3 個干擾選項）")
    for sel in ("#zhuyin-errors", "#zhuyin-warnings", "#options-errors", "#options-warnings"):
        expect(page.locator(sel)).to_be_hidden()
    # 預設設定；舊的「需要輸入聲調」「顯示注音提示」沒有了
    assert page.input_value("#fall-time") == "12"
    assert [page.get_attribute("#fall-time", a) for a in ("type", "min", "max", "step")] == ["range", "3", "30", "0.5"]
    expect(page.locator("#fall-time-value")).to_have_text("12 秒")
    expect(page.locator("#fall-time-note")).to_contain_text("每 6 秒出現一個方塊")
    assert page.input_value("#total") == "16"
    expect(page.locator("#total-note")).to_have_text("（自動）")
    assert page.is_checked('input[name="option-order"][value="shuffle"]') and page.is_checked("#sound")
    expect(page.locator("#require-tones, #show-hint, #chars")).to_have_count(0)
    body = page.inner_text("body")
    assert "需要輸入聲調" not in body and "顯示注音提示" not in body
    assert st(page)["screen"] == "setup"

    # 好幾個音節的詞、好幾個字的選項：預覽一樣每組注音 → 答案
    set_zhuyin(page, WORDS_ZHUYIN)
    set_options(page, WORDS_OPTIONS)
    expect(page.locator("#group-chips .chip .chip-zhuyin")).to_have_text(WORDS_GROUPS)
    expect(page.locator("#group-chips .chip .chip-answers")).to_have_text(["你好", "火車", "蘋果", "小貓"])
    expect(page.locator("#option-chips .chip .chip-char")).to_have_text(WORDS_OPTION_LIST)
    expect(page.locator("#option-chips .chip-distractor .chip-char")).to_have_text(["大象", "汽車"])
    expect(option_chip(page, "大象").locator(".chip-note")).to_have_text("干擾選項")
    expect(option_chip(page, "你好").locator(".reading")).to_have_text([f"ㄋㄧ{T3} ㄏㄠ{T3}"])
    expect(page.locator("#start")).to_be_enabled()
    expect(page.locator("#start-note")).to_have_text("共 4 組注音、6 個選項（2 個干擾選項）")
    for sel in ("#zhuyin-errors", "#zhuyin-warnings", "#options-errors", "#options-warnings"):
        expect(page.locator(sel)).to_be_hidden()
    assert page.input_value("#total") == "10"

    # 落下時間：方向鍵一次 0.5 秒；出現間隔是一半
    page.focus("#fall-time")
    page.keyboard.press("ArrowRight")
    expect(page.locator("#fall-time-value")).to_have_text("12.5 秒")
    expect(page.locator("#fall-time-note")).to_contain_text("每 6.25 秒出現一個方塊")
    assert st(page)["setup"]["settings"]["fallSeconds"] == 12.5
    set_fall(page, 3)
    expect(page.locator("#fall-time-value")).to_have_text("3 秒")
    expect(page.locator("#fall-time-note")).to_contain_text("每 1.5 秒出現一個方塊")
    set_fall(page, 30)
    expect(page.locator("#fall-time-value")).to_have_text("30 秒")
    assert st(page)["setup"]["settings"]["fallSeconds"] == 30

    # 掉方塊區的紅字：一個音節兩個聲調
    set_zhuyin(page, f"ㄒㄧㄠ{T3} ㄇㄠ，ㄏㄤ{T2}{T4}")
    expect(page.locator("#zhuyin-errors li")).to_have_text([f"「ㄏㄤ{T2}{T4}」：「ㄏㄤ{T2}{T4}」有兩個聲調，一個音節只能有一個聲調"])
    assert color(page, "#zhuyin-errors") == "rgb(214, 40, 57)", color(page, "#zhuyin-errors")
    expect(page.locator("#start")).to_be_disabled()
    expect(page.locator("#start-note")).to_have_text("請先修正紅色的地方")
    # 對不到任何選項：紅字，建議加國字或用「注音=國字」，舉注音表裡的字當例子
    set_zhuyin(page, f"ㄒㄧㄠ{T3} ㄇㄠ，ㄉㄚ{T4} ㄕㄢ")
    errors = page.locator("#zhuyin-errors li")
    expect(errors).to_have_count(1)
    expect(errors).to_contain_text(f"「ㄉㄚ{T4} ㄕㄢ」沒有對應的選項：請在玩家選擇區加上它的國字，或寫成「ㄉㄚ{T4} ㄕㄢ=國字」指定")
    expect(errors).to_contain_text(f"讀「ㄉㄚ{T4}」的字：")
    expect(errors).to_contain_text("讀「ㄕㄢ」的字：")
    assert re.search(r"讀「ㄕㄢ」的字：[^；]*山", errors.inner_text()), errors.inner_text()
    expect(page.locator("#group-chips .chip-missing .answer")).to_have_text("？")
    expect(page.locator("#start")).to_be_disabled()
    # 注音=國字：國字不在選擇區時自動加進去（黃字），答案標「指定」
    set_zhuyin(page, f"ㄒㄧㄠ{T3} ㄇㄠ，ㄉㄚ{T4} ㄕㄢ=大山")
    expect(page.locator("#zhuyin-errors")).to_be_hidden()
    expect(page.locator("#options-warnings li")).to_have_text([f"「大山」不在玩家選擇區，已經自動加進選項（ㄉㄚ{T4} ㄕㄢ=大山）"])
    assert color(page, "#options-warnings") == "rgb(122, 82, 0)", color(page, "#options-warnings")
    expect(option_chip(page, "大山").locator(".chip-note")).to_have_text("自動加入")
    expect(group_chip(page, f"ㄉㄚ{T4} ㄕㄢ").locator(".answer .chip-note")).to_have_text("指定")
    expect(page.locator("#start")).to_be_enabled()
    assert st(page)["setup"]["optionList"][-1] == {"text": "大山", "distractor": False, "auto": True, "answers": [f"ㄉㄚ{T4} ㄕㄢ"]}
    # 注音表不同意的配對照樣用（黃字）；注音和國字寫反是紅字
    set_zhuyin(page, "ㄛ=噢")
    expect(page.locator("#zhuyin-warnings li")).to_have_text(["「ㄛ=噢」：注音表裡「噢」不讀「ㄛ」，還是會照你指定的配對"])
    # 音節的黃字：整組只有那一個音節時不重複寫兩次
    set_zhuyin(page, f"ㄐㄚ=家，ㄐㄚ ㄏㄠ{T3}=家好")
    expect(page.locator("#zhuyin-warnings li").first).to_have_text("「ㄐㄚ」：「ㄐ」後面通常要接「ㄧ」或「ㄩ」")
    expect(page.locator("#zhuyin-warnings li").filter(has_text=f"「ㄐㄚ ㄏㄠ{T3}=家好」：「ㄐㄚ」：「ㄐ」後面通常要接")).to_have_count(1)
    set_zhuyin(page, f"火車=ㄏㄨㄛ{T3} ㄔㄜ")
    expect(page.locator("#zhuyin-errors li")).to_have_text([f"「火車=ㄏㄨㄛ{T3} ㄔㄜ」：注音要寫在「=」前面、國字寫在後面（ㄏㄨㄛ{T3} ㄔㄜ=火車）"])
    # 同音字：都算對，黃字列出來
    set_zhuyin(page, f"ㄒㄧㄥ{T2}")
    set_options(page, "行，形，你")
    expect(group_chip(page, f"ㄒㄧㄥ{T2}").locator(".answer")).to_have_text(["行", "形"])
    expect(page.locator("#zhuyin-warnings li")).to_have_text([f"「ㄒㄧㄥ{T2}」對到好幾個選項：行、形；選哪一個都算對"])
    expect(page.locator("#start-note")).to_have_text("共 1 組注音、3 個選項（1 個干擾選項）")
    # 一聲的音節沒有空格、和後面的音節連成一個（ㄔㄨㄢˊ 是 船）：拆開對得上 吃完，黃字提醒加空格或 ˉ
    set_zhuyin(page, f"ㄔㄨㄢ{T2}")
    set_options(page, "吃完，船")
    expect(group_chip(page, f"ㄔㄨㄢ{T2}").locator(".answer")).to_have_text(["船"])
    expect(page.locator("#zhuyin-warnings li")).to_have_text([f"「ㄔㄨㄢ{T2}」現在當成一個音節；如果是「ㄔ ㄨㄢ{T2}」（吃完），一聲的音節後面請加空格或「{T1}」"])
    set_zhuyin(page, f"ㄔ{T1}ㄨㄢ{T2}")
    expect(group_chip(page, f"ㄔ ㄨㄢ{T2}").locator(".answer")).to_have_text(["吃完"])
    expect(page.locator("#zhuyin-warnings")).to_be_hidden()
    # 詞裡的輕聲（課本寫法）：媽 只有 ㄇㄚ，ㄇㄚ ˙ㄇㄚ 照樣對到 媽媽
    set_zhuyin(page, f"ㄅㄚ{T4} {T0}ㄅㄚ，ㄇㄚ {T0}ㄇㄚ，ㄒㄧㄝ{T4} {T0}ㄒㄧㄝ")
    set_options(page, "爸爸，媽媽，謝謝")
    expect(page.locator("#group-chips .chip .chip-answers")).to_have_text(["爸爸", "媽媽", "謝謝"])
    for sel in ("#zhuyin-errors", "#zhuyin-warnings", "#options-errors", "#options-warnings"):
        expect(page.locator(sel)).to_be_hidden()
    expect(page.locator("#start")).to_be_enabled()
    # 少了答案時，輕聲音節的例子也舉 媽（不是只有 嗎、嘛）
    set_options(page, "爸爸，謝謝")
    expect(page.locator("#zhuyin-errors li")).to_have_count(1)
    assert re.search(r"讀「˙ㄇㄚ」（輕聲，「ㄇㄚ」的任何聲調都算）的字：[^；]*媽", text(page, "#zhuyin-errors li")), text(page, "#zhuyin-errors li")
    set_zhuyin(page, f"ㄒㄧㄥ{T2}")
    # 玩家選擇區的紅字：不是國字、中間有空格、超過 40 個
    set_options(page, "行，abc，你 好")
    expect(page.locator("#options-errors li")).to_have_text([
        "「abc」：有不是國字的字元：「a」「b」「c」；選項只能寫國字",
        "「你 好」：中間有空格；一組只能寫國字，要分成好幾組請用逗號（，）分開",
    ])
    expect(page.locator("#start")).to_be_disabled()
    set_options(page, "，".join(MANY_CHARS) + "，行")
    expect(page.locator("#options-errors li")).to_have_text(["選項最多 40 個，現在有 41 個"])
    set_options(page, "，".join(MANY_CHARS[:39]) + "，行")
    expect(page.locator("#options-errors")).to_be_hidden()
    expect(page.locator("#option-chips .chip")).to_have_count(40)
    # 注音表裡沒有的字：只能用「注音=國字」配對（黃字）
    set_options(page, f"行，{RARE}")
    expect(page.locator("#options-warnings li")).to_have_text([f"「{RARE}」不在注音表裡，只能用「注音={RARE}」配對"])
    expect(page.locator("#start")).to_be_enabled()
    set_zhuyin(page, "")
    expect(page.locator("#start")).to_be_disabled()
    expect(page.locator("#start-note")).to_have_text("請在掉方塊區輸入至少一組注音")

    # 方塊總數：自動 = max(10, 注音組數×2)，可以改，也可以改回自動
    set_zhuyin(page, f"ㄧ，ㄦ{T4}，ㄙㄢ，ㄙ{T4}，ㄨ{T3}，ㄌㄧㄡ{T4}，ㄑㄧ")
    set_options(page, "一二三四五六七")
    expect(page.locator("#zhuyin-errors li")).to_have_count(7)  # 「一二三四五六七」是一個選項（7 個字）
    set_options(page, "一，二，三，四，五，六，七")
    expect(page.locator("#zhuyin-errors")).to_be_hidden()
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

    # 畫面鍵盤（打掉方塊區的注音）：插入在游標位置，最下面一排 = 空格 ， ⌫
    expect(page.locator("#setup-keyboard")).to_be_hidden()
    page.check("#osk-toggle")
    expect(page.locator("#setup-keyboard")).to_be_visible()
    assert page.get_attribute("#zhuyin", "inputmode") == "none"
    assert page.get_attribute("#options", "inputmode") is None
    expect(page.locator("#setup-keyboard .key")).to_have_count(45)
    extra = page.locator("#setup-keyboard .key-row-extra .key .key-main").all_inner_texts()
    assert extra == ["=", "空格", "，", "⌫"], extra
    set_zhuyin(page, "ㄇㄠ")
    page.evaluate("() => document.getElementById('zhuyin').setSelectionRange(2, 2)")
    osk = lambda sel: page.locator(f"#setup-keyboard {sel}").click()  # noqa: E731
    osk('button[aria-label="逗號（分開每一組）"]')
    for sym in ("ㄍ", "ㄡ", T3):
        osk(f'button[data-symbol="{sym}"]')
    osk('button[aria-label="空格（分開音節）"]')
    osk('button[data-symbol="ㄋ"]')
    osk('button[data-action="backspace"]')
    osk('button[aria-label="等號（指定國字）"]')
    assert page.input_value("#zhuyin") == f"ㄇㄠ，ㄍㄡ{T3} =", page.input_value("#zhuyin")
    expect(page.locator("#zhuyin-errors li").first).to_have_text(f"「ㄍㄡ{T3} =」：「=」後面沒有國字")
    page.uncheck("#osk-toggle")
    expect(page.locator("#setup-keyboard")).to_be_hidden()
    assert page.get_attribute("#zhuyin", "inputmode") is None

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

    # localStorage：重新整理後還在
    set_zhuyin(page, "ㄇㄠ，ㄛ=噢")
    set_options(page, "貓，狗")
    set_fall(page, 7.5)
    page.check('input[name="option-order"][value="fixed"]')
    page.uncheck("#sound")
    page.fill("#total", "7")
    reload(page)
    assert page.input_value("#zhuyin") == "ㄇㄠ，ㄛ=噢" and page.input_value("#options") == "貓，狗"
    assert page.input_value("#fall-time") == "7.5"
    expect(page.locator("#fall-time-value")).to_have_text("7.5 秒")
    assert page.is_checked('input[name="option-order"][value="fixed"]') and not page.is_checked("#sound")
    assert page.input_value("#total") == "7"
    assert saved_v3(page) == {
        "zhuyin": "ㄇㄠ，ㄛ=噢",
        "options": "貓，狗",
        "settings": {"fallSeconds": 7.5, "totalBlocks": 7, "sound": False, "optionOrder": "fixed"},
    }, saved_v3(page)
    shot(page, "setup-desktop")
    guard.verify(page)
    page.context.close()


def scenario_storage_migration(browser: Browser, base: str) -> None:
    """舊版（v2 國字方塊版、v1 詞語版）的設定搬過來；內容用新的預設值；壞掉的資料不會讓畫面壞掉。"""
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1")
    v2 = {"chars": "大山", "disabled": {"大": [f"ㄉㄚ{T4}"]}, "settings": {"speed": "fast", "totalBlocks": 9, "requireTones": False, "showHint": True, "sound": False}}
    page.evaluate("(v2) => { localStorage.clear(); localStorage.setItem('zhuyinDrop.v2', JSON.stringify(v2)); }", v2)
    reload(page)
    assert page.input_value("#zhuyin") == DEFAULT_ZHUYIN and page.input_value("#options") == DEFAULT_OPTIONS
    assert page.input_value("#fall-time") == "5" and page.input_value("#total") == "9" and not page.is_checked("#sound")
    expect(page.locator("#fall-time-value")).to_have_text("5 秒")
    assert page.is_checked('input[name="option-order"][value="shuffle"]')
    assert st(page)["setup"]["migrated"] is True
    assert saved_v3(page) == {"zhuyin": DEFAULT_ZHUYIN, "options": DEFAULT_OPTIONS, "settings": {"fallSeconds": 5, "totalBlocks": 9, "sound": False, "optionOrder": "shuffle"}}
    assert json.loads(page.evaluate("localStorage.getItem('zhuyinDrop.v2')")) == v2, "old data is left alone"
    expect(page.locator("#start")).to_be_enabled()
    # v1（詞語版）：一樣只搬設定
    page.evaluate("() => { localStorage.clear(); localStorage.setItem('zhuyinDrop.v1', JSON.stringify({ words: 'ㄇㄠ, 蘋果=ㄆㄧㄥˊ ㄍㄨㄛˇ', settings: { speed: 'medium', sound: true } })); }")
    reload(page)
    assert page.input_value("#fall-time") == "8" and page.input_value("#zhuyin") == DEFAULT_ZHUYIN and page.is_checked("#sound")
    assert page.input_value("#total") == "16"
    # 有 v3 時不看舊版
    page.evaluate("() => { localStorage.setItem('zhuyinDrop.v3', JSON.stringify({ zhuyin: 'ㄇㄠ', options: '貓', settings: { fallSeconds: 20 } })); }")
    reload(page)
    assert page.input_value("#zhuyin") == "ㄇㄠ" and page.input_value("#fall-time") == "20"
    assert st(page)["setup"]["migrated"] is False
    # v3 存的兩個區都是以前的預設內容（都沒改過）：兩區一起換成現在的預設內容，存起來
    put_v3 = "(v3) => { localStorage.clear(); localStorage.setItem('zhuyinDrop.v3', JSON.stringify(v3)); }"
    page.evaluate(put_v3, {"zhuyin": WORDS_ZHUYIN, "options": WORDS_OPTIONS, "settings": {"fallSeconds": 20}})
    reload(page)
    assert page.input_value("#zhuyin") == DEFAULT_ZHUYIN and page.input_value("#options") == DEFAULT_OPTIONS
    assert page.input_value("#fall-time") == "20" and st(page)["setup"]["migrated"] is False
    expect(page.locator("#start")).to_be_enabled()
    assert saved_v3(page) == {"zhuyin": DEFAULT_ZHUYIN, "options": DEFAULT_OPTIONS, "settings": {"fallSeconds": 20, "totalBlocks": None, "sound": True, "optionOrder": "shuffle"}}
    # 只有一區是以前的預設內容（另一區改過）：兩區都照原樣，也不會改寫存的資料
    for zhuyin, options in (("ㄇㄠ", WORDS_OPTIONS), (WORDS_ZHUYIN, "貓")):
        page.evaluate(put_v3, {"zhuyin": zhuyin, "options": options, "settings": {}})
        reload(page)
        assert page.input_value("#zhuyin") == zhuyin and page.input_value("#options") == options, (zhuyin, options)
        assert (saved_v3(page)["zhuyin"], saved_v3(page)["options"]) == (zhuyin, options)
    page.evaluate(put_v3, {"zhuyin": f"{WORDS_ZHUYIN}，ㄇㄠ", "options": f"{WORDS_OPTIONS}，貓", "settings": {}})
    reload(page)
    assert page.input_value("#zhuyin") == f"{WORDS_ZHUYIN}，ㄇㄠ" and page.input_value("#options") == f"{WORDS_OPTIONS}，貓"
    # 壞掉的資料：用預設值，照樣可以開始
    for bad in ("{oops", "[1,2]", json.dumps({"zhuyin": 3, "options": [1], "settings": {"fallSeconds": "x", "optionOrder": 7, "totalBlocks": "many"}})):
        page.evaluate("(bad) => { localStorage.clear(); localStorage.setItem('zhuyinDrop.v3', bad); localStorage.setItem('zhuyinDrop.v2', '{also bad'); localStorage.setItem('zhuyinDrop.v1', '[]'); }", bad)
        reload(page)
        assert page.input_value("#zhuyin") == DEFAULT_ZHUYIN and page.input_value("#options") == DEFAULT_OPTIONS, bad
        assert page.input_value("#fall-time") == "12" and page.input_value("#total") == "16", bad
        expect(page.locator("#start")).to_be_enabled()
    start(page)
    guard.verify(page)
    page.context.close()


def scenario_gameplay_desktop(browser: Browser, base: str) -> None:
    timescale = 3
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=5&timescale={timescale}")
    options = ["山", "水", "火", "木"]
    s = setup_game(page, f"ㄕㄢ，ㄕㄨㄟ{T3}，ㄏㄨㄛ{T3}", "，".join(options), total=4)
    g = s["game"]
    assert s["loops"] == 1 and g["phase"] == "playing"
    assert g["timing"] == {"fallMs": 12000, "spawnMs": 6000}, g["timing"]
    assert len(g["blocks"]) == 1 and g["stats"]["spawned"] == 1 and g["stats"]["remaining"] == 4, g["stats"]
    for hud, value in (("#hud-remaining", "4"), ("#hud-correct", "0"), ("#hud-missed", "0"), ("#hud-wrong", "0")):
        expect(page.locator(hud)).to_have_text(value)
    expect(page.locator(".hud .hud-label")).to_have_text(["剩餘", "答對", "漏掉", "選錯"])
    expect(page.locator("#pause-btn")).to_have_text("暫停")
    # 沒有遊戲畫面的注音鍵盤和目前輸入了
    expect(page.locator("#game-keyboard, #buffer-box, #game-screen .keyboard")).to_have_count(0)
    # 方塊上是注音；選擇區是國字按鈕（固定順序），桌機上前 10 個有數字鍵提示
    first = g["blocks"][0]
    expect(page.locator(f'.block[data-id="{first["id"]}"] .block-text')).to_have_text(first["zhuyin"])
    expect(page.locator(f'.block[data-id="{first["id"]}"]')).to_have_attribute("aria-label", first["zhuyin"])
    assert g["options"] == options
    expect(page.locator("#choices .choice .choice-text")).to_have_text(options)
    expect(page.locator("#choices .choice .choice-key")).to_have_text(["1", "2", "3", "4"])
    assert page.eval_on_selector("#choices .choice-key", "(el) => getComputedStyle(el).display") != "none"
    expect(choice(page, "山")).to_have_attribute("title", "數字鍵 1")
    assert_fits(page)
    assert_blocks_fit(page)

    # 點對的選項：方塊立刻飛走、按鈕閃綠色
    target = fresh_falling(page)
    answer = target["accepts"][0]
    press_choice(page, answer)
    s = st(page)
    assert s["game"]["stats"]["correct"] == 1, s["game"]["stats"]
    assert all(b["id"] != target["id"] for b in s["game"]["blocks"]), "flown block must leave game logic at once"
    expect(page.locator(f'.block.flying[data-id="{target["id"]}"]')).to_have_count(1)
    expect(choice(page, answer)).to_have_class(re.compile(r"\bcorrect\b"))
    expect(page.locator(f'.block[data-id="{target["id"]}"]')).to_have_count(0, timeout=2000)
    expect(page.locator("#hud-correct")).to_have_text("1")
    expect(choice(page, answer)).not_to_have_class(re.compile(r"\bcorrect\b"), timeout=2000)

    # 點錯（干擾選項）：按鈕變紅、搖一下，選錯 +1，方塊不受影響
    fresh_falling(page)
    before = len(falling(st(page)))
    press_choice(page, "木")
    s = st(page)
    assert s["game"]["stats"]["wrong"] == 1 and len(falling(s)) == before, s["game"]["stats"]
    expect(choice(page, "木")).to_have_class(re.compile(r"\bwrong\b"))
    assert color(page, '#choices button[data-option="木"]') == "rgb(214, 40, 57)"
    expect(page.locator("#hud-wrong")).to_have_text("1")

    # 數字鍵：第 n 個選項；超過選項數的數字鍵不算；按住不放（連發）只算一次
    target = fresh_falling(page)
    page.keyboard.press(DIGIT[options.index(target["accepts"][0])])
    s = st(page)
    assert s["game"]["stats"]["correct"] == 2 and all(b["id"] != target["id"] for b in s["game"]["blocks"]), s["game"]["stats"]
    page.keyboard.press("Digit9")
    page.keyboard.press("KeyA")
    assert st(page)["game"]["stats"]["wrong"] == 1
    page.keyboard.down("Digit4")
    page.keyboard.down("Digit4")
    page.keyboard.up("Digit4")
    assert st(page)["game"]["stats"]["wrong"] == 2, st(page)["game"]["stats"]
    # 輔助科技送的 click（沒有 pointerdown）也算
    page.eval_on_selector('#choices button[data-option="木"]', "(el) => el.click()")
    assert st(page)["game"]["stats"]["wrong"] == 3

    # 暫停：Esc、P、Shift+P、按鈕；暫停時時間不走、數字鍵不算
    page.keyboard.press("Escape")
    s = st(page)
    assert s["overlay"] == "pause" and s["game"]["phase"] == "paused" and s["loops"] == 0
    expect(page.locator("#pause-overlay")).to_be_visible()
    expect(page.locator("#pause-btn")).to_have_text("繼續")
    t = s["game"]["time"]
    page.wait_for_timeout(400)
    assert st(page)["game"]["time"] == t, "time must not advance while paused"
    page.keyboard.press("Digit4")
    assert st(page)["game"]["stats"]["wrong"] == 3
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
    stats = s["game"]["stats"]
    assert s["overlay"] == "win", stats
    assert s["loops"] == 0, "loop must stop after the game ends"
    assert (stats["correct"], stats["missed"], stats["wrong"]) == (2, 2, 3), stats
    expect(page.locator("#end-overlay")).to_be_visible()
    expect(page.locator("#end-title")).to_have_text("你贏了！")
    expect(page.locator("#end-overlay dt")).to_have_text(["答對", "漏掉", "選錯", "正確率"])
    expect(page.locator("#end-overlay dd")).to_have_text(["2", "2", "3", f"{accuracy(stats)}%"])
    assert accuracy(stats) == 29  # 2 ÷ (2 + 2 + 3)
    expect(page.locator("#pause-btn")).to_be_disabled()
    expect(page.locator(".block.locked")).to_have_count(2)
    grey = page.eval_on_selector(".block.locked .block-inner", "(el) => getComputedStyle(el).backgroundColor")
    assert grey == "rgb(142, 152, 164)", grey
    shot(page, "win-desktop")

    # 再玩一次：完全重來（同樣的內容與設定），只有一個 rAF 迴圈
    page.wait_for_function("() => window.__zhuyinDrop.getState().endGuard && !window.__zhuyinDrop.getState().endGuard.clicks")
    page.click("#again-btn")
    s = wait_state(page, "s.overlay === 'none' && g.phase === 'playing'")
    g = s["game"]
    assert (g["stats"]["correct"], g["stats"]["missed"], g["stats"]["wrong"], g["stats"]["spawned"], g["stats"]["total"]) == (0, 0, 0, 1, 4)
    assert s["loops"] == 1 and s["view"]["timers"] == 0 and s["uiTimers"] == 0 and s["choices"]["timers"] == 0, s
    expect(page.locator("#board .block")).to_have_count(1)
    expect(page.locator("#choices .choice")).to_have_count(4)
    expect(page.locator("#end-overlay")).to_be_hidden()
    expect(page.locator("#hud-wrong")).to_have_text("0")
    rate_check(page, timescale)
    # 連續重來幾次（暫停 → 回到設定 → 開始）也不會留下重複的迴圈
    for _ in range(3):
        page.keyboard.press("Escape")
        page.click("#pause-setup-btn")
        s = st(page)
        assert s["screen"] == "setup" and s["game"] is None and s["loops"] == 0
        expect(page.locator("#setup-screen")).to_be_visible()
        expect(page.locator("#choices .choice")).to_have_count(0)
        assert page.input_value("#options") == "，".join(options)
        start(page)
        page.click("#pause-btn")
        page.click("#resume-btn")
    s = st(page)
    assert s["loops"] == 1, s["loops"]
    expect(page.locator("#board .block")).to_have_count(len(s["game"]["blocks"]))
    rate_check(page, timescale)
    guard.verify(page)
    page.context.close()


def scenario_lowest_and_homophones(browser: Browser, base: str) -> None:
    """同一個選項對到好幾個落下中的方塊：最靠近落地的飛走；同音字都算對；鎖住的方塊永遠對不到。"""
    page, guard = new_page(browser, base, viewport={"width": 1024, "height": 768})
    page.goto(f"{base}/?test=1&seed=3&timescale=4")
    setup_game(page, f"ㄒㄧㄥ{T2}，ㄏㄤ{T2}", "行，形，航", total=2, fall=12)
    s = st(page)
    assert {g["zhuyin"]: g["matches"] for g in s["setup"]["groups"]} == {f"ㄒㄧㄥ{T2}": ["行", "形"], f"ㄏㄤ{T2}": ["行", "航"]}
    s = wait_state(page, "g.blocks.filter((b) => b.state === 'falling').length === 2", timeout=10000)
    low, high = sorted(falling(s), key=lambda b: -b["y"])
    # 「行」兩個方塊都對：飛走的是比較低的那個
    press_choice(page, "行")
    s = st(page)
    assert [b["id"] for b in falling(s)] == [high["id"]], (low, high, falling(s))
    # 剩下的方塊只對到它自己的同音字：另一組的同音字算選錯
    other = "航" if high["zhuyin"] == f"ㄒㄧㄥ{T2}" else "形"
    press_choice(page, other)
    assert st(page)["game"]["stats"]["wrong"] == 1
    # 等它落地鎖住：鎖住的方塊永遠對不到
    s = wait_state(page, "s.overlay === 'win'", timeout=15000)
    assert s["game"]["stats"]["missed"] == 1
    page.click("#end-setup-btn")
    # 第一個方塊鎖住、第二個（另一組注音）還在落下：選鎖住那個的答案算選錯，它還是鎖著
    setup_game(page, f"ㄒㄧㄥ{T2}，ㄇㄠ", "行，形，貓", total=2, fall=12)
    s = wait_state(page, "g.blocks.some((b) => b.state === 'locked') && g.blocks.some((b) => b.state === 'falling')", timeout=10000)
    locked = next(b for b in s["game"]["blocks"] if b["state"] == "locked")
    live = falling(s)[0]
    assert not set(locked["accepts"]) & set(live["accepts"]), (locked, live)
    press_choice(page, locked["accepts"][0])
    s = st(page)
    assert (s["game"]["stats"]["correct"], s["game"]["stats"]["wrong"]) == (0, 1), s["game"]["stats"]
    assert [b["state"] for b in s["game"]["blocks"] if b["id"] == locked["id"]] == ["locked"]
    press_choice(page, live["accepts"][0])
    s = wait_state(page, "s.overlay === 'win'")
    assert (s["game"]["stats"]["correct"], s["game"]["stats"]["wrong"], s["game"]["stats"]["missed"]) == (1, 1, 1), s["game"]["stats"]
    guard.verify(page)
    page.context.close()


def scenario_option_order(browser: Browser, base: str) -> None:
    """選項順序：固定 = 玩家選擇區的順序；每局打亂 = 每一局（包括再玩一次）重新打亂，畫面上的按鈕照同樣的順序。"""
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=7")
    s = setup_game(page, WORDS_ZHUYIN, WORDS_OPTIONS, total=1, order="fixed")
    assert s["game"]["options"] == WORDS_OPTION_LIST
    expect(page.locator("#choices .choice-text")).to_have_text(WORDS_OPTION_LIST)
    page.keyboard.press("Escape")
    page.click("#pause-setup-btn")
    page.check('input[name="option-order"][value="shuffle"]')
    orders = []
    start(page)
    for _ in range(4):
        s = st(page)
        order = s["game"]["options"]
        assert sorted(order) == sorted(WORDS_OPTION_LIST), order
        expect(page.locator("#choices .choice-text")).to_have_text(order)
        orders.append(tuple(order))
        # 數字鍵跟著畫面上的順序
        answer = s["game"]["blocks"][0]["accepts"][0]
        page.keyboard.press(DIGIT[order.index(answer)])
        wait_state(page, "s.overlay === 'win'")
        page.wait_for_function("() => window.__zhuyinDrop.getState().endGuard && !window.__zhuyinDrop.getState().endGuard.keys", timeout=5000)
        page.keyboard.press("Enter")  # 再玩一次
        wait_state(page, "s.overlay === 'none' && g.phase === 'playing'")
    assert any(o != tuple(WORDS_OPTION_LIST) for o in orders), orders
    guard.verify(page)
    page.context.close()


def scenario_ime_composition(browser: Browser, base: str) -> None:
    """用注音輸入法打國字：組字中的注音不會閃紅字、預覽不會跳、也不會存起來；選好字才更新。"""
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1")
    set_zhuyin(page, f"ㄋㄧ{T3} ㄏㄠ{T3}")
    set_options(page, "你好")
    page.focus("#options")
    page.evaluate("() => { const t = document.getElementById('options'); t.setSelectionRange(t.value.length, t.value.length); }")
    top_js = "() => document.getElementById('option-chips').getBoundingClientRect().top + window.scrollY"
    top = page.evaluate(top_js)
    cdp = page.context.new_cdp_session(page)
    for comp in ("ㄊ", "ㄊㄚ"):
        cdp.send("Input.imeSetComposition", {"text": comp, "selectionStart": len(comp), "selectionEnd": len(comp)})
        assert page.input_value("#options") == f"你好{comp}", page.input_value("#options")
        expect(page.locator("#options-errors")).to_be_hidden()
        assert page.evaluate(top_js) == top, "chips moved while composing"
        assert saved_v3(page)["options"] == "你好"
    cdp.send("Input.insertText", {"text": "他"})
    expect(page.locator("#option-chips .chip-char")).to_have_text(["你好他"])
    expect(page.locator("#options-errors")).to_be_hidden()
    assert saved_v3(page)["options"] == "你好他"
    # 不是用輸入法打的注音（例如貼上）照樣馬上變紅字
    set_options(page, "你好ㄊㄚ")
    expect(page.locator("#options-errors")).to_contain_text("注音請寫在「掉方塊區」")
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
    page.goto(f"{base}/?test=1&seed=2&timescale=6")
    setup_game(page, "ㄇㄠ", "貓，狗", total=30, fall=3)
    assert st(page)["game"]["timing"] == {"fallMs": 3000, "spawnMs": 1500}
    # 每一欄都疊到 5 個之後，新方塊從方塊區上面滑進來（畫面上看得到、還沒鎖住），不是一出現就鎖住
    sliding = page.wait_for_function(SLIDING_JS, polling="raf", timeout=30000).json_value()
    assert sliding["heights"] == [5, 5, 5, 5], sliding
    assert sliding["top"] < sliding["boardTop"] < sliding["bottom"], f"block should be partly above the board: {sliding}"
    s = wait_state(page, "s.overlay === 'win' || s.overlay === 'lose'", timeout=20000)
    assert s["overlay"] == "lose", s["overlay"]
    assert sorted(s["game"]["heights"]) == [5, 5, 5, 6], s["game"]["heights"]
    assert s["game"]["stats"]["spawned"] < 30
    expect(page.locator("#end-title")).to_have_text("方塊堆滿了，再試一次！")
    expect(page.locator("#end-overlay dd")).to_have_text(["0", str(s["game"]["stats"]["missed"]), "0", "0%"])
    shot(page, "lose-desktop")
    page.click("#end-setup-btn")
    s = st(page)
    assert s["screen"] == "setup" and s["game"] is None and s["loops"] == 0
    expect(page.locator("#board .block")).to_have_count(0)
    guard.verify(page)
    page.context.close()


def sync_state(page: Page) -> dict:
    return st(page)["sync"]


def blur(page: Page) -> None:
    page.evaluate("document.activeElement && document.activeElement.blur()")


def wait_synced(page: Page) -> dict:
    """等所有修改都存到 server.py（沒有還沒送的修改、沒有送到一半的 PUT）。"""
    page.wait_for_function(
        "() => { const s = window.__zhuyinDrop.getState().sync; return s.mode === 'server' && !s.dirty && !s.saving; }",
        timeout=10000,
    )
    return sync_state(page)


def setup_values(page: Page) -> dict:
    return {
        "zhuyin": page.input_value("#zhuyin"),
        "options": page.input_value("#options"),
        "fall": page.input_value("#fall-time"),
        "total": page.input_value("#total"),
        "order": page.eval_on_selector('input[name="option-order"]:checked', "(el) => el.value"),
        "sound": page.is_checked("#sound"),
    }


ISO_TIME = r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z"


def read_state_file(path: Path) -> dict:
    """saved-state.json 的 version、兩個區和設定（updatedAt 和每個欄位的修改時間 changedAt 檢查格式後拿掉）。"""
    data = json.loads(path.read_text(encoding="utf-8"))
    assert re.fullmatch(ISO_TIME, data.pop("updatedAt")), data
    changed = data.pop("changedAt")
    assert sorted(changed) == sorted(["zhuyin", "options", "fallSeconds", "totalBlocks", "sound", "optionOrder"]), changed
    assert all(re.fullmatch(ISO_TIME, t) for t in changed.values()), changed
    return data


def win_short_game(page: Page) -> None:
    """玩一局兩個方塊的遊戲，兩個都答對 → 你贏了。"""
    setup_game(page, "ㄇㄠ", "貓，狗", total=2)
    for _ in range(2):
        fresh_falling(page)
        press_choice(page, "貓")
    s = wait_state(page, "s.overlay === 'win'")
    assert s["game"]["stats"]["correct"] == 2, s["game"]["stats"]
    expect(page.locator("#end-title")).to_have_text("你贏了！")
    # 結束畫面剛出現時的防誤觸過了，「回到設定」才按得到
    page.wait_for_function("() => !window.__zhuyinDrop.getState().endGuard.clicks")
    page.click("#end-setup-btn")
    expect(page.locator("#setup-screen")).to_be_visible()


def scenario_sync_two_browsers(browser: Browser, base: str) -> None:
    """兩個瀏覽器（兩個 browser context，各自的 localStorage）用 server.py 的 saved-state.json 共用兩個區和設定。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            a, guard_a = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            a.goto(f"{srv.base}/?test=1&seed=3&timescale=6")
            expect(a.locator("#sync-note")).to_have_text(SYNC_SHARED)
            assert sync_state(a)["mode"] == "server"
            assert not state_file.exists(), "預設內容不用存"
            # A 改兩個區和所有設定 → 存到遊戲資料夾
            set_zhuyin(a, "ㄇㄠ，ㄍㄡˇ")
            set_options(a, "貓，狗，魚")
            set_fall(a, 7.5)
            a.check('input[name="option-order"][value="fixed"]')
            a.uncheck("#sound")
            a.fill("#total", "7")
            blur(a)
            wait_synced(a)
            expect(a.locator("#sync-note")).to_have_text(SYNC_SHARED)
            mine = {"zhuyin": "ㄇㄠ，ㄍㄡˇ", "options": "貓，狗，魚", "settings": {"fallSeconds": 7.5, "totalBlocks": 7, "sound": False, "optionOrder": "fixed"}}
            assert read_state_file(state_file) == {"version": 2, **mine}
            if os.name == "posix":
                assert stat.S_IMODE(state_file.stat().st_mode) == 0o600
            assert {p.name for p in Path(tmp).iterdir()} <= {"saved-state.json", "saved-state-backups"}, "no temp files left"
            assert not list(Path(tmp).rglob("*.tmp")), "no temp files left"
            values_a = setup_values(a)
            assert values_a == {"zhuyin": mine["zhuyin"], "options": mine["options"], "fall": "7.5", "total": "7", "order": "fixed", "sound": False}

            # B（另一個瀏覽器，localStorage 是空的）打開就是 A 的內容
            b, guard_b = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            b.goto(f"{srv.base}/?test=1&seed=4&timescale=6")
            expect(b.locator("#sync-note")).to_have_text(SYNC_SHARED)
            expect(b.locator("#zhuyin")).to_have_value(mine["zhuyin"])
            assert setup_values(b) == values_a
            assert saved_v3(b) == mine, "B 也存在自己的 localStorage"
            expect(b.locator("#group-chips .chip .chip-zhuyin")).to_have_text(["ㄇㄠ", f"ㄍㄡ{T3}"])
            b.locator("#sync-note").scroll_into_view_if_needed()
            shot(b, "setup-sync-shared")

            # B 改了 → A 切回來（focus）時拿到；A 的游標所在的區也換（游標留在那裡）
            set_zhuyin(b, "ㄧ，ㄦ")
            set_options(b, "一，二，三")
            set_fall(b, 20)
            b.check('input[name="option-order"][value="shuffle"]')
            b.check("#sound")
            b.click("#total-auto")
            blur(b)
            wait_synced(b)
            theirs = {"zhuyin": "ㄧ，ㄦ", "options": "一，二，三", "settings": {"fallSeconds": 20, "totalBlocks": None, "sound": True, "optionOrder": "shuffle"}}
            assert read_state_file(state_file) == {"version": 2, **theirs}
            a.focus("#options")
            a.evaluate("window.dispatchEvent(new Event('focus'))")
            expect(a.locator("#zhuyin")).to_have_value(theirs["zhuyin"])
            expect(a.locator("#options")).to_have_value(theirs["options"])
            assert a.evaluate("document.activeElement.id") == "options", "the cursor stays in the field"
            blur(a)
            assert setup_values(a) == {"zhuyin": "ㄧ，ㄦ", "options": "一，二，三", "fall": "20", "total": "10", "order": "shuffle", "sound": True}
            expect(a.locator("#fall-time-value")).to_have_text("20 秒")
            expect(a.locator("#total-note")).to_have_text("（自動）")
            expect(a.locator("#option-chips .chip")).to_have_count(3)
            assert saved_v3(a) == theirs, "A 的 localStorage 也換了"

            # 再改一次 B → A 的分頁變成看得到（visibilitychange）時拿到
            set_options(b, "一，二，三，四")
            blur(b)
            wait_synced(b)
            a.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            expect(a.locator("#options")).to_have_value("一，二，三，四")
            # 自己存的不會再套用一次
            applied = sync_state(b)["applied"]
            b.evaluate("window.dispatchEvent(new Event('focus'))")
            b.wait_for_timeout(300)
            assert sync_state(b)["applied"] == applied

            # 重新整理：還在；清掉 localStorage 也還在（存在遊戲資料夾）
            a.reload()
            a.wait_for_function("window.__zhuyinDrop")
            expect(a.locator("#sync-note")).to_have_text(SYNC_SHARED)
            expect(a.locator("#options")).to_have_value("一，二，三，四")
            a.evaluate("localStorage.clear()")
            a.reload()
            a.wait_for_function("window.__zhuyinDrop")
            expect(a.locator("#options")).to_have_value("一，二，三，四")
            assert setup_values(a)["fall"] == "20"

            # server.py 的標頭（嚴格 CSP）底下遊戲照樣能玩
            win_short_game(a)
            wait_synced(a)
            assert read_state_file(state_file)["zhuyin"] == "ㄇㄠ"

            # server 停了：修改存不到 →「會再試一次」；server 回來後，下一次修改就存進去
            port = srv.port
        guard_a.expected.append((STATE_REFUSED, f"{srv.base}/api/state"))
        set_zhuyin(a, "ㄅㄚ")
        expect(a.locator("#sync-note")).to_have_text(SYNC_FAILED)
        assert sync_state(a)["dirty"] is True
        a.locator("#sync-note").scroll_into_view_if_needed()
        shot(a, "setup-sync-failed")
        assert guard_a.expected_seen, "the failed PUT is the expected connection error"
        assert read_state_file(state_file)["zhuyin"] == "ㄇㄠ"
        with state_server(state_file, port=port) as srv2:
            set_options(a, "八")
            blur(a)
            wait_synced(a)
            expect(a.locator("#sync-note")).to_have_text(SYNC_SHARED)
            assert (read_state_file(state_file)["zhuyin"], read_state_file(state_file)["options"]) == ("ㄅㄚ", "八")
            for page, guard in ((a, guard_a), (b, guard_b)):
                guard.verify(page)
                page.context.close()
            log = srv.log + srv2.log
        assert "PUT /api/state 200" in log and "GET /api/state 204" in log and "GET /api/state 200" in log
        assert not any("ㄇㄠ" in line or "ㄅㄚ" in line for line in log), "the server log has no bodies"


def scenario_sync_server_rules(browser: Browser, base: str) -> None:
    """第一個瀏覽器的內容變成大家的；存檔是以前的預設內容時換成現在的；saved-state.json 帶到另一台電腦也是一樣的內容。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            # 還沒有存檔、這個瀏覽器的 localStorage 有改過的內容 → PUT 一次，就是大家的
            page, guard = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            page.goto(f"{srv.base}/?test=1")
            expect(page.locator("#sync-note")).to_have_text(SYNC_SHARED)
            local = {"zhuyin": "ㄇㄠ", "options": "貓，狗", "settings": {"fallSeconds": 9, "totalBlocks": 12, "sound": True, "optionOrder": "fixed"}}
            page.evaluate("(v3) => localStorage.setItem('zhuyinDrop.v3', JSON.stringify(v3))", local)
            assert not state_file.exists()
            page.reload()
            page.wait_for_function("window.__zhuyinDrop")
            wait_synced(page)
            assert read_state_file(state_file) == {"version": 2, **local}
            assert sync_state(page)["puts"] == 1
            other, other_guard = new_page(browser, srv.base, viewport={"width": 390, "height": 844})
            other.goto(f"{srv.base}/?test=1")
            expect(other.locator("#zhuyin")).to_have_value("ㄇㄠ")
            assert setup_values(other)["total"] == "12" and setup_values(other)["order"] == "fixed"
            other_guard.verify(other)
            other.context.close()

            # 存檔的兩個區都是以前的預設內容：換成現在的預設內容，也存回去
            old = {"version": 1, "updatedAt": "2026-01-01T00:00:00.000Z", "zhuyin": WORDS_ZHUYIN, "options": WORDS_OPTIONS,
                   "settings": {"fallSeconds": 20, "totalBlocks": None, "sound": True, "optionOrder": "shuffle"}}
            state_file.write_text(json.dumps(old, ensure_ascii=False), encoding="utf-8")
            page.reload()
            page.wait_for_function("window.__zhuyinDrop")
            expect(page.locator("#zhuyin")).to_have_value(DEFAULT_ZHUYIN)
            expect(page.locator("#options")).to_have_value(DEFAULT_OPTIONS)
            assert setup_values(page)["fall"] == "20"
            wait_synced(page)
            assert read_state_file(state_file) == {**{k: v for k, v in old.items() if k != "updatedAt"}, "version": 2, "zhuyin": DEFAULT_ZHUYIN, "options": DEFAULT_OPTIONS}
            # 只有一區是以前的預設內容：兩區都照原樣，不改存檔
            half = {**old, "options": "貓"}
            state_file.write_text(json.dumps(half, ensure_ascii=False), encoding="utf-8")
            puts = sync_state(page)["puts"]
            page.reload()
            page.wait_for_function("window.__zhuyinDrop")
            expect(page.locator("#zhuyin")).to_have_value(WORDS_ZHUYIN)
            expect(page.locator("#options")).to_have_value("貓")
            page.wait_for_timeout(800)
            assert sync_state(page)["puts"] == 0 and json.loads(state_file.read_text(encoding="utf-8")) == half, puts

            # 換掉存檔內容再改一點點：寫回去的是新的
            set_zhuyin(page, "ㄇㄠ")
            set_options(page, "貓")
            blur(page)
            wait_synced(page)
            guard.verify(page)
            page.context.close()
            log = list(srv.log)

        # 把 saved-state.json 複製到「另一台電腦」（另一個資料夾、另一個 server.py）：打開就是一樣的內容
        with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-laptop-") as laptop:
            copied = Path(laptop) / "saved-state.json"
            shutil.copy2(state_file, copied)
            with state_server(copied) as srv_b:
                page, guard = new_page(browser, srv_b.base, viewport={"width": 1280, "height": 800})
                page.goto(f"{srv_b.base}/?test=1")
                expect(page.locator("#sync-note")).to_have_text(SYNC_SHARED)
                expect(page.locator("#zhuyin")).to_have_value("ㄇㄠ")
                expect(page.locator("#options")).to_have_value("貓")
                assert setup_values(page)["fall"] == "20"
                guard.verify(page)
                page.context.close()
        assert "PUT /api/state 200" in log


def type_at_end(page: Page, selector: str, text_: str) -> None:
    """點進欄位、游標移到最後再打字（像使用者一樣，一個字一個字的 input 事件）。"""
    page.focus(selector)
    page.press(selector, "Control+End")
    page.keyboard.type(text_)


def switch_to(page: Page) -> None:
    """切到這個瀏覽器的視窗（focus 事件）並等它看完存檔。"""
    page.evaluate("window.dispatchEvent(new Event('focus'))")
    page.wait_for_function("() => !window.__zhuyinDrop.getState().sync.stale", timeout=10000)
    wait_synced(page)


def scenario_sync_return_focus(browser: Browser, base: str) -> None:
    """切回 A 的視窗時焦點在哪裡都不會弄丟 B 的修改。

    焦點留在勾選框、選項或滑桿上、游標留在一個區或方塊總數裡、或剛好點進一個區：都馬上換成 B 存的內容（游標留在原來的地方），
    接著打的字接在 B 的內容上，不會用舊內容蓋掉 B 改的區。
    """
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            a, guard_a = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            b, guard_b = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            for page in (a, b):
                page.goto(f"{srv.base}/?test=1")
                expect(page.locator("#sync-note")).to_have_text(SYNC_SHARED)

            def b_edits(zhuyin: str, options: str | None = None, fall: float | None = None) -> None:
                switch_to(b)
                set_zhuyin(b, zhuyin)
                if options is not None:
                    set_options(b, options)
                if fall is not None:
                    set_fall(b, fall)
                blur(b)
                wait_synced(b)

            # 焦點留在勾選框／選項／滑桿（Chrome、Edge 點過以後焦點會留在上面）
            controls = [
                ("#sound", lambda: a.uncheck("#sound")),
                ('input[name="option-order"][value="fixed"]', lambda: a.check('input[name="option-order"][value="fixed"]')),
                ("#fall-time", lambda: set_fall(a, 9)),
            ]
            for i, (selector, use) in enumerate(controls):
                switch_to(a)
                use()
                a.focus(selector)
                wait_synced(a)
                zhuyin, options = f"ㄇㄠ，ㄍㄡ{T3}，ㄧ{i}", f"貓，狗，一{i}"
                b_edits(zhuyin, options)
                a.evaluate("window.dispatchEvent(new Event('focus'))")
                expect(a.locator("#zhuyin")).to_have_value(zhuyin)
                expect(a.locator("#options")).to_have_value(options)
                assert a.evaluate("(sel) => document.activeElement.matches(sel)", selector), "focus stays on " + selector
                type_at_end(a, "#options", "，魚")
                blur(a)
                wait_synced(a)
                saved = read_state_file(state_file)
                assert (saved["zhuyin"], saved["options"]) == (zhuyin, options + "，魚"), (selector, saved)
                switch_to(b)
                expect(b.locator("#zhuyin")).to_have_value(zhuyin)
                expect(b.locator("#options")).to_have_value(options + "，魚")
            assert read_state_file(state_file)["settings"] == {"fallSeconds": 9, "totalBlocks": None, "sound": False, "optionOrder": "fixed"}

            # 游標留在掉方塊區的最後面（最後打的是這裡），B 在後面加了一組：切回來就換上 B 的內容，游標還在最後面，
            # 接著打的字接在後面，B 加的那組也留著
            switch_to(a)
            set_zhuyin(a, "ㄅㄚ")
            a.press("#zhuyin", "Control+End")
            wait_synced(a)
            b_edits("ㄅㄚ，ㄇㄚ")
            a.evaluate("window.dispatchEvent(new Event('focus'))")
            expect(a.locator("#zhuyin")).to_have_value("ㄅㄚ，ㄇㄚ")
            assert a.evaluate("document.activeElement.id") == "zhuyin", "focus stays in the field"
            assert a.evaluate("[document.activeElement.selectionStart, document.activeElement.selectionEnd]") == [5, 5], "caret at the end"
            assert sync_state(a)["deferred"] == []
            a.keyboard.type("，ㄉㄚ")  # 在游標的地方打（沒有先移到最後）
            wait_synced(a)
            assert read_state_file(state_file)["zhuyin"] == "ㄅㄚ，ㄇㄚ，ㄉㄚ"
            switch_to(b)
            expect(b.locator("#zhuyin")).to_have_value("ㄅㄚ，ㄇㄚ，ㄉㄚ")

            # 游標留在方塊總數：B 改的數字也馬上換上
            switch_to(a)
            a.fill("#total", "12")
            wait_synced(a)
            switch_to(b)
            b.fill("#total", "20")
            blur(b)
            wait_synced(b)
            a.evaluate("window.dispatchEvent(new Event('focus'))")
            expect(a.locator("#total")).to_have_value("20")
            assert a.evaluate("document.activeElement.id") == "total"
            blur(a)

            # 切回來（focus）的同一個點擊讓玩家選擇區拿到焦點，比 GET 的回應早：一樣馬上換上 B 的內容，接著打的字也留著 B 的內容
            wait_synced(a)
            b_edits("ㄉㄚ，ㄊㄚ", "大，他", fall=20)
            a.evaluate("window.dispatchEvent(new Event('focus')); const el = document.getElementById('options'); el.focus(); el.setSelectionRange(el.value.length, el.value.length);")
            expect(a.locator("#zhuyin")).to_have_value("ㄉㄚ，ㄊㄚ")
            expect(a.locator("#options")).to_have_value("大，他")
            expect(a.locator("#fall-time-value")).to_have_text("20 秒")
            assert sync_state(a)["checkWhenDone"] is False
            a.keyboard.type("，魚")
            blur(a)
            wait_synced(a)
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"], saved["settings"]["fallSeconds"]) == ("ㄉㄚ，ㄊㄚ", "大，他，魚", 20), saved
            for page, guard in ((a, guard_a), (b, guard_b)):
                guard.verify(page)
                page.context.close()


def scenario_sync_offline_edits(browser: Browser, base: str) -> None:
    """server.py 停了時改的內容，關掉分頁、server 回來後再打開：還在，也存進 saved-state.json（B 在那之間改的設定也留著）。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            page, guard = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            context = page.context
            page.goto(f"{srv.base}/?test=1")
            set_zhuyin(page, "ㄇㄠ")
            set_options(page, "貓")
            blur(page)
            wait_synced(page)
            port = srv.port
        guard.expected.append((STATE_REFUSED, f"{srv.base}/api/state"))
        set_zhuyin(page, f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}")
        set_options(page, "貓，狗，魚")
        blur(page)
        expect(page.locator("#sync-note")).to_have_text(SYNC_FAILED)
        assert saved_v3(page)["zhuyin"] == f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}"
        guard.verify(page)
        page.close(run_before_unload=True)
        assert [p for p in guard.problems if "ERR_CONNECTION_REFUSED" not in p] == [], guard.problems
        with state_server(state_file, port=port) as srv2:
            # 另一個瀏覽器在這之間只改了音效
            b, guard_b = new_page(browser, srv2.base, viewport={"width": 1280, "height": 800})
            b.goto(f"{srv2.base}/?test=1")
            expect(b.locator("#zhuyin")).to_have_value("ㄇㄠ")
            b.uncheck("#sound")
            wait_synced(b)
            # 同一個瀏覽器再打開
            again = context.new_page()
            guard_again = Guard(again, srv2.base)
            again.goto(f"{srv2.base}/?test=1")
            wait_synced(again)
            expect(again.locator("#zhuyin")).to_have_value(f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}")
            expect(again.locator("#options")).to_have_value("貓，狗，魚")
            assert not again.is_checked("#sound"), "B's change is kept"
            expect(again.locator("#sync-note")).to_have_text(SYNC_SHARED)
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"], saved["settings"]["sound"]) == (f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}", "貓，狗，魚", False), saved
            switch_to(b)
            expect(b.locator("#zhuyin")).to_have_value(f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}")
            for p, g in ((again, guard_again), (b, guard_b)):
                g.verify(p)
            context.close()
            b.context.close()


#: 打開時存檔讀不到（被鎖住）：GET api/state 回 500。
STATE_500 = re.compile(r"^Failed to load resource: the server responded with a status of 500\b")


def scenario_sync_unreadable_at_open(browser: Browser, base: str) -> None:
    """server.py 送的頁面打開時讀不到 saved-state.json（例如同步軟體或防毒軟體鎖住了檔案，GET 回 500）：
    「會再試一次」。那時候改的內容在檔案又讀得到以後，再打開或切回來時存進去，不會被存檔蓋掉。"""
    if os.name != "posix":
        return
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            page, guard = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            context = page.context
            page.goto(f"{srv.base}/?test=1")
            set_zhuyin(page, "ㄇㄠ")
            set_options(page, "貓")
            blur(page)
            wait_synced(page)
            guard.verify(page)
            page.close()

            def open_locked() -> tuple[Page, Guard]:
                state_file.chmod(0)
                p = context.new_page()
                g = Guard(p, srv.base)
                g.expected.append((STATE_500, f"{srv.base}/api/state"))
                p.goto(f"{srv.base}/?test=1")
                expect(p.locator("#sync-note")).to_have_text(SYNC_FAILED)
                assert sync_state(p)["mode"] == "offline"
                return p, g

            # 再打開時讀不到：改的內容在檔案好了以後再打開時存進去
            locked, g = open_locked()
            set_zhuyin(locked, f"ㄇㄠ，ㄍㄡ{T3}")
            blur(locked)
            locked.wait_for_function("() => { const s = window.__zhuyinDrop.getState().sync; return s.gets + s.puts >= 2; }")  # 修改後又試了一次
            expect(locked.locator("#sync-note")).to_have_text(SYNC_FAILED)
            assert saved_v3(locked)["zhuyin"] == f"ㄇㄠ，ㄍㄡ{T3}"
            assert pending_in_storage(locked) == ["zhuyin"]
            assert g.expected_seen, "the 500 is the expected console error"
            g.verify(locked)
            locked.close()
            state_file.chmod(0o600)
            again = context.new_page()
            guard_again = Guard(again, srv.base)
            again.goto(f"{srv.base}/?test=1")
            wait_synced(again)
            expect(again.locator("#sync-note")).to_have_text(SYNC_SHARED)
            expect(again.locator("#zhuyin")).to_have_value(f"ㄇㄠ，ㄍㄡ{T3}")
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"]) == (f"ㄇㄠ，ㄍㄡ{T3}", "貓"), saved
            guard_again.verify(again)
            again.close()

            # 開著的頁面：檔案又讀得到以後，切回來（focus）時連上、存進去
            locked, g = open_locked()
            set_options(locked, "貓，狗")
            blur(locked)
            locked.wait_for_function("() => { const s = window.__zhuyinDrop.getState().sync; return s.gets + s.puts >= 2; }")
            expect(locked.locator("#sync-note")).to_have_text(SYNC_FAILED)
            state_file.chmod(0o600)
            switch_to(locked)
            expect(locked.locator("#sync-note")).to_have_text(SYNC_SHARED)
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"]) == (f"ㄇㄠ，ㄍㄡ{T3}", "貓，狗"), saved
            g.verify(locked)
            context.close()
            log = list(srv.log)
        assert "GET /api/state 500" in log and "PUT /api/state 200" in log, log


def scenario_sync_replaced_older_file(browser: Browser, base: str) -> None:
    """開著的頁面：saved-state.json 換成 updatedAt 比較舊的檔案（從 A 電腦複製過來、還原備份、留下比較舊的衝突複本）。
    切回來時就是那個檔案的內容；接著只改一個區，其他的區和設定還是那個檔案的，不會被這個頁面的舊內容蓋掉。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            b, guard_b = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            b.goto(f"{srv.base}/?test=1")
            set_zhuyin(b, "ㄅ")
            set_options(b, "八")
            blur(b)
            wait_synced(b)
            copied = {"version": 1, "updatedAt": "2026-01-01T00:00:00.000Z", "zhuyin": f"ㄇㄠ，ㄍㄡ{T3}", "options": "貓，狗",
                      "settings": {"fallSeconds": 20, "totalBlocks": 5, "sound": False, "optionOrder": "fixed"}}
            state_file.write_text(json.dumps(copied, ensure_ascii=False), encoding="utf-8")
            switch_to(b)
            expect(b.locator("#zhuyin")).to_have_value(copied["zhuyin"])
            assert setup_values(b) == {"zhuyin": copied["zhuyin"], "options": "貓，狗", "fall": "20", "total": "5", "order": "fixed", "sound": False}
            set_options(b, "貓，狗，魚")
            blur(b)
            wait_synced(b)
            saved = read_state_file(state_file)
            assert saved == {**{k: v for k, v in copied.items() if k != "updatedAt"}, "version": 2, "options": "貓，狗，魚"}, saved
            # 另一個瀏覽器打開：也是複製過來的內容加上 B 改的
            c, guard_c = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            c.goto(f"{srv.base}/?test=1")
            expect(c.locator("#options")).to_have_value("貓，狗，魚")
            expect(c.locator("#zhuyin")).to_have_value(copied["zhuyin"])
            assert setup_values(c)["fall"] == "20"
            for page, guard in ((b, guard_b), (c, guard_c)):
                guard.verify(page)
                page.context.close()


def scenario_sync_ime_composition(browser: Browser, base: str) -> None:
    """用注音輸入法在玩家選擇區打國字：組字中的注音（ㄊㄚ）不會存進 saved-state.json（別的瀏覽器不會看到紅字），選好字才存。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            a, guard_a = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            a.goto(f"{srv.base}/?test=1")
            set_options(a, "你好")
            blur(a)
            wait_synced(a)
            a.focus("#options")
            a.evaluate("() => { const t = document.getElementById('options'); t.setSelectionRange(t.value.length, t.value.length); }")
            cdp = a.context.new_cdp_session(a)
            cdp.send("Input.insertText", {"text": "，"})  # 打好的字：0.5 秒後要存
            cdp.send("Input.imeSetComposition", {"text": "ㄊㄚ", "selectionStart": 2, "selectionEnd": 2})
            assert a.input_value("#options") == "你好，ㄊㄚ"
            a.wait_for_timeout(1200)  # 選字選得比 0.5 秒久
            assert "ㄊ" not in read_state_file(state_file)["options"], read_state_file(state_file)
            assert saved_v3(a)["options"] == "你好，"
            b, guard_b = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            b.goto(f"{srv.base}/?test=1")
            expect(b.locator("#sync-note")).to_have_text(SYNC_SHARED)
            assert "ㄊ" not in b.input_value("#options")
            expect(b.locator("#options-errors")).to_be_hidden()
            cdp.send("Input.insertText", {"text": "他"})
            assert a.input_value("#options") == "你好，他"
            wait_synced(a)
            assert read_state_file(state_file)["options"] == "你好，他"
            switch_to(b)
            expect(b.locator("#options")).to_have_value("你好，他")
            for page, guard in ((a, guard_a), (b, guard_b)):
                guard.verify(page)
                page.context.close()


def scenario_sync_cached_static_page(browser: Browser, base: str) -> None:
    """以前用 python3 -m http.server 打開過的網址換成 server.py：從網址列或書籤打開時，瀏覽器拿快取裡的頁面（content="local"），
    頁面不用快取再讀一次自己，發現是 server.py 送的就用遊戲資料夾的存檔，不是「只存在這個瀏覽器」。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        # 不用 new_page()：context.route() 會關掉 HTTP 快取（Guard 還是會抓對外請求）
        context = browser.new_context(locale="zh-TW", viewport={"width": 1280, "height": 800})
        page = context.new_page()
        with serve(handler=CachingHandler) as static_base:
            guard = Guard(page, static_base)
            page.goto(f"{static_base}/?test=1")
            expect(page.locator("#sync-note")).to_have_text(SYNC_LOCAL)
            assert sync_state(page).get("pageChecks", 0) == 0, "a page that came over the network is not checked again"
            set_zhuyin(page, "ㄇㄠ")
            set_options(page, "貓")
            blur(page)
            page.wait_for_timeout(800)
            assert guard.state_requests() == []
            guard.verify(page)
            page.close()
            port = int(static_base.rsplit(":", 1)[1])
        with state_server(state_file, port=port) as srv:
            again = context.new_page()
            guard = Guard(again, srv.base)
            again.goto(f"{srv.base}/?test=1")
            expect(again.locator("#sync-note")).to_have_text(SYNC_SHARED)
            marker = again.evaluate("document.querySelector('meta[name=\"zhuyin-drop-state\"]').content")
            assert marker == "local", "this copy of the page came from the browser cache"
            assert sync_state(again)["pageChecks"] == 1
            wait_synced(again)
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"]) == ("ㄇㄠ", "貓"), saved
            guard.verify(again)
            context.close()
            log = list(srv.log)
        # 靜態頁面上改的是還沒存進去的修改：直接 PUT（server 還沒有存檔時整份收下）
        assert log[:2] == ["GET / 200", "PUT /api/state 200"], log


def scenario_sync_static_in_between(browser: Browser, base: str) -> None:
    """同一個網址有一次是靜態伺服器送的（例如又用了舊的 python -m http.server）：那時候改的，再用 server.py 打開時存進去。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            page, guard = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            context = page.context
            page.goto(f"{srv.base}/?test=1")
            set_zhuyin(page, "ㄇㄠ")
            set_options(page, "貓")
            blur(page)
            wait_synced(page)
            guard.verify(page)
            page.close()
            port = srv.port
        with serve(port=port) as static_base:
            assert static_base == srv.base
            page = context.new_page()
            guard = Guard(page, static_base)
            page.goto(f"{static_base}/?test=1")
            expect(page.locator("#sync-note")).to_have_text(SYNC_LOCAL)
            set_zhuyin(page, f"ㄇㄠ，ㄍㄡ{T3}")
            blur(page)
            page.wait_for_timeout(800)
            assert saved_v3(page)["zhuyin"] == f"ㄇㄠ，ㄍㄡ{T3}"
            assert guard.state_requests() == [], guard.state_requests()
            guard.verify(page)
            page.close()
        with state_server(state_file, port=port) as srv2:
            page = context.new_page()
            guard = Guard(page, srv2.base)
            page.goto(f"{srv2.base}/?test=1")
            wait_synced(page)
            expect(page.locator("#sync-note")).to_have_text(SYNC_SHARED)
            expect(page.locator("#zhuyin")).to_have_value(f"ㄇㄠ，ㄍㄡ{T3}")
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"]) == (f"ㄇㄠ，ㄍㄡ{T3}", "貓"), saved
            guard.verify(page)
            context.close()


def hide_tab(page: Page) -> None:
    """切到別的分頁（或縮小視窗）：和瀏覽器一樣 visibilityState 變成 hidden，送出 visibilitychange。"""
    page.evaluate("""() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
    }""")


def show_tab(page: Page) -> None:
    page.evaluate("""() => {
        delete document.visibilityState;
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
    }""")


def wait_for_file(path: Path, predicate, timeout: float = 10) -> dict:
    """等 saved-state.json 變成 predicate(內容) 是 True。"""
    deadline = time.monotonic() + timeout
    while True:
        data = read_state_file(path) if path.exists() else None
        if data is not None and predicate(data):
            return data
        assert time.monotonic() < deadline, f"saved-state.json is still {data}"
        time.sleep(0.05)


def scenario_sync_two_tabs_offline(browser: Browser, base: str) -> None:
    """同一個瀏覽器開了兩個分頁、server.py 停了（例如關掉了 run.bat 的視窗）：分頁 1 改了掉方塊區就關掉，分頁 2 改玩家選擇區。
    分頁 2 馬上看得到分頁 1 改的，也不會用自己的舊內容蓋掉它；server.py 回來以後兩個修改都存進 saved-state.json。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            tab1, guard1 = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            context = tab1.context
            tab1.goto(f"{srv.base}/?test=1")
            set_zhuyin(tab1, "ㄅㄚ")
            set_options(tab1, "八")
            blur(tab1)
            wait_synced(tab1)
            tab2 = context.new_page()
            guard2 = Guard(tab2, srv.base)
            tab2.goto(f"{srv.base}/?test=1")
            wait_synced(tab2)
            port = srv.port
        for guard in (guard1, guard2):
            guard.expected.append((STATE_REFUSED, f"{srv.base}/api/state"))
        tab1.bring_to_front()
        set_zhuyin(tab1, "ㄇㄠ")
        blur(tab1)
        expect(tab1.locator("#sync-note")).to_have_text(SYNC_FAILED)
        tab1.close(run_before_unload=True)
        assert not guard1.problems, guard1.problems
        tab2.bring_to_front()
        expect(tab2.locator("#zhuyin")).to_have_value("ㄇㄠ")
        set_options(tab2, "貓")
        blur(tab2)
        expect(tab2.locator("#sync-note")).to_have_text(SYNC_FAILED)
        assert (saved_v3(tab2)["zhuyin"], saved_v3(tab2)["options"]) == ("ㄇㄠ", "貓"), saved_v3(tab2)
        assert pending_in_storage(tab2) == ["zhuyin", "options"]
        # 分頁 2 只按「開始」也不會把分頁 1 的修改蓋掉
        start(tab2)
        tab2.click("#pause-btn")
        tab2.click("#pause-setup-btn")
        assert saved_v3(tab2)["zhuyin"] == "ㄇㄠ"
        with state_server(state_file, port=port) as srv2:
            again = context.new_page()
            guard_again = Guard(again, srv2.base)
            again.goto(f"{srv2.base}/?test=1")
            wait_synced(again)
            expect(again.locator("#zhuyin")).to_have_value("ㄇㄠ")
            expect(again.locator("#options")).to_have_value("貓")
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"]) == ("ㄇㄠ", "貓"), saved
            switch_to(tab2)
            expect(tab2.locator("#sync-note")).to_have_text(SYNC_SHARED)
            assert pending_in_storage(tab2) == []
            for page, guard in ((tab2, guard2), (again, guard_again)):
                guard.verify(page)
            context.close()


def scenario_sync_hide_right_after_typing(browser: Browser, base: str) -> None:
    """打完字 0.5 秒內就切到別的分頁或關掉（馬上存，不先看 saved-state.json）：只送這個頁面改的區，
    這個頁面還沒看到的別的瀏覽器的修改、從別台電腦同步過來的檔案都不會被蓋掉。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            a, guard_a = new_unrouted_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            b, guard_b = new_unrouted_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            a.goto(f"{srv.base}/?test=1")
            set_zhuyin(a, "ㄅㄚ")
            set_options(a, "八")
            blur(a)
            wait_synced(a)
            b.goto(f"{srv.base}/?test=1")
            wait_synced(b)
            # B 改了玩家選擇區；A 的視窗一直在前面（還沒看到）
            type_at_end(b, "#options", "，貓")
            blur(b)
            wait_synced(b)
            assert read_state_file(state_file)["options"] == "八，貓"
            assert a.input_value("#options") == "八"
            # A 打字，馬上切到別的分頁
            type_at_end(a, "#zhuyin", "，ㄇ")
            hide_tab(a)
            saved = wait_for_file(state_file, lambda d: d["zhuyin"] == "ㄅㄚ，ㄇ")
            assert saved["options"] == "八，貓", saved
            show_tab(a)
            expect(a.locator("#options")).to_have_value("八，貓")
            switch_to(b)
            expect(b.locator("#zhuyin")).to_have_value("ㄅㄚ，ㄇ")
            assert b.input_value("#options") == "八，貓"

            # 雲端硬碟同步過來另一台電腦剛存的檔案（A 一直在前面，沒有切回來）；A 改玩家選擇區，馬上關掉
            wait_synced(a)
            # 現在的時間（毫秒）：另一台電腦剛存的，比這台電腦的瀏覽器剛才的修改晚
            now = time.time()
            synced_at = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + ".{:03d}Z".format(int(now * 1000) % 1000)
            synced = {"version": 2, "updatedAt": synced_at, "zhuyin": f"ㄇㄠ，ㄍㄡ{T3}", "options": "貓，狗",
                      "settings": {"fallSeconds": 20, "totalBlocks": 5, "sound": False, "optionOrder": "fixed"},
                      "changedAt": {k: synced_at for k in ("zhuyin", "options", "fallSeconds", "totalBlocks", "sound", "optionOrder")}}
            tmp_file = state_file.with_name("synced.tmp")
            tmp_file.write_text(json.dumps(synced, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp_file, state_file)
            a.wait_for_timeout(1100)  # 修改的時間比同步過來的晚
            type_at_end(a, "#options", "，魚")
            a.close(run_before_unload=True)
            saved = wait_for_file(state_file, lambda d: d["options"].endswith("，魚"))
            assert saved == {"version": 2, "zhuyin": f"ㄇㄠ，ㄍㄡ{T3}", "options": "八，貓，魚", "settings": synced["settings"]}, saved
            assert not guard_a.problems, guard_a.problems
            switch_to(b)
            assert setup_values(b) == {"zhuyin": f"ㄇㄠ，ㄍㄡ{T3}", "options": "八，貓，魚", "fall": "20", "total": "5", "order": "fixed", "sound": False}
            guard_b.verify(b)
            b.context.close()
            a.context.close()
            log = list(srv.log)
        assert "GET /api/state 500" not in log


def scenario_sync_slow_reads(browser: Browser, base: str) -> None:
    """讀 saved-state.json 很慢（雲端硬碟的檔案還沒下載下來、防毒軟體在掃）：切回來時的 GET 等不到（1.5 秒），
    但存得進去。修改只送改的區，別的瀏覽器改的不會被蓋掉；存好以後畫面上就是合併後的內容。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        slow = Path(tmp) / "slow"
        with state_server(state_file, slow_flag=slow) as srv:
            a, guard_a = new_unrouted_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            b, guard_b = new_unrouted_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            a.goto(f"{srv.base}/?test=1")
            set_zhuyin(a, "ㄅㄚ")
            set_options(a, "八")
            blur(a)
            wait_synced(a)
            b.goto(f"{srv.base}/?test=1")
            set_options(b, "貓，狗")
            blur(b)
            wait_synced(b)
            slow.write_text("2", encoding="utf-8")
            a.evaluate("window.dispatchEvent(new Event('focus'))")
            a.wait_for_timeout(2500)
            assert a.input_value("#options") == "八", "the check could not read the file in time"
            set_zhuyin(a, "ㄇㄠ")
            blur(a)
            saved = wait_for_file(state_file, lambda d: d["zhuyin"] == "ㄇㄠ")
            assert saved["options"] == "貓，狗", saved
            expect(a.locator("#options")).to_have_value("貓，狗", timeout=10000)
            expect(a.locator("#sync-note")).to_have_text(SYNC_SHARED)
            slow.unlink()
            switch_to(b)
            assert (b.input_value("#zhuyin"), b.input_value("#options")) == ("ㄇㄠ", "貓，狗")
            for page, guard in ((a, guard_a), (b, guard_b)):
                guard.verify(page)
                page.context.close()


def scenario_sync_offline_edit_is_older(browser: Browser, base: str) -> None:
    """server.py 停了時 X 改的（沒存進去就關掉），server.py 回來以後 Y 又改了同一個區：X 再打開時是 Y 比較晚改的（最後改的算數）；
    X 改的、沒有人再改過的設定照樣存進去。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            x, guard_x = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            context = x.context
            x.goto(f"{srv.base}/?test=1")
            set_zhuyin(x, "ㄅ")
            set_options(x, "八")
            blur(x)
            wait_synced(x)
            port = srv.port
        guard_x.expected.append((STATE_REFUSED, f"{srv.base}/api/state"))
        set_zhuyin(x, "ㄇㄠ")
        x.uncheck("#sound")
        blur(x)
        expect(x.locator("#sync-note")).to_have_text(SYNC_FAILED)
        x.close(run_before_unload=True)
        assert not guard_x.problems, guard_x.problems
        with state_server(state_file, port=port) as srv2:
            y, guard_y = new_page(browser, srv2.base, viewport={"width": 1280, "height": 800})
            y.goto(f"{srv2.base}/?test=1")
            expect(y.locator("#zhuyin")).to_have_value("ㄅ")
            set_zhuyin(y, f"ㄍㄡ{T3}")
            blur(y)
            wait_synced(y)
            again = context.new_page()
            guard_again = Guard(again, srv2.base)
            again.goto(f"{srv2.base}/?test=1")
            wait_synced(again)
            expect(again.locator("#zhuyin")).to_have_value(f"ㄍㄡ{T3}")
            assert not again.is_checked("#sound")
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"], saved["settings"]["sound"]) == (f"ㄍㄡ{T3}", "八", False), saved
            switch_to(y)
            assert y.input_value("#zhuyin") == f"ㄍㄡ{T3}" and not y.is_checked("#sound")
            for page, guard in ((again, guard_again), (y, guard_y)):
                guard.verify(page)
            context.close()
            y.context.close()


def scenario_sync_cached_static_page_slow_check(browser: Browser, base: str) -> None:
    """快取裡的靜態頁面（例如 GitHub Pages 第二次打開）很慢才問完自己是不是 server.py 送的：這時候切回來、分頁顯示、
    修改都不連 api/state（console 沒有 404／405 的錯誤）；問完是靜態頁面，改的記著，狀態是「只存在這個瀏覽器」。"""
    context = browser.new_context(locale="zh-TW", viewport={"width": 1280, "height": 800})  # 不攔請求：要用 HTTP 快取
    with serve(handler=SlowPageCheckHandler) as static_base:
        first = context.new_page()
        guard = Guard(first, static_base)
        first.goto(f"{static_base}/?test=1")
        expect(first.locator("#sync-note")).to_have_text(SYNC_LOCAL)
        guard.verify(first)
        first.close()
        for how in ("focus", "visible", "edit"):
            page = context.new_page()
            guard = Guard(page, static_base)
            page.goto(f"{static_base}/?test=1")
            page.wait_for_function("window.__zhuyinDrop")
            assert sync_state(page)["mode"] == "pending", "still checking the cached page"
            if how == "focus":
                page.evaluate("window.dispatchEvent(new Event('focus'))")
            elif how == "visible":
                page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            else:
                type_at_end(page, "#zhuyin", "，ㄇ")
            expect(page.locator("#sync-note")).to_have_text(SYNC_LOCAL, timeout=5000)
            page.wait_for_timeout(600)
            assert sync_state(page)["pageChecks"] == 1
            assert guard.state_requests() == [], (how, guard.state_requests())
            if how == "edit":
                assert pending_in_storage(page) == ["zhuyin"]
            guard.verify(page)
            page.close()
    context.close()


def scenario_sync_close_at_once_then_older_file(browser: Browser, base: str) -> None:
    """打完字馬上關掉分頁：keepalive 的 PUT 存進去了，但頁面沒等到回應，這個瀏覽器（和它的另一個分頁）還記著那個修改。
    之後 saved-state.json 換成比較舊的檔案（從 A 電腦複製過來的）：切到另一個分頁、或再打開時，那個修改不會再蓋掉換上的檔案。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            x, guard_x = new_unrouted_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            context = x.context
            x.goto(f"{srv.base}/?test=1")
            set_zhuyin(x, "ㄅㄚ")
            set_options(x, "八")
            blur(x)
            wait_synced(x)
            tab2 = context.new_page()  # 同一個瀏覽器的另一個分頁，什麼都沒改
            guard2 = Guard(tab2, srv.base)
            tab2.goto(f"{srv.base}/?test=1")
            wait_synced(tab2)
            x.bring_to_front()
            type_at_end(x, "#zhuyin", "，ㄆ")
            x.close(run_before_unload=True)  # Ctrl+W
            wait_for_file(state_file, lambda d: d["zhuyin"] == "ㄅㄚ，ㄆ")
            assert not guard_x.problems, guard_x.problems
            assert pending_in_storage(tab2) == ["zhuyin"], "this browser never saw the answer"
            copied = {"version": 2, "updatedAt": "2026-01-01T00:00:00.000Z", "zhuyin": f"ㄇㄠ，ㄍㄡ{T3}", "options": "貓，狗",
                      "settings": {"fallSeconds": 20, "totalBlocks": 5, "sound": False, "optionOrder": "fixed"},
                      "changedAt": {k: "2026-01-01T00:00:00.000Z" for k in ("zhuyin", "options", "fallSeconds", "totalBlocks", "sound", "optionOrder")}}
            tmp_file = state_file.with_name("copied.tmp")
            tmp_file.write_text(json.dumps(copied, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp_file, state_file)
            b, guard_b = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            b.goto(f"{srv.base}/?test=1")
            expect(b.locator("#zhuyin")).to_have_value(copied["zhuyin"])
            expected = {"zhuyin": copied["zhuyin"], "options": "貓，狗", "fall": "20", "total": "5", "order": "fixed", "sound": False}
            switch_to(tab2)
            expect(tab2.locator("#zhuyin")).to_have_value(copied["zhuyin"])
            assert setup_values(tab2) == expected, setup_values(tab2)
            again = context.new_page()
            guard_again = Guard(again, srv.base)
            again.goto(f"{srv.base}/?test=1")
            wait_synced(again)
            assert setup_values(again) == expected, setup_values(again)
            assert pending_in_storage(again) == []
            saved = read_state_file(state_file)
            assert saved == {k: v for k, v in copied.items() if k not in ("updatedAt", "changedAt")}, saved
            switch_to(b)
            assert setup_values(b) == expected, setup_values(b)
            for page, guard in ((tab2, guard2), (again, guard_again), (b, guard_b)):
                guard.verify(page)
            b.context.close()
            context.close()


#: 上一版的設定畫面（setup.js 的 saveState）：每次修改把整個畫面寫進 zhuyinDrop.v3，沒有 sync。
OLD_TAB_WRITE_JS = "(screen) => localStorage.setItem('zhuyinDrop.v3', JSON.stringify(screen))"


def scenario_sync_old_version_tab(browser: Browser, base: str) -> None:
    """更新遊戲資料夾（重新啟動 run.sh）以後還開著、沒重新整理的上一版分頁：它每次修改把整個畫面寫進 localStorage，
    自己存不進 saved-state.json（server.py 回 400）。新版的分頁把它改的合併進來、替它存；新版改的也不會被它畫面上的舊內容換回去。
    新版的分頁都關了以後它又改的，下次打開時也存進去。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            old, guard_old = new_unrouted_page(browser, srv.base, viewport={"width": 1280, "height": 800})  # wait_for_file 時請求不會卡住
            context = old.context
            old.goto(f"{srv.base}/favicon.svg")  # 只用來像上一版的分頁一樣寫 localStorage
            screen = {"zhuyin": "ㄅㄚ", "options": "八", "settings": {"fallSeconds": 12, "totalBlocks": None, "sound": True, "optionOrder": "fixed"}}

            def old_tab_edits(**patch) -> None:
                screen.update(patch)
                old.evaluate(OLD_TAB_WRITE_JS, screen)

            old_tab_edits()  # 新版的分頁打開之前寫的
            n = context.new_page()
            guard_n = Guard(n, srv.base)
            n.goto(f"{srv.base}/?test=1")
            wait_synced(n)
            expect(n.locator("#zhuyin")).to_have_value("ㄅㄚ")
            wait_for_file(state_file, lambda d: (d["zhuyin"], d["options"]) == ("ㄅㄚ", "八"))
            old_tab_edits(options="八，九")
            expect(n.locator("#options")).to_have_value("八，九")
            wait_for_file(state_file, lambda d: d["options"] == "八，九")
            n.uncheck("#sound")  # 新版的分頁改的；上一版的分頁畫面上還是開著
            wait_synced(n)
            old_tab_edits(zhuyin="ㄅㄚ，ㄆ")
            saved = wait_for_file(state_file, lambda d: d["zhuyin"] == "ㄅㄚ，ㄆ")
            assert (saved["options"], saved["settings"]["sound"]) == ("八，九", False), saved
            assert not n.is_checked("#sound")
            n.close(run_before_unload=True)
            old_tab_edits(options="八，九，十")  # 新版的分頁都關了
            again = context.new_page()
            guard_again = Guard(again, srv.base)
            again.goto(f"{srv.base}/?test=1")
            wait_synced(again)
            assert setup_values(again) == {"zhuyin": "ㄅㄚ，ㄆ", "options": "八，九，十", "fall": "12", "total": "10", "order": "fixed", "sound": False}, setup_values(again)
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"], saved["settings"]["sound"]) == ("ㄅㄚ，ㄆ", "八，九，十", False), saved
            for page, guard in ((old, guard_old), (again, guard_again)):
                guard.verify(page)
            assert not guard_n.problems, guard_n.problems
            context.close()


def scenario_sync_odd_times_and_line_breaks(browser: Browser, base: str) -> None:
    """別的程式寫的、手動改的 saved-state.json：
    - 文字裡有 \\r\\n：畫面上的 textarea 換成 \\n 不算修改，沒有打字的頁面不會用它蓋掉別的瀏覽器後來的修改。
    - 修改時間是最後一毫秒（9999-12-31T23:59:59.998Z）：之後的修改照樣存得進去，不會被換回去。
    - 修改時間比這台電腦的時鐘快（從時鐘比較快的電腦複製過來的）：兩個瀏覽器都改了同一個區，後存進去的算數。
    - 1970 年以前的時間：當成壞掉的檔案（server.py 顯示「格式不對」），下一次修改時換掉，不是「只存在這個瀏覽器」。"""
    fields = ("zhuyin", "options", "fallSeconds", "totalBlocks", "sound", "optionOrder")
    settings = {"fallSeconds": 12, "totalBlocks": None, "sound": True, "optionOrder": "fixed"}
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"

        def write(data: dict) -> None:
            tmp_file = state_file.with_name("replaced.tmp")
            tmp_file.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp_file, state_file)

        write({"version": 2, "updatedAt": "2026-12-12T01:00:00.000Z", "zhuyin": "ㄅ\r\nㄆ", "options": "八，爬", "settings": settings,
               "changedAt": {"zhuyin": "2026-12-12T01:00:00.000Z"}})
        with state_server(state_file) as srv:
            x, guard_x = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            y, guard_y = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            x.goto(f"{srv.base}/?test=1")
            expect(x.locator("#zhuyin")).to_have_value("ㄅ\nㄆ")
            y.goto(f"{srv.base}/?test=1")
            set_zhuyin(y, "ㄇㄠ")
            blur(y)
            wait_synced(y)
            switch_to(x)
            hide_tab(x)
            show_tab(x)
            wait_synced(x)
            expect(x.locator("#zhuyin")).to_have_value("ㄇㄠ")
            assert read_state_file(state_file)["zhuyin"] == "ㄇㄠ"
            assert sync_state(x)["puts"] == 0, "no phantom edit"

            write({"version": 2, "updatedAt": "2026-12-12T01:00:00.000Z", "zhuyin": "ㄇㄠ", "options": "貓", "settings": settings,
                   "changedAt": {"options": "9999-12-31T23:59:59.998Z"}})
            switch_to(x)
            for options in ("貓，狗", "貓，狗，魚"):
                set_options(x, options)
                blur(x)
                wait_synced(x)
                x.wait_for_timeout(300)
                assert read_state_file(state_file)["options"] == options
                expect(x.locator("#options")).to_have_value(options)
                expect(x.locator("#sync-note")).to_have_text(SYNC_SHARED)

            ahead = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() + 600))
            write({"version": 2, "updatedAt": ahead, "zhuyin": f"ㄇㄠ，ㄍㄡ{T3}", "options": "貓，狗", "settings": settings,
                   "changedAt": {k: ahead for k in fields}})
            switch_to(x)
            # x 的玩家選擇區是用上面最後一毫秒的時間存的（比換上的檔案「新」），換上的檔案又是 x 上次看過以後才寫的：問；選換上的檔案
            expect(x.locator("#choose-overlay")).to_be_visible()
            assert chooser_rows(x, "file") == {"zhuyin": f"ㄇㄠ，ㄍㄡ{T3}", "options": "貓，狗"}
            x.click("#choose-file-btn")
            expect(x.locator("#choose-overlay")).to_be_hidden()
            switch_to(y)
            expect(y.locator("#choose-overlay")).to_be_hidden()
            type_at_end(x, "#zhuyin", "，ㄚ")
            blur(x)
            wait_synced(x)
            y.wait_for_timeout(1100)
            type_at_end(y, "#zhuyin", "，ㄧ")  # 比較晚打的；y 沒有切回來過
            blur(y)
            wait_synced(y)
            y.wait_for_timeout(300)
            assert read_state_file(state_file)["zhuyin"] == f"ㄇㄠ，ㄍㄡ{T3}，ㄧ"
            expect(y.locator("#zhuyin")).to_have_value(f"ㄇㄠ，ㄍㄡ{T3}，ㄧ")
            switch_to(x)
            expect(x.locator("#zhuyin")).to_have_value(f"ㄇㄠ，ㄍㄡ{T3}，ㄧ")

            for page, guard in ((x, guard_x), (y, guard_y)):
                guard.verify(page)
                page.context.close()
            log = list(srv.log)
        assert "PUT /api/state 500" not in log
        # 另外開一個 server.py（還沒讀過好的存檔）
        write({"version": 2, "updatedAt": "1969-07-20T20:17:00.000Z", "zhuyin": "ㄌㄨㄣˊ", "options": "輪", "settings": settings})
        with state_server(state_file) as srv:
            z, guard_z = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            z.goto(f"{srv.base}/?test=1")
            expect(z.locator("#sync-note")).to_have_text(SYNC_SHARED)
            set_options(z, "八")
            blur(z)
            wait_synced(z)
            assert read_state_file(state_file)["options"] == "八"
            guard_z.verify(z)
            z.context.close()
            log = list(srv.log)
        assert log[-2:] == ["GET /api/state 204", "PUT /api/state 200"], log
        assert any("格式不對" in line for line in log), log


def old_static_version(dest: Path) -> Path:
    """還沒有 server.py 的版本（像 791df94）的遊戲資料夾：index.html 直接載入 src/main.js，沒有存檔的 <meta>；
    main.js、styles.css 換成認得出來的舊版。檔案的修改時間是一天前（瀏覽器會把它們放在快取裡好幾個小時）。"""
    dest.mkdir()
    for name in ("index.html", "styles.css", "favicon.svg"):
        shutil.copy2(APP_DIR / name, dest / name)
    shutil.copytree(APP_DIR / "src", dest / "src")
    html = (APP_DIR / "index.html").read_text(encoding="utf-8")
    html = html.replace('<script type="module" src="src/boot.js"></script>', '<script type="module" src="src/main.js"></script>')
    html = html.replace('<meta name="zhuyin-drop-state" content="local">\n', "").replace('<meta name="zhuyin-drop-cache" content="">\n', "")
    html = html.replace('<body class="booting">', "<body>")
    assert "boot.js" not in html and "zhuyin-drop-" not in html
    (dest / "index.html").write_text(html, encoding="utf-8")
    (dest / "src" / "main.js").write_text("window.__oldVersion = true;\n", encoding="utf-8")
    (dest / "src" / "boot.js").unlink(missing_ok=True)
    (dest / "styles.css").write_text((APP_DIR / "styles.css").read_text(encoding="utf-8") + "\nbody { --old-version: 1; }\n", encoding="utf-8")
    day_ago = time.time() - 86400
    for path in dest.rglob("*"):
        os.utime(path, (day_ago, day_ago))
    return dest


def scenario_sync_upgrade_from_static_version(browser: Browser, base: str) -> None:
    """還沒有 server.py 的版本（run.sh 是 python3 -m http.server）換成這一版：瀏覽器快取裡還有舊的頁面和 JS。
    打開時是快取裡的舊版；按一般的重新整理就換成這一版（快取裡的舊 JS、CSS 都換掉），
    舊版留在 localStorage 的內容存進 saved-state.json：存檔裡沒有人改過的區直接補進去，別的瀏覽器先改了的區問要用哪一份
    （畫面上先是存檔的）；選了遊戲資料夾的以後就是 Edge 打的。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        old = old_static_version(Path(tmp) / "old")
        # 不用 new_page()：context.route() 會關掉 HTTP 快取（Guard 還是會抓對外請求）
        chrome = browser.new_context(locale="zh-TW", viewport={"width": 1280, "height": 800})
        page = chrome.new_page()
        with serve(handler=PlainHttpServerHandler, directory=old) as static_base:
            page.goto(f"{static_base}/?test=1")
            page.wait_for_function("() => window.__oldVersion === true")
            # 舊版存的內容（只有內容，沒有 sync，也沒有 zhuyinDrop.sync）
            mine = {"zhuyin": f"ㄇㄠ，ㄍㄡ{T3}", "options": "貓，狗", "settings": {"fallSeconds": 14, "totalBlocks": None, "sound": True, "optionOrder": "shuffle"}}
            page.evaluate("(v3) => localStorage.setItem('zhuyinDrop.v3', JSON.stringify(v3))", mine)
            page.close()
            port = int(static_base.rsplit(":", 1)[1])
        with state_server(state_file, port=port) as srv:
            # 先用另一個瀏覽器打開（預設內容），只改掉方塊區：存檔裡的其他區還是沒有人改過的預設內容
            edge, guard_e = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            edge.goto(f"{srv.base}/?test=1")
            expect(edge.locator("#sync-note")).to_have_text(SYNC_SHARED)
            set_zhuyin(edge, f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}")
            blur(edge)
            wait_synced(edge)
            # 原本的瀏覽器：打開時還是快取裡的舊版
            page = chrome.new_page()
            guard = Guard(page, srv.base)
            page.goto(f"{srv.base}/?test=1")
            page.wait_for_function("() => window.__oldVersion === true")
            assert page.evaluate("window.__zhuyinDrop") is None
            # 一般的重新整理：換成這一版（快取裡的舊檔案都換掉）
            page.reload()
            page.wait_for_function("() => document.querySelector('#sync-note') && !document.querySelector('#sync-note').hidden", timeout=15000)
            expect(page.locator("#sync-note")).to_have_text(SYNC_SHARED)
            wait_synced(page)
            assert page.evaluate("window.__oldVersion") is None, "the cached old main.js did not run"
            assert page.evaluate("getComputedStyle(document.body).getPropertyValue('--old-version')") == "", "the cached old styles.css is gone"
            expect(page.locator("#boot-note")).to_be_hidden()
            expected = {"zhuyin": f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}", "options": "貓，狗", "settings": mine["settings"]}
            assert read_state_file(state_file) == {"version": 2, **expected}
            assert setup_values(page) == {"zhuyin": expected["zhuyin"], "options": "貓，狗", "fall": "14", "total": "10", "order": "shuffle", "sound": True}
            # 掉方塊區：Edge 用新版打的和 Chrome 舊版留下的不一樣，看不出哪一個比較晚 → 問；這次選遊戲資料夾的（Edge 打的）
            expect(page.locator("#choose-overlay")).to_be_visible()
            assert chooser_rows(page, "mine") == {"zhuyin": mine["zhuyin"], "options": "貓，狗"}
            assert chooser_rows(page, "file") == {"zhuyin": expected["zhuyin"], "options": "貓，狗"}
            page.click("#choose-file-btn")
            expect(page.locator("#choose-overlay")).to_be_hidden()
            assert read_state_file(state_file) == {"version": 2, **expected}
            switch_to(edge)
            expect(edge.locator("#options")).to_have_value("貓，狗")
            # 之後再打開：直接是這一版
            again = chrome.new_page()
            again.goto(f"{srv.base}/?test=1")
            expect(again.locator("#sync-note")).to_have_text(SYNC_SHARED)
            assert again.evaluate("document.querySelector('meta[name=\"zhuyin-drop-cache\"]').content") == ""
            guard.verify(page)
            guard_e.verify(edge)
            chrome.close()
            edge.context.close()


def static_era_content(browser: Browser, old: Path, contents: dict, port: int = 0) -> tuple[int, dict]:
    """用還沒有 server.py 的版本（像以前的 run.sh：python3 -m http.server）打開，每個瀏覽器在 localStorage 留下自己的內容。
    contents：{名字: zhuyinDrop.v3}，一個名字一個瀏覽器。回傳 (port, {名字: browser context})；
    這些 context 用了 route()，不用 HTTP 快取（換成這一版以後直接是這一版）。"""
    contexts = {}
    with serve(port, handler=PlainHttpServerHandler, directory=old) as static_base:
        for name, v3 in contents.items():
            page, _guard = new_page(browser, static_base, viewport={"width": 1280, "height": 800})
            page.goto(f"{static_base}/?test=1")
            page.wait_for_function("() => window.__oldVersion === true")
            page.evaluate("(v3) => localStorage.setItem('zhuyinDrop.v3', JSON.stringify(v3))", v3)
            page.close()
            contexts[name] = page.context
        return int(static_base.rsplit(":", 1)[1]), contexts


def open_upgraded(context, srv) -> tuple[Page, Guard]:
    page = context.new_page()
    guard = Guard(page, srv.base)
    page.goto(f"{srv.base}/?test=1")
    expect(page.locator("#sync-note")).to_have_text(SYNC_SHARED)
    wait_synced(page)
    return page, guard


def scenario_sync_upgrade_two_static_browsers(browser: Browser, base: str) -> None:
    """還沒有 server.py 的版本時，Chrome 和 Edge 各自打了不一樣的內容（只存在各自的 localStorage）。換成這一版以後：
    先打開的 Chrome 的內容存進 saved-state.json；之後打開的 Edge 不會換掉它：畫面上是存檔的，問要用哪一份（這次選遊戲資料夾的），
    切回 Chrome 時也還是它的。整個資料夾（有 saved-state.json）複製到筆電，筆電的瀏覽器也有舊版的內容：一樣問，選複製過來的。"""
    settings = {"fallSeconds": 14, "totalBlocks": None, "sound": True, "optionOrder": "shuffle"}
    chrome_old = {"zhuyin": f"ㄇㄠ，ㄍㄡ{T3}", "options": "貓，狗", "settings": settings}
    edge_old = {"zhuyin": "ㄅㄚ，ㄇㄚ", "options": "八，媽", "settings": {**settings, "fallSeconds": 12}}
    chrome_values = {"zhuyin": chrome_old["zhuyin"], "options": "貓，狗", "fall": "14", "total": "10", "order": "shuffle", "sound": True}
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        old = old_static_version(Path(tmp) / "old")
        state_file = Path(tmp) / "saved-state.json"
        port, ctx = static_era_content(browser, old, {"chrome": chrome_old, "edge": edge_old})
        with state_server(state_file, port=port) as srv:
            chrome, guard_c = open_upgraded(ctx["chrome"], srv)
            assert read_state_file(state_file) == {"version": 2, **chrome_old}
            edge, guard_e = open_upgraded(ctx["edge"], srv)
            assert setup_values(edge) == chrome_values, "Edge shows the saved lists, not its old ones"
            assert read_state_file(state_file) == {"version": 2, **chrome_old}
            expect(edge.locator("#choose-overlay")).to_be_visible()
            assert chooser_rows(edge, "mine") == {"zhuyin": "ㄅㄚ，ㄇㄚ", "options": "八，媽"}
            assert chooser_rows(edge, "file") == {"zhuyin": chrome_old["zhuyin"], "options": "貓，狗"}
            edge.click("#choose-file-btn")
            expect(edge.locator("#choose-overlay")).to_be_hidden()
            assert setup_values(edge) == chrome_values
            switch_to(chrome)
            assert setup_values(chrome) == chrome_values
            assert read_state_file(state_file) == {"version": 2, **chrome_old}
            guard_c.verify(chrome)
            guard_e.verify(edge)
        # 筆電：複製過來的資料夾（有 saved-state.json），筆電的瀏覽器也用過舊版
        laptop_file = Path(tmp) / "laptop" / "saved-state.json"
        laptop_file.parent.mkdir()
        shutil.copy2(state_file, laptop_file)
        laptop_port, laptop_ctx = static_era_content(browser, old, {"laptop": edge_old})
        with state_server(laptop_file, port=laptop_port) as srv:
            laptop, guard_l = open_upgraded(laptop_ctx["laptop"], srv)
            assert setup_values(laptop) == chrome_values
            assert read_state_file(laptop_file) == {"version": 2, **chrome_old}
            expect(laptop.locator("#choose-overlay")).to_be_visible()
            laptop.click("#choose-file-btn")
            expect(laptop.locator("#choose-overlay")).to_be_hidden()
            assert setup_values(laptop) == chrome_values
            assert read_state_file(laptop_file) == {"version": 2, **chrome_old}
            guard_l.verify(laptop)
        for context in (*ctx.values(), *laptop_ctx.values()):
            context.close()


def chooser_rows(page: Page, side: str) -> dict:
    """「要用哪一份？」對話框的一邊（mine：這個瀏覽器的，file：遊戲資料夾的）列出來的欄位 → 文字。"""
    return page.evaluate(
        "(id) => Object.fromEntries(Array.from(document.querySelectorAll('#' + id + ' dd')).map((d) => [d.dataset.field, d.textContent]))",
        f"choose-{side}",
    )


def scenario_sync_ask_which_old_list(browser: Browser, base: str) -> None:
    """還沒有 server.py 的版本時，常用的 Chrome 和只試過一次的 Edge 各有自己的清單。換成這一版以後 Chrome 還在跑快取裡的舊版，
    Edge 先打開新版，它的舊清單變成存檔。Chrome 換成新版時不會不聲不響地用 Edge 的：對話框把兩份都列出來
    （設定畫面的其他地方不能用，Esc 關不掉；窄的手機畫面也放得下），沒有人改過的落下時間直接補進去。
    選「用這個瀏覽器的」才存進去；Edge 切回來就是 Chrome 的，之後再打開也不會再問。"""
    settings = {"fallSeconds": 14, "totalBlocks": None, "sound": True, "optionOrder": "shuffle"}
    chrome_old = {"zhuyin": f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}", "options": "貓，狗，魚", "settings": settings}
    edge_old = {"zhuyin": "ㄅㄚ", "options": "八", "settings": {**settings, "fallSeconds": 12}}
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        old = old_static_version(Path(tmp) / "old")
        state_file = Path(tmp) / "saved-state.json"
        port, ctx = static_era_content(browser, old, {"chrome": chrome_old, "edge": edge_old})
        with state_server(state_file, port=port) as srv:
            edge, guard_e = open_upgraded(ctx["edge"], srv)
            expect(edge.locator("#choose-overlay")).to_be_hidden()
            assert read_state_file(state_file) == {"version": 2, **edge_old}
            chrome, guard_c = open_upgraded(ctx["chrome"], srv)
            overlay = chrome.locator("#choose-overlay")
            expect(overlay).to_be_visible()
            expect(chrome.locator("#choose-title")).to_have_text("這個瀏覽器有以前版本的清單，要用哪一份？")
            assert chooser_rows(chrome, "mine") == {"zhuyin": chrome_old["zhuyin"], "options": "貓，狗，魚"}
            assert chooser_rows(chrome, "file") == {"zhuyin": "ㄅㄚ", "options": "八"}
            # 畫面上先是存檔的（和 Edge 一樣）；Chrome 的那一份沒有送出，也沒有不見
            assert setup_values(chrome)["zhuyin"] == "ㄅㄚ"
            assert read_state_file(state_file) == {"version": 2, **edge_old, "settings": settings}, "the slider nobody changed is filled in"
            # 一定要選一份：設定畫面不能用、Esc 關不掉
            assert chrome.evaluate("document.getElementById('zhuyin').closest('[inert]') !== null")
            assert chrome.evaluate("document.getElementById('choose-overlay').contains(document.activeElement)")
            chrome.keyboard.press("Escape")
            expect(overlay).to_be_visible()
            # 同一個瀏覽器再開一個分頁：一打開就問（兩份都還在），焦點在對話框裡
            tab2 = ctx["chrome"].new_page()
            guard_t2 = Guard(tab2, srv.base)
            tab2.goto(f"{srv.base}/?test=1")
            wait_synced(tab2)
            expect(tab2.locator("#choose-overlay")).to_be_visible()
            assert chooser_rows(tab2, "mine") == chooser_rows(chrome, "mine")
            assert tab2.evaluate("document.getElementById('choose-overlay').contains(document.activeElement)")
            chrome.bring_to_front()
            chrome.set_viewport_size({"width": 360, "height": 640})
            assert chrome.evaluate("(() => { const o = document.getElementById('choose-overlay'); return o.scrollWidth <= o.clientWidth; })()")
            shot(chrome, "choose-old-list-phone")
            chrome.set_viewport_size({"width": 1280, "height": 800})
            shot(chrome, "choose-old-list")
            chrome.click("#choose-mine-btn")
            expect(overlay).to_be_hidden()
            wait_synced(chrome)
            assert read_state_file(state_file) == {"version": 2, **chrome_old}
            assert setup_values(chrome)["zhuyin"] == chrome_old["zhuyin"]
            expect(tab2.locator("#choose-overlay")).to_be_hidden()  # 選了一次，另一個分頁也不再問
            expect(tab2.locator("#zhuyin")).to_have_value(chrome_old["zhuyin"])
            assert chrome.evaluate("document.querySelector('[inert]') === null"), "the setup screen works again"
            switch_to(edge)
            expect(edge.locator("#zhuyin")).to_have_value(chrome_old["zhuyin"])
            expect(edge.locator("#options")).to_have_value("貓，狗，魚")
            expect(edge.locator("#choose-overlay")).to_be_hidden()
            again = ctx["chrome"].new_page()
            guard_a = Guard(again, srv.base)
            again.goto(f"{srv.base}/?test=1")
            wait_synced(again)
            expect(again.locator("#choose-overlay")).to_be_hidden()
            assert read_state_file(state_file) == {"version": 2, **chrome_old}
            for page, guard in ((chrome, guard_c), (edge, guard_e), (again, guard_a), (tab2, guard_t2)):
                guard.verify(page)
        for context in ctx.values():
            context.close()


def scenario_sync_folder_replaced(browser: Browser, base: str) -> None:
    """整個遊戲資料夾換成新版（Finder 的「取代」：saved-state.json 跟著不見了）。很久沒用的 Edge 先打開
    （run.sh 印的網址打開的是預設的瀏覽器），它比較舊的清單變成存檔。之後打開常用的 Chrome：
    落下時間（存檔裡沒有人改過）留著 Chrome 的，兩個區問用哪一份；選 Chrome 的以後到處都是 Chrome 的。
    反過來 Chrome 先打開：Edge 直接用存檔的（Chrome 的），不用問。"""
    for edge_first in (True, False):
        with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
            state_file = Path(tmp) / "saved-state.json"
            with state_server(state_file) as srv:
                port = srv.port
                edge, guard_e = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
                edge.goto(f"{srv.base}/?test=1")
                set_zhuyin(edge, "ㄅㄚ")
                set_options(edge, "八")
                blur(edge)
                wait_synced(edge)
                chrome, guard_c = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
                chrome.goto(f"{srv.base}/?test=1")
                set_zhuyin(chrome, "ㄅㄚ，ㄇㄚ")
                set_options(chrome, "八，媽")
                set_fall(chrome, 14)
                blur(chrome)
                wait_synced(chrome)
                newest = read_state_file(state_file)
                guard_e.verify(edge)
                guard_c.verify(chrome)
                edge.close()
                chrome.close()
            state_file.unlink()  # 資料夾換掉了
            with state_server(state_file, port=port) as srv:
                order = [edge.context, chrome.context] if edge_first else [chrome.context, edge.context]
                first = order[0].new_page()
                guard_1 = Guard(first, srv.base)
                first.goto(f"{srv.base}/?test=1")
                wait_synced(first)
                second = order[1].new_page()
                guard_2 = Guard(second, srv.base)
                second.goto(f"{srv.base}/?test=1")
                wait_synced(second)
                c = second if edge_first else first
                e = first if edge_first else second
                if edge_first:
                    overlay = c.locator("#choose-overlay")
                    expect(overlay).to_be_visible()
                    expect(c.locator("#choose-title")).to_have_text("遊戲資料夾的存檔比這個瀏覽器的舊，要用哪一份？")
                    assert chooser_rows(c, "mine") == {"zhuyin": "ㄅㄚ，ㄇㄚ", "options": "八，媽"}
                    assert chooser_rows(c, "file") == {"zhuyin": "ㄅㄚ", "options": "八"}
                    saved = read_state_file(state_file)
                    assert (saved["zhuyin"], saved["options"], saved["settings"]["fallSeconds"]) == ("ㄅㄚ", "八", 14), saved
                    c.click("#choose-mine-btn")
                    expect(overlay).to_be_hidden()
                    wait_synced(c)
                else:
                    expect(e.locator("#choose-overlay")).to_be_hidden()
                assert read_state_file(state_file) == newest, edge_first
                switch_to(e)
                assert (setup_values(e)["zhuyin"], setup_values(e)["options"], setup_values(e)["fall"]) == ("ㄅㄚ，ㄇㄚ", "八，媽", "14"), edge_first
                expect(e.locator("#choose-overlay")).to_be_hidden()
                assert (setup_values(c)["zhuyin"], setup_values(c)["fall"]) == ("ㄅㄚ，ㄇㄚ", "14")
                for page, guard in ((first, guard_1), (second, guard_2)):
                    guard.verify(page)
            edge.context.close()
            chrome.context.close()


def scenario_sync_backups(browser: Browser, base: str) -> None:
    """saved-state-backups/：改了內容的存檔才做備份。打了字又刪掉、音效按兩下、滑桿移過去又移回來也會存（修改的時間比較新），
    但不做備份：內容不一樣的舊備份不會被和現在一樣的內容擠掉。
    之後 saved-state.json 不見了（搬走了）：啟動時說最新的備份沒有最後一次存的修改、不用還原；
    照著用這個瀏覽器打開遊戲，最後的內容存回 saved-state.json，不用問。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        folder = Path(tmp) / "saved-state-backups"

        def backups() -> list[Path]:
            return sorted(folder.iterdir())

        def backup_lists() -> list[str]:
            return [json.loads(p.read_text(encoding="utf-8"))["zhuyin"] for p in backups()]

        words = ["ㄇㄠ", f"ㄍㄡ{T3}", f"ㄩ{T2}", f"ㄋㄧㄠ{T3}", f"ㄋㄧㄡ{T2}", f"ㄧㄤ{T2}"]
        lists = ["，".join(words[: i + 1]) for i in range(len(words))]
        with state_server(state_file) as srv:
            port = srv.port
            page, guard = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            page.goto(f"{srv.base}/?test=1")
            set_options(page, "貓，狗，魚，鳥，牛，羊")
            blur(page)
            wait_synced(page)
            for text_ in lists:
                set_zhuyin(page, text_)
                blur(page)
                wait_synced(page)
            # 每一份是其中一次存檔以前的內容，只留 5 份；最新的一份是最後一次存檔以前的內容。
            # 先刪打字時存的（一組一組加的都是）：被 ㄇㄠ 換掉的預設內容留著
            older = backup_lists()
            assert len(older) == 5 and older[0] == DEFAULT_ZHUYIN and older[-1] == lists[-2], older
            assert set(older[1:]) <= set(lists[:-1]), older
            names = [p.name for p in backups()]
            saved = read_state_file(state_file)
            before = json.loads(state_file.read_text(encoding="utf-8"))["changedAt"]

            def no_change_edit(action) -> None:
                puts = srv.log.count("PUT /api/state 200")
                action()
                blur(page)
                deadline = time.monotonic() + 10
                while srv.log.count("PUT /api/state 200") == puts:
                    assert time.monotonic() < deadline, f"no PUT: {srv.log}"
                    page.wait_for_timeout(50)  # 不是 time.sleep：攔請求的 route 要 Playwright 在跑才會放行
                wait_synced(page)

            def typo() -> None:
                type_at_end(page, "#zhuyin", "ㄚ")
                page.keyboard.press("Backspace")

            def sound_twice() -> None:
                page.click("#sound")
                page.click("#sound")

            def slider_back() -> None:
                page.focus("#fall-time")
                page.keyboard.press("ArrowRight")
                page.keyboard.press("ArrowLeft")

            for action in (typo, sound_twice, slider_back, typo):
                no_change_edit(action)
            after = json.loads(state_file.read_text(encoding="utf-8"))["changedAt"]
            for field in ("zhuyin", "sound", "fallSeconds"):
                assert after[field] > before[field], (field, before, after)  # 存進去了（修改的時間）
            assert read_state_file(state_file) == saved
            assert [p.name for p in backups()] == names, (names, [p.name for p in backups()])
            assert backup_lists() == older, backup_lists()
            guard.verify(page)
            context = page.context
            page.close()

        state_file.rename(Path(tmp) / "moved-away.json")  # 不小心搬走了
        with state_server(state_file, port=port) as srv:
            newest = backups()[-1]
            for piece in (f"最新的備份是 {newest}", "沒有最後一次存的修改", "不用還原備份", "打開遊戲"):
                assert piece in srv.out, srv.out
            assert backup_lists()[-1] == lists[-2], "最新的備份真的沒有最後一次存的修改"
            again = context.new_page()
            guard_again = Guard(again, srv.base)
            again.goto(f"{srv.base}/?test=1")
            # 打開時讀到 204（還沒有存檔）→ 把記著的內容整份存進去
            again.wait_for_function("() => window.__zhuyinDrop.getState().sync.puts > 0", timeout=10000)
            wait_synced(again)
            expect(again.locator("#zhuyin")).to_have_value(lists[-1])
            expect(again.locator("#choose-overlay")).to_be_hidden()
            assert read_state_file(state_file) == saved
            guard_again.verify(again)
        context.close()


def scenario_sync_backups_typed_over(browser: Browser, base: str) -> None:
    """掉方塊區做好清單、馬上全選，一組一組打新的清單，再用畫面鍵盤一個鍵一個鍵按：打字時停 0.5 秒就存一次，每一次都做一份備份，
    但打到一半的內容（檔名後面有秒數）先刪：換掉以前的清單（被換掉一大半，檔名後面沒有秒數）還在備份裡。
    照 README 的「還原」：停掉 server.py，從新的往舊的找第一份沒有秒數的、複製成 saved-state.json，再啟動、重新整理：
    畫面和存檔都是換掉以前的清單。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        folder = Path(tmp) / "saved-state-backups"
        good = f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}，ㄋㄧㄠ{T3}，ㄋㄧㄡ{T2}，ㄧㄤ{T2}"
        options = "貓，狗，魚，鳥，牛，羊"

        def backups() -> list[tuple[str, int | None, str]]:
            """(檔名, 檔名上記的秒數, 掉方塊區)，舊的在前。"""
            out = []
            for p in sorted(folder.iterdir()):
                lived = re.search(r"Z(?:-(\d+)s)?\.json$", p.name).group(1)
                out.append((p.name, None if lived is None else int(lived), json.loads(p.read_text(encoding="utf-8"))["zhuyin"]))
            return out

        with state_server(state_file) as srv:
            port = srv.port
            page, guard = new_page(browser, srv.base, viewport={"width": 1280, "height": 900})
            page.goto(f"{srv.base}/?test=1")
            set_options(page, options)
            blur(page)
            wait_synced(page)
            set_zhuyin(page, good)
            blur(page)
            wait_synced(page)
            page.focus("#zhuyin")
            page.keyboard.press("Control+A")
            for word in (f"ㄏㄨㄛ{T3} ㄔㄜ", f"，ㄆㄧㄥ{T2} ㄍㄨㄛ{T3}", f"，ㄒㄧㄠ{T3} ㄇㄠ"):
                page.keyboard.type(word)
                page.wait_for_timeout(1200)
            page.check("#osk-toggle")
            page.click('#setup-keyboard button[aria-label="逗號（分開每一組）"]')
            page.wait_for_timeout(800)
            for symbol in ("ㄉ", "ㄚ", T4, "ㄒ", "ㄧ", "ㄤ"):
                page.click(f'#setup-keyboard button[data-symbol="{symbol}"]')
                page.wait_for_timeout(800)
            wait_synced(page)
            typed = page.input_value("#zhuyin")
            assert typed == f"ㄏㄨㄛ{T3} ㄔㄜ，ㄆㄧㄥ{T2} ㄍㄨㄛ{T3}，ㄒㄧㄠ{T3} ㄇㄠ，ㄉㄚ{T4}ㄒㄧㄤ", typed
            assert read_state_file(state_file)["zhuyin"] == typed
            puts = srv.log.count("PUT /api/state 200")
            assert puts >= 12, srv.log  # 換掉以後存了 10 次以上：只留 5 份的話一份一份擠，早就沒有換掉以前的清單了
            listed = backups()
            assert len(listed) == 5, listed
            assert listed[-1][2] != good and listed[-1][2].startswith(f"ㄏㄨㄛ{T3} ㄔㄜ"), listed  # 最新的一份：打到一半的新清單
            # README：從新的往舊的找，第一份檔名後面沒有秒數的
            found = [b for b in reversed(listed) if b[1] is None][:1]
            assert found and found[0][2] == good, listed
            assert [b for b in listed if b[2] == good] == found, listed
            guard.verify(page)

        # 還原：1. Ctrl+C（上面的 with 結束）2. 找出那一份 3. 複製成 saved-state.json 4. 再啟動、重新整理
        shutil.copyfile(folder / found[0][0], state_file)
        with state_server(state_file, port=port) as srv:  # 同一個 port：同一個網址，guard 照樣用
            page.reload()
            page.wait_for_function("() => window.__zhuyinDrop.getState().sync.mode === 'server'", timeout=10000)
            wait_synced(page)
            expect(page.locator("#zhuyin")).to_have_value(good)
            expect(page.locator("#options")).to_have_value(options)
            expect(page.locator("#choose-overlay")).to_be_hidden()
            page.wait_for_timeout(1000)
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"]) == (good, options), saved
            guard.verify(page)
        page.context.close()


def scenario_sync_old_tab_after_update(browser: Browser, base: str) -> None:
    """更新以後還開著、沒重新整理的上一版（c6f78c3）分頁：它存不進去，修改只記在 localStorage（zhuyinDrop.sync 記著「還沒存進去」，
    沒有修改的時間）。Edge 在那之前用新版在掉方塊區加了一組，之後才在舊分頁兩個區各加一組。重新整理以後：
    玩家選擇區（之後沒有人改過）直接存進去；掉方塊區兩邊都改了：問，選了舊分頁的那一份才存進去（不會因為猜的時間比較早就不見）。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            edge, guard_e = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            edge.goto(f"{srv.base}/?test=1")
            set_zhuyin(edge, f"ㄇㄠ，ㄍㄡ{T3}")
            set_options(edge, "貓，狗")
            blur(edge)
            wait_synced(edge)
            first = json.loads(state_file.read_text(encoding="utf-8"))
            # Chrome 的上一版分頁（打開時看過這一份存檔）
            chrome, guard_c = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            chrome.goto(f"{srv.base}/favicon.svg")
            base_ms = chrome.evaluate("(t) => Date.parse(t)", first["updatedAt"])
            seen = {"zhuyin": first["zhuyin"], "options": first["options"], "settings": first["settings"]}
            # Edge 加了一組（比舊分頁的修改早）
            type_at_end(edge, "#zhuyin", f"，ㄋㄧㄡ{T2}")
            blur(edge)
            wait_synced(edge)
            screen = {**seen, "zhuyin": f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}", "options": "貓，狗，魚"}
            chrome.evaluate(OLD_TAB_WRITE_JS, screen)
            chrome.evaluate("(s) => localStorage.setItem('zhuyinDrop.sync', JSON.stringify(s))",
                            {"unsynced": True, "base": {**seen, "updatedAt": base_ms}})
            chrome.goto(f"{srv.base}/?test=1")  # 重新整理：換成新版
            wait_synced(chrome)
            overlay = chrome.locator("#choose-overlay")
            expect(overlay).to_be_visible()
            expect(chrome.locator("#choose-title")).to_have_text("這個瀏覽器有以前版本的清單，要用哪一份？")
            assert chooser_rows(chrome, "mine") == {"zhuyin": f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}", "options": "貓，狗，魚"}
            assert chooser_rows(chrome, "file") == {"zhuyin": f"ㄇㄠ，ㄍㄡ{T3}，ㄋㄧㄡ{T2}", "options": "貓，狗，魚"}
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"]) == (f"ㄇㄠ，ㄍㄡ{T3}，ㄋㄧㄡ{T2}", "貓，狗，魚"), saved
            chrome.click("#choose-mine-btn")
            expect(overlay).to_be_hidden()
            wait_synced(chrome)
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"]) == (f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}", "貓，狗，魚"), saved
            switch_to(edge)
            expect(edge.locator("#zhuyin")).to_have_value(f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}")
            guard_e.verify(edge)
            guard_c.verify(chrome)
            edge.context.close()
            chrome.context.close()


def scenario_sync_osk_return(browser: Browser, base: str) -> None:
    """用畫面鍵盤打掉方塊區。另一個瀏覽器加了一組以後，直接按畫面鍵盤的鍵回到這個視窗：focus 事件和按鍵的 pointerdown 一起來，
    存檔還沒讀到，按的鍵接在舊的內容上。讀到存檔時別的瀏覽器加的那一組也留著（按的鍵接在它後面）。
    按鍵比 focus 事件早到（離開過視窗以後的第一次存檔先讀存檔）也一樣。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            a, guard_a = new_page(browser, srv.base, viewport={"width": 1280, "height": 900})
            a.goto(f"{srv.base}/?test=1")
            set_options(a, "貓，狗，魚，牛，馬")
            set_zhuyin(a, f"ㄇㄠ，ㄍㄡ{T3}")
            a.check("#osk-toggle")
            comma = '#setup-keyboard button[aria-label="逗號（分開每一組）"]'

            def key(page: Page, symbol: str) -> None:
                page.click(f'#setup-keyboard button[data-symbol="{symbol}"]')

            a.click(comma)
            key(a, "ㄩ")
            key(a, T2)
            wait_synced(a)
            assert read_state_file(state_file)["zhuyin"] == f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}"
            a.evaluate("window.dispatchEvent(new Event('blur'))")  # 切到另一個瀏覽器
            b, guard_b = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            b.goto(f"{srv.base}/?test=1")
            wait_synced(b)
            type_at_end(b, "#zhuyin", f"，ㄋㄧㄡ{T2}")
            blur(b)
            wait_synced(b)
            # 按 A 的畫面鍵盤的「，」回到 A：focus 和 pointerdown 在同一個 task 裡（存檔的 GET 一定還沒回來）
            a.evaluate("""(sel) => {
              window.dispatchEvent(new Event('focus'));
              const key = document.querySelector(sel);
              const init = { bubbles: true, cancelable: true, pointerType: 'mouse', button: 0, isPrimary: true, pointerId: 1 };
              key.dispatchEvent(new PointerEvent('pointerdown', init));
              key.dispatchEvent(new PointerEvent('pointerup', init));
            }""", comma)
            expect(a.locator("#zhuyin")).to_have_value(f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}，ㄋㄧㄡ{T2}，")
            key(a, "ㄇ")
            key(a, "ㄚ")
            wait_synced(a)
            want = f"ㄇㄠ，ㄍㄡ{T3}，ㄩ{T2}，ㄋㄧㄡ{T2}，ㄇㄚ"
            assert read_state_file(state_file)["zhuyin"] == want
            switch_to(b)
            expect(b.locator("#zhuyin")).to_have_value(want)
            # 反過來：按鍵比 focus 事件早到
            a.evaluate("window.dispatchEvent(new Event('blur'))")
            type_at_end(b, "#zhuyin", "，ㄋㄧㄡ")
            blur(b)
            wait_synced(b)
            a.click(comma)
            a.evaluate("window.dispatchEvent(new Event('focus'))")
            want = f"{want}，ㄋㄧㄡ，"
            expect(a.locator("#zhuyin")).to_have_value(want)
            key(a, "ㄋ")
            wait_synced(a)
            assert read_state_file(state_file)["zhuyin"] == f"{want}ㄋ"
            guard_a.verify(a)
            guard_b.verify(b)
            a.context.close()
            b.context.close()


#: 設定的預設值（src/storage.js 的 DEFAULT_SETTINGS）。
DEFAULT_SETTINGS = {"fallSeconds": 12, "totalBlocks": None, "sound": True, "optionOrder": "shuffle"}
SYNC_FIELDS = ("zhuyin", "options", "fallSeconds", "totalBlocks", "sound", "optionOrder")
DAY_MS = 86_400_000


def put_storage(page: Page, base: str, items: dict) -> None:
    """遊戲還沒打開以前，在這個網址的 localStorage 放以前的版本留下的資料（favicon.svg 是同一個網站，不跑遊戲的 JS）。"""
    page.goto(f"{base}/favicon.svg")
    page.evaluate("(items) => { for (const [k, v] of Object.entries(items)) localStorage.setItem(k, JSON.stringify(v)); }", items)


def c6f78c3_storage(state: dict, seen_ms: int) -> dict:
    """c6f78c3（第一個有 server.py 的版本）留下的 localStorage：zhuyinDrop.v3 只有內容，zhuyinDrop.sync 記著最後看過的存檔
    （它的 updatedAt；沒有還沒存進去的修改）。"""
    return {"zhuyinDrop.v3": state, "zhuyinDrop.sync": {"unsynced": False, "base": {**state, "updatedAt": seen_ms}}}


def b8503d7_storage(state: dict) -> dict:
    """901c09e–b8503d7 留下的 localStorage：zhuyinDrop.v3 有 sync，每個欄位的時間都是 0（version 1 的存檔來的，沒有修改時間）。"""
    return {"zhuyinDrop.v3": {**state, "sync": {"times": {k: 0 for k in SYNC_FIELDS}, "revs": {k: 1 for k in SYNC_FIELDS}, "pending": []}}}


def iso_ms(ms: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ms // 1000)) + f".{ms % 1000:03d}Z"


def scenario_sync_folder_replaced_old_lists(browser: Browser, base: str) -> None:
    """以前的版本（c6f78c3 和之後幾版）留下的清單沒有修改的時間。Edge 只在很久以前打開過一次（ㄅㄚ／八），之後一直用 Chrome
    （ㄅㄚ，ㄇㄚ／八，媽），更新了一次（Chrome 打開過）但沒有再改清單。下一版是整個資料夾拖過去「取代」的（saved-state.json 跟著不見了），
    先打開的是 Edge：它的舊清單變成存檔。Chrome 打開時不會不聲不響地換成 Edge 的：兩份都沒有修改時間、看不出哪一份比較新 → 問，
    選 Chrome 的以後到處都是 Chrome 的。"""
    edge_state = {"zhuyin": "ㄅㄚ", "options": "八", "settings": DEFAULT_SETTINGS}
    chrome_state = {"zhuyin": "ㄅㄚ，ㄇㄚ", "options": "八，媽", "settings": DEFAULT_SETTINGS}
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            now_ms = int(time.time() * 1000)
            edge, guard_e = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            put_storage(edge, srv.base, c6f78c3_storage(edge_state, now_ms - 30 * DAY_MS))
            chrome, guard_c = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            put_storage(chrome, srv.base, b8503d7_storage(chrome_state))
            edge.goto(f"{srv.base}/?test=1")
            wait_synced(edge)
            expect(edge.locator("#choose-overlay")).to_be_hidden()
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"]) == ("ㄅㄚ", "八"), saved
            chrome.goto(f"{srv.base}/?test=1")
            wait_synced(chrome)
            overlay = chrome.locator("#choose-overlay")
            expect(overlay).to_be_visible()
            expect(chrome.locator("#choose-title")).to_have_text("這個瀏覽器的內容和遊戲資料夾的存檔不一樣，要用哪一份？")
            assert chooser_rows(chrome, "mine") == {"zhuyin": "ㄅㄚ，ㄇㄚ", "options": "八，媽"}
            assert chooser_rows(chrome, "file") == {"zhuyin": "ㄅㄚ", "options": "八"}
            # 畫面上先是存檔的；Chrome 的那一份沒有送出，也沒有不見
            assert (setup_values(chrome)["zhuyin"], setup_values(chrome)["options"]) == ("ㄅㄚ", "八")
            assert read_state_file(state_file) == saved
            chrome.click("#choose-mine-btn")
            expect(overlay).to_be_hidden()
            wait_synced(chrome)
            saved = read_state_file(state_file)
            assert (saved["zhuyin"], saved["options"]) == ("ㄅㄚ，ㄇㄚ", "八，媽"), saved
            switch_to(edge)
            expect(edge.locator("#zhuyin")).to_have_value("ㄅㄚ，ㄇㄚ")
            expect(edge.locator("#options")).to_have_value("八，媽")
            expect(edge.locator("#choose-overlay")).to_be_hidden()
            guard_e.verify(edge)
            guard_c.verify(chrome)
            edge.context.close()
            chrome.context.close()


def scenario_sync_old_setting_put_back(browser: Browser, base: str) -> None:
    """c6f78c3 的時候 Chrome 關了音效，Edge 那時候打開過一次（看到音效關著），之後 Chrome 又把音效打開（預設值）。
    把新版的檔案複製到原本的資料夾（saved-state.json 還是 c6f78c3 寫的 version 1，沒有修改時間）。Edge 先打開、Chrome 先打開都一樣：
    音效是開的（Chrome 最後改的），不會換回 Edge 看過的「關」，也不用問。"""
    lists = {"zhuyin": "ㄅㄚ，ㄇㄚ", "options": "八，媽"}
    for edge_first in (True, False):
        with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
            state_file = Path(tmp) / "saved-state.json"
            now_ms = int(time.time() * 1000)
            state_file.write_text(json.dumps({"version": 1, "updatedAt": iso_ms(now_ms - DAY_MS), **lists, "settings": DEFAULT_SETTINGS},
                                             ensure_ascii=False), encoding="utf-8")
            with state_server(state_file) as srv:
                edge, guard_e = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
                put_storage(edge, srv.base, c6f78c3_storage({**lists, "settings": {**DEFAULT_SETTINGS, "sound": False}}, now_ms - 3 * DAY_MS))
                chrome, guard_c = new_page(browser, srv.base, viewport={"width": 1280, "height": 800})
                put_storage(chrome, srv.base, c6f78c3_storage({**lists, "settings": DEFAULT_SETTINGS}, now_ms - DAY_MS))
                first, second = (edge, chrome) if edge_first else (chrome, edge)
                for page in (first, second):
                    page.goto(f"{srv.base}/?test=1")
                    wait_synced(page)
                switch_to(first)
                for page in (edge, chrome):
                    assert page.is_checked("#sound"), edge_first
                    expect(page.locator("#choose-overlay")).to_be_hidden()
                saved = json.loads(state_file.read_text(encoding="utf-8"))
                assert (saved["version"], saved["settings"]["sound"]) == (1, True), saved
                assert "PUT" not in guard_e.state_requests() + guard_c.state_requests(), "nothing to save"
                guard_e.verify(edge)
                guard_c.verify(chrome)
                edge.context.close()
                chrome.context.close()


def scenario_sync_server_stopped_after_switching(browser: Browser, base: str) -> None:
    """改好清單以後切到終端機把 run.sh 停掉（遊戲的視窗失焦），回到遊戲的分頁再改：狀態是「存到遊戲資料夾失敗，會再試一次」，
    不會一直顯示「已存到遊戲資料夾」。run.sh 再啟動以後切回來就存進去。"""
    with tempfile.TemporaryDirectory(prefix="zhuyin-e2e-state-") as tmp:
        state_file = Path(tmp) / "saved-state.json"
        with state_server(state_file) as srv:
            page, guard = new_unrouted_page(browser, srv.base, viewport={"width": 1280, "height": 800})
            page.goto(f"{srv.base}/?test=1")
            set_zhuyin(page, f"ㄇㄠ，ㄍㄡ{T3}")
            set_options(page, "貓，狗")
            blur(page)
            wait_synced(page)
            port = srv.port
            page.evaluate("window.dispatchEvent(new Event('blur'))")  # 切到終端機
        guard.expected.append((STATE_REFUSED, f"{srv.base}/api/state"))
        page.evaluate("window.dispatchEvent(new Event('focus'))")  # 回到遊戲的視窗
        type_at_end(page, "#options", "，魚")
        blur(page)
        expect(page.locator("#sync-note")).to_have_text(SYNC_FAILED)
        type_at_end(page, "#options", "，牛")
        blur(page)
        page.wait_for_timeout(1500)
        expect(page.locator("#sync-note")).to_have_text(SYNC_FAILED)
        assert read_state_file(state_file)["options"] == "貓，狗"
        with state_server(state_file, port=port):
            switch_to(page)
            expect(page.locator("#sync-note")).to_have_text(SYNC_SHARED)
            assert read_state_file(state_file)["options"] == "貓，狗，魚，牛"
            guard.verify(page)
            page.context.close()


def scenario_file_url(browser: Browser, base: str) -> None:
    """直接打開 index.html（file://）：瀏覽器不載入 ES modules。設定畫面不顯示（打的字不會存起來），
    過一下子顯示要用 run.sh 打開的說明；平常載入時說明不會出現。"""
    context = browser.new_context(locale="zh-TW", viewport={"width": 1280, "height": 800})
    page = context.new_page()
    page.goto((APP_DIR / "index.html").as_uri())
    expect(page.locator("h1")).to_have_text("注音方塊雨")
    assert page.evaluate("getComputedStyle(document.getElementById('boot-note')).visibility") == "hidden", "not right away"
    expect(page.locator("#zhuyin")).to_be_hidden()
    expect(page.locator("#start")).to_be_hidden()
    expect(page.locator("#boot-note")).to_be_visible(timeout=5000)
    expect(page.locator("#boot-note")).to_contain_text("run.sh")
    expect(page.locator("#zhuyin")).to_be_hidden()
    shot(page, "file-url")
    context.close()
    # 平常（用網址打開）：說明一直不會出現
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1")
    expect(page.locator("#zhuyin")).to_be_visible()
    page.wait_for_timeout(2500)
    expect(page.locator("#boot-note")).to_be_hidden()
    guard.verify(page)
    page.context.close()


def scenario_sync_fallback_static(browser: Browser, base: str) -> None:
    """純靜態伺服器（沒有存檔 server，像舊的 python -m http.server 或 Harmony）：只存在這個瀏覽器，遊戲照樣能玩。

    頁面不是 server.py 送的，所以完全不連 api/state：沒有 404，console 也沒有任何錯誤。
    """
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=3&timescale=6")
    expect(page.locator("#sync-note")).to_have_text(SYNC_LOCAL)
    assert sync_state(page)["mode"] == "local"
    page.locator("#sync-note").scroll_into_view_if_needed()
    shot(page, "setup-sync-local")
    set_zhuyin(page, "ㄇㄠ，ㄍㄡˇ")
    set_options(page, "貓，狗")
    page.uncheck("#sound")
    blur(page)
    page.wait_for_timeout(800)
    assert saved_v3(page)["zhuyin"] == "ㄇㄠ，ㄍㄡˇ"
    page.evaluate("window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange'))")
    page.wait_for_timeout(300)
    assert guard.state_requests() == [], guard.state_requests()
    reload(page)
    expect(page.locator("#sync-note")).to_have_text(SYNC_LOCAL)
    assert page.input_value("#zhuyin") == "ㄇㄠ，ㄍㄡˇ" and not page.is_checked("#sound")
    win_short_game(page)
    expect(page.locator("#sync-note")).to_have_text(SYNC_LOCAL)
    assert guard.state_requests() == [], "a static host never gets an api/state request"
    assert guard.expected_seen == [] and not guard.problems, guard.problems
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
    expect(page.locator("#board .block .block-text")).to_have_text(re.compile("^(" + "|".join(map(re.escape, DEFAULT_GROUPS)) + ")$"))
    expect(page.locator("#choices .choice")).to_have_count(len(DEFAULT_OPTION_LIST))
    before = page.eval_on_selector("#board .block", "(el) => el.style.transform")
    page.wait_for_timeout(700)
    after = page.eval_on_selector("#board .block", "(el) => el.style.transform")
    assert before != after, "block should fall in real time"
    guard.verify(page)
    page.context.close()


def scenario_phone_portrait(browser: Browser, base: str) -> None:
    page, guard = new_page(browser, base, **mobile_context(390, 844))
    page.goto(f"{base}/?test=1&seed=4&timescale=2")
    # 設定畫面的畫面鍵盤用手指點
    page.tap("#osk-toggle")
    expect(page.locator("#setup-keyboard")).to_be_visible()
    set_zhuyin(page, "")
    for sel in ('button[data-symbol="ㄍ"]', 'button[data-symbol="ㄡ"]', f'button[data-symbol="{T3}"]', 'button[aria-label="逗號（分開每一組）"]', 'button[data-symbol="ㄇ"]', 'button[data-symbol="ㄠ"]'):
        page.locator(f"#setup-keyboard {sel}").tap()
    assert page.input_value("#zhuyin") == f"ㄍㄡ{T3}，ㄇㄠ"
    page.tap("#osk-toggle")
    set_options(page, "狗，貓，豬")
    start(page, tap=True)
    m = assert_fits(page)
    assert m["board"]["bottom"] <= m["choices"]["top"] + 0.5, "portrait: board above the choices"
    assert page.eval_on_selector("#choices .choice-key", "(el) => getComputedStyle(el).display") == "none", "no number hints on touch screens"
    assert_blocks_fit(page)
    target = fresh_falling(page)
    press_choice(page, target["accepts"][0], tap=True)
    assert st(page)["game"]["stats"]["correct"] == 1
    press_choice(page, "豬", tap=True)
    assert st(page)["game"]["stats"]["wrong"] == 1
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
    set_zhuyin(page, WORDS_ZHUYIN)
    set_options(page, WORDS_OPTIONS)
    start(page, tap=True)
    m = assert_fits(page)
    assert m["board"]["right"] <= m["choices"]["left"] + 0.5, "landscape: board beside the choices"
    assert_blocks_fit(page)
    target = fresh_falling(page)
    press_choice(page, target["accepts"][0], tap=True)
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
        set_zhuyin(page, WORDS_ZHUYIN)
        set_options(page, WORDS_OPTIONS)
        start(page, tap=ctx.get("has_touch", False))
        try:
            assert_fits(page)
            assert_blocks_fit(page)
        except AssertionError as exc:
            raise AssertionError(f"{name}: {exc}") from exc
        shot(page, f"game-{name}")
        guard.verify(page)
        page.context.close()


#: 照 CSS 的按鈕高度放不下預設內容的 11 個選項、每一列要變矮一點（不低於 44px）的畫面大小。
DEFAULT_SHORT_ROWS = {(320, 568), (640, 360)}

#: 選擇區每一列的高度：(CSS 的高度 --choice-h, choices.js 變矮以後的高度或 null)
ROW_HEIGHT_JS = """() => [parseFloat(getComputedStyle(document.getElementById('choices')).getPropertyValue('--choice-h')),
  window.__zhuyinDrop.getState().choices.rowHeight]"""


def assert_row_height(page: Page, short: bool) -> None:
    full, row = page.evaluate(ROW_HEIGHT_JS)
    if short:
        assert row is not None and 44 <= row < full, f"rows should be shorter than {full}px but at least 44px: {row}"
    else:
        assert row is None, f"rows should keep the CSS height {full}px: {row}"


def scenario_default_content(browser: Browser, base: str) -> None:
    """預設內容（一組一個音節、一個選項一個字）：每種畫面大小一打開就能開始；按鈕和方塊放得下，選項都看得到（不用捲動），點得到答案。"""
    answer_of = dict(zip(DEFAULT_GROUPS, DEFAULT_ANSWERS))
    for (width, height), touch in (
        ((1280, 800), False), ((1024, 600), False), ((768, 1024), True), ((1024, 768), True),
        ((390, 844), True), ((360, 640), True), ((320, 568), True), ((844, 390), True), ((640, 360), True),
    ):
        name = f"{width}x{height}"
        ctx = mobile_context(width, height) if touch else {"viewport": {"width": width, "height": height}}
        page, guard = new_page(browser, base, **ctx)
        page.goto(f"{base}/?test=1&seed=8")
        try:
            assert page.input_value("#zhuyin") == DEFAULT_ZHUYIN and page.input_value("#options") == DEFAULT_OPTIONS
            expect(page.locator("#start")).to_be_enabled()
            for sel in ("#zhuyin-errors", "#options-errors"):
                expect(page.locator(sel)).to_be_hidden()
            s = start(page, tap=touch)
            assert s["game"]["stats"]["total"] == 16, s["game"]["stats"]
            expect(page.locator("#choices .choice")).to_have_count(len(DEFAULT_OPTION_LIST))
            assert_fits(page)
            assert_row_height(page, short=(width, height) in DEFAULT_SHORT_ROWS)
            assert_blocks_fit(page)
            if (width, height) in DEFAULT_SHORT_ROWS:
                # 畫面變高放得下時回到 CSS 的高度；變回原本的大小時再變矮
                frames = "() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))"
                for size, short in (((width, height + 80), False), ((width, height), True)):
                    page.set_viewport_size({"width": size[0], "height": size[1]})
                    page.evaluate(frames)
                    try:
                        assert_fits(page)
                        assert_row_height(page, short=short)
                    except AssertionError as exc:
                        raise AssertionError(f"resized to {size[0]}x{size[1]}: {exc}") from exc
            target = fresh_falling(page)
            assert target["accepts"] == [answer_of[target["zhuyin"]]], target
            choice(page, target["accepts"][0]).scroll_into_view_if_needed()
            assert page.evaluate("window.scrollY") == 0, "page must not scroll"
            assert page.eval_on_selector("#choices", "(el) => el.scrollTop") == 0, "the answer is visible without scrolling the choices"
            press_choice(page, target["accepts"][0], tap=touch)
            assert st(page)["game"]["stats"]["correct"] == 1, st(page)["game"]["stats"]
        except AssertionError as exc:
            raise AssertionError(f"{name}: {exc}") from exc
        shot(page, f"game-default-{name}")
        guard.verify(page)
        page.context.close()


#: 很長的注音（四個音節）和很長的選項，方塊和按鈕都不能被撐開或切掉。
LONG_GROUP = f"ㄓㄨㄥ ㄏㄨㄚ{T2} ㄇㄧㄣ{T2} ㄍㄨㄛ{T2}"
LONG_OPTION = "中華民國"
LONG_GROUP_6 = f"{LONG_GROUP} ㄨㄢ{T4} ㄙㄨㄟ{T4}"
LONG_OPTION_6 = "中華民國萬歲"


def scenario_many_options(browser: Browser, base: str) -> None:
    """40 個選項：選擇區自己捲動，方塊區一定整個看得到、頁面不會捲動；按鈕夠大；捲到最後一個也點得到。"""
    zhuyin = LONG_GROUP
    options = "，".join(MANY_CHARS[:38]) + f"，{LONG_OPTION}，一二三四五六七八"
    for name, ctx, scrolls in (
        ("390x844", mobile_context(390, 844), True),
        ("360x640", mobile_context(360, 640), True),
        ("844x390", mobile_context(844, 390), True),
        ("1280x800", {"viewport": {"width": 1280, "height": 800}}, False),
    ):
        page, guard = new_page(browser, base, **ctx)
        page.goto(f"{base}/?test=1&seed=12")
        touch = ctx.get("has_touch", False)
        set_zhuyin(page, zhuyin)
        set_options(page, options)
        expect(page.locator("#option-chips .chip")).to_have_count(40)
        expect(page.locator("#start")).to_be_enabled()
        s = setup_game(page, zhuyin, options, total=6, fall=30, tap=touch)
        try:
            assert s["game"]["blocks"][0]["zhuyin"] == LONG_GROUP
            assert len(s["game"]["options"]) == 40
            m = assert_fits(page, all_visible=not scrolls, min_font=8)
            if scrolls:
                assert m["choicesScrollH"] > m["choicesClientH"], "40 options should scroll inside the choice area"
            # 變矮到 44px 也放不下：按鈕照 CSS 的高度，在選擇區裡捲動
            assert_row_height(page, short=False)
            # 最後一個選項：捲進來之後在畫面裡、點得到
            last = choice(page, "一二三四五六七八")
            last.scroll_into_view_if_needed()
            assert page.evaluate("window.scrollY") == 0, "page must not scroll"
            m = page.evaluate(FIT_JS)
            b = [x for x in m["buttons"] if x["option"] == "一二三四五六七八"][0]
            assert inside(b, m["vw"], m["vh"]) and b["bottom"] <= m["choices"]["bottom"] + 0.5, b
            assert inside(m["board"], m["vw"], m["vh"]), "board must stay visible"
            press_choice(page, "一二三四五六七八", tap=touch)
            assert st(page)["game"]["stats"]["wrong"] == 1
            # 四個音節的方塊（第一個方塊）：字一定放得下
            assert any(b["zhuyin"] == LONG_GROUP for b in st(page)["game"]["blocks"]), st(page)["game"]["blocks"]
            assert_blocks_fit(page, min_font=4)
            # 答案（中華民國）捲進來之後點得到
            choice(page, LONG_OPTION).scroll_into_view_if_needed()
            press_choice(page, LONG_OPTION, tap=touch)
            assert st(page)["game"]["stats"]["correct"] == 1, st(page)["game"]["stats"]
        except AssertionError as exc:
            raise AssertionError(f"{name}: {exc}") from exc
        shot(page, f"game-many-{name}")
        guard.verify(page)
        page.context.close()


def block_fonts(page: Page) -> list[float]:
    return page.evaluate("() => [...document.querySelectorAll('.block:not(.flying) .block-inner')].map((e) => parseFloat(e.style.fontSize))")


def scenario_long_blocks(browser: Browser, base: str) -> None:
    """好幾個音節的方塊：放得下，而且字不會太小（橫向手機的方塊區分到比較多寬度）。"""
    # (視窗, 四個音節的最小字級, 六個音節的最小字級)
    for (width, height), min4, min6 in (((844, 390), 13, 11), ((640, 360), 10, 9), ((360, 640), 12, 9), ((390, 844), 18, 12)):
        for zhuyin, option, min_font in ((LONG_GROUP, LONG_OPTION, min4), (LONG_GROUP_6, LONG_OPTION_6, min6)):
            name = f"{width}x{height} {len(zhuyin.split())} syllables"
            page, guard = new_page(browser, base, **mobile_context(width, height))
            page.goto(f"{base}/?test=1&seed=3")
            setup_game(page, zhuyin, f"{option}，莊，裝，大象，汽車，你好", total=3, fall=30, tap=True)
            try:
                m = assert_fits(page)
                if width > height:
                    assert m["board"]["right"] <= m["choices"]["left"] + 0.5, "landscape: board beside the choices"
                assert_blocks_fit(page, min_font=min_font)
                assert min(block_fonts(page)) >= min_font, block_fonts(page)
            except AssertionError as exc:
                raise AssertionError(f"{name}: {exc}") from exc
            shot(page, f"game-long-{width}x{height}-{len(zhuyin.split())}")
            guard.verify(page)
            page.context.close()


HUD_JS = """() => {
  const pause = document.getElementById('pause-btn').getBoundingClientRect();
  return { pauseLeft: pause.left, hudBottom: document.querySelector('.hud').getBoundingClientRect().bottom,
           stats: [...document.querySelectorAll('.hud-stat')].map((s) => {
             const r = s.getBoundingClientRect();
             const b = s.querySelector('b').getBoundingClientRect();
             const l = s.querySelector('.hud-label').getBoundingClientRect();
             return { text: s.textContent, sw: s.scrollWidth, cw: s.clientWidth, left: r.left, right: r.right, bLeft: b.left, bRight: b.right, lRight: l.right };
           }) };
}"""


#: 記下 HUD 和方塊區出現過的高度，以及兩位數以內卻換到名稱下面的數字（window.__hudWatch）。
HUD_WATCH_JS = """() => {
  const hud = document.querySelector('.hud');
  const board = document.getElementById('board');
  const rec = { hud: [], board: [], wraps: [] };
  const add = (list, v) => { if (!list.includes(v)) list.push(v); };
  const measure = () => {
    add(rec.hud, hud.getBoundingClientRect().height);
    add(rec.board, board.getBoundingClientRect().height);
    for (const s of hud.querySelectorAll('.hud-stat')) {
      const b = s.querySelector('b');
      const wrapped = b.getBoundingClientRect().top >= s.querySelector('.hud-label').getBoundingClientRect().bottom - 1;
      if (wrapped && b.textContent.length <= 2) add(rec.wraps, s.textContent);
    }
  };
  measure();
  const ro = new ResizeObserver(measure);
  ro.observe(hud);
  ro.observe(board);
  new MutationObserver(measure).observe(hud, { subtree: true, childList: true, characterData: true });
  window.__hudWatch = rec;
}"""

#: 按最靠近落地的方塊的答案（和手指按下一樣送 pointerdown），直到答對 n 個。
TAP_LOWEST_JS = """(n) => {
  const g = window.__zhuyinDrop.getState().game;
  if (g.stats.correct >= n || g.phase !== 'playing') return true;
  const f = g.blocks.filter((b) => b.state === 'falling').sort((a, b) => b.y - a.y);
  const btn = f.length && document.querySelector(`#choices button.choice[data-option="${f[0].accepts[0]}"]`);
  if (btn) btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'touch' }));
  return false;
}"""


def wrong_taps(page: Page, option: str, n: int) -> None:
    """選錯到 n 次：直接送 pointerdown（和手指按下一樣走 onChoose）。"""
    page.eval_on_selector(
        f'#choices button.choice[data-option="{option}"]',
        """(b, n) => { for (let i = window.__zhuyinDrop.getState().game.stats.wrong; i < n; i += 1) {
          b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'touch' })); } }""",
        n,
    )
    assert st(page)["game"]["stats"]["wrong"] == n


def assert_hud_steady(page: Page, name: str) -> None:
    rec = page.evaluate("window.__hudWatch")
    assert not rec["wraps"], f"{name}: a 1–2 digit HUD count wrapped under its label: {rec}"
    assert len(rec["hud"]) == 1 and len(rec["board"]) == 1, f"{name}: HUD or board height changed during the game: {rec}"


def scenario_hud_narrow(browser: Browser, base: str) -> None:
    """窄的手機上選錯很多次：數字放不下一行時換到名稱下面，不會跑到暫停鈕底下或旁邊的格子；HUD 的高度不變。"""
    for width, height in ((320, 568), (360, 640), (390, 844)):
        page, guard = new_page(browser, base, **mobile_context(width, height))
        page.goto(f"{base}/?test=1&seed=1&timescale=0.05")
        page.uncheck("#sound")
        set_zhuyin(page, WORDS_ZHUYIN)
        set_options(page, WORDS_OPTIONS)
        start(page, tap=True)
        page.evaluate(HUD_WATCH_JS)
        btn = choice(page, "大象")
        btn.tap()
        for wrong in (105, 1005):
            wrong_taps(page, "大象", wrong)
            expect(page.locator("#hud-wrong")).to_have_text(str(wrong))
            h = page.evaluate(HUD_JS)
            name = f"{width}x{height} wrong={wrong}"
            for stat in h["stats"]:
                assert stat["sw"] <= stat["cw"] + 0.5, f"{name}: HUD stat overflows {stat}"
                assert stat["bRight"] <= stat["right"] + 0.5 and stat["lRight"] <= stat["right"] + 0.5, f"{name}: HUD text outside its box {stat}"
            assert h["stats"][-1]["right"] <= h["pauseLeft"] + 0.5, f"{name}: 選錯 runs under 暫停 {h}"
            try:
                assert_fits(page)
            except AssertionError as exc:
                raise AssertionError(f"{name}: {exc}") from exc
            assert_hud_steady(page, name)
        shot(page, f"hud-{width}x{height}")
        guard.verify(page)
        page.context.close()


def scenario_hud_steady(browser: Browser, base: str) -> None:
    """直向手機玩一局：剩餘、答對、漏掉、選錯是兩位數時都在名稱旁邊（不換行），HUD 和方塊區的高度從頭到尾不變。"""
    for width, height in ((320, 568), (390, 844)):
        name = f"{width}x{height}"
        page, guard = new_page(browser, base, **mobile_context(width, height))
        page.goto(f"{base}/?test=1&seed=1&timescale=10")
        page.uncheck("#sound")
        setup_game(page, WORDS_ZHUYIN, WORDS_OPTIONS, total=40, fall=3, tap=True)
        page.evaluate(HUD_WATCH_JS)
        expect(page.locator("#hud-remaining")).to_have_text("40")
        wrong_taps(page, "大象", 12)
        # 不按：方塊落地鎖住，漏掉到兩位數；再按答案，答對到兩位數
        wait_state(page, "g.stats.missed >= 10", timeout=20000)
        page.wait_for_function(TAP_LOWEST_JS, arg=10, polling=30, timeout=20000)
        s = st(page)
        stats = s["game"]["stats"]
        assert s["game"]["phase"] == "playing", f"{name}: {s['overlay']} {stats}"
        assert stats["correct"] >= 10 and stats["missed"] >= 10 and stats["wrong"] == 12 and stats["remaining"] >= 10, f"{name}: {stats}"
        assert_hud_steady(page, name)
        # 最左邊的按鈕剛答對、正放大到最大（和最後一次答對一樣，動畫還沒跑完）：assert_fits 等動畫結束才量
        page.eval_on_selector("#choices .choice", """(b) => {
          b.classList.remove('correct'); void b.offsetWidth; b.classList.add('correct');
          b.getAnimations()[0].currentTime = 100;
        }""")
        try:
            assert_fits(page)
        except AssertionError as exc:
            raise AssertionError(f"{name}: {exc}") from exc
        # 玩到最後：剩餘變回一位數
        page.wait_for_function(TAP_LOWEST_JS, arg=99, polling=30, timeout=30000)
        s = wait_state(page, "s.overlay === 'win' || s.overlay === 'lose'", timeout=10000)
        assert s["overlay"] == "win" and s["game"]["stats"]["remaining"] == 0, f"{name}: {s['overlay']} {s['game']['stats']}"
        expect(page.locator("#hud-remaining")).to_have_text("0")
        assert_hud_steady(page, name)
        shot(page, f"hud-steady-{name}")
        guard.verify(page)
        page.context.close()


#: 設定畫面預覽裡換行的地方：音節中間（注音的兩個符號之間沒有空格卻換行）或答案的國字中間；回傳 ["ㄙㄨ|ㄟ", …]。
CHIP_BREAKS_JS = """() => {
  const breaks = (el) => {
    const out = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let prev = null;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.parentElement.closest('.chip-note')) continue;
      const t = n.textContent;
      for (let i = 0; i < t.length; i += 1) {
        if (t[i] === ' ') { prev = null; continue; }
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + 1);
        const rect = r.getClientRects()[0];
        if (!rect) continue;
        if (prev && rect.top > prev.top + 2) out.push(`${el.className}: ${prev.ch}|${t[i]}`);
        prev = { ch: t[i], top: rect.top };
      }
    }
    return out;
  };
  return [...document.querySelectorAll('#group-chips .chip-zhuyin, #group-chips .answer, #option-chips .reading, #option-chips .chip-char')].flatMap(breaks);
}"""


def scenario_phone_long_content(browser: Browser, base: str) -> None:
    """很多組注音、很多選項或很長的英文不會把手機的設定畫面撐寬。"""
    page, guard = new_page(browser, base, **mobile_context(390, 844))
    page.goto(f"{base}/?test=1&seed=2")
    long_zhuyin = "，".join([LONG_GROUP] * 3 + [f"ㄒㄧㄠ{T3} ㄇㄠ"] * 2 + ["ㄅㄆㄇㄈㄉㄊㄋㄌㄍㄎㄏ" * 3])
    for zhuyin, opts in (
        (WORDS_ZHUYIN, "，".join(MANY_CHARS)),
        (DEFAULT_ZHUYIN, "，".join(MANY_CHARS)),
        ("W" * 45, "W" * 45),
        (long_zhuyin, f"{LONG_OPTION * 6}，{RARE}"),
        (f"ㄐㄚ={'中' * 40}", WORDS_OPTIONS),
        (DEFAULT_ZHUYIN, DEFAULT_OPTIONS),
    ):
        set_zhuyin(page, zhuyin)
        set_options(page, opts)
        m = page.evaluate("""() => ({ vw: innerWidth, sw: document.documentElement.scrollWidth,
          rights: [...document.querySelectorAll('#group-chips .chip, #option-chips .chip, .msg-list li')].map((c) => c.getBoundingClientRect().right) })""")
        assert m["vw"] == 390 and m["sw"] <= 390, f"{zhuyin[:8]}…: page widened {m}"
        assert not m["rights"] or max(m["rights"]) <= 390 + 0.5, f"{zhuyin[:8]}…: chip overflows {m}"
    page.click("#sources-btn")
    m = page.evaluate("() => ({ sw: document.documentElement.scrollWidth, right: document.getElementById('sources-panel').getBoundingClientRect().right })")
    assert m["sw"] <= 390 and m["right"] <= 390 + 0.5, f"sources panel widens the page: {m}"
    guard.verify(page)
    page.context.close()

    # 很長的答案：預覽裡的注音和讀音只在音節之間換行，不會把設定畫面撐寬；國字照樣在一行
    for (width, height), zhuyin, option in (
        ((390, 844), LONG_GROUP_6, LONG_OPTION_6),
        ((360, 640), LONG_GROUP_6, LONG_OPTION_6),
        ((360, 640), LONG_GROUP, LONG_OPTION),
        ((390, 844), f"{LONG_GROUP_6} ㄉㄚ{T4} ㄕㄢ", f"{LONG_OPTION_6}大山"),
        ((360, 640), f"ㄕㄥ{T4} ㄉㄢ{T4} ㄌㄠ{T3} ㄍㄨㄥ ㄍㄨㄥ", "聖誕老公公"),
        ((390, 844), f"ㄕㄥ{T4} ㄉㄢ{T4} ㄌㄠ{T3} ㄍㄨㄥ ㄍㄨㄥ", "聖誕老公公"),
        ((320, 568), LONG_GROUP, LONG_OPTION),
    ):
        page, guard = new_page(browser, base, **mobile_context(width, height))
        page.goto(f"{base}/?test=1&seed=2")
        set_zhuyin(page, zhuyin)
        set_options(page, f"{option}，大象")
        expect(option_chip(page, option).locator(".reading")).to_have_count(1)
        m = page.evaluate("""(option) => {
          const chip = document.querySelector(`#option-chips .chip[data-option="${option}"]`);
          const char = chip.querySelector('.chip-char');
          return { vw: innerWidth, sw: document.scrollingElement.scrollWidth,
                   right: Math.max(...[...document.querySelectorAll('#option-chips *, #group-chips *')].map((e) => e.getBoundingClientRect().right)),
                   charLines: Math.round(char.getBoundingClientRect().height / parseFloat(getComputedStyle(char).lineHeight)) };
        }""", option)
        name = f"{width}x{height} {option}"
        assert m["vw"] == width and m["sw"] <= width, f"{name}: page widened {m}"
        assert m["right"] <= width + 0.5, f"{name}: chip content overflows {m}"
        assert m["charLines"] == 1, f"{name}: option text should stay on one line {m}"
        breaks = page.evaluate(CHIP_BREAKS_JS)
        assert not breaks, f"{name}: preview breaks a line inside a syllable or a 國字 answer: {breaks}"
        start(page, tap=True)
        guard.verify(page)
        page.context.close()


OVERLAP_JS = """(btnSel) => {
  const b = document.querySelector(btnSel).getBoundingClientRect();
  let best = null;
  for (const k of document.querySelectorAll('#choices button.choice')) {
    const r = k.getBoundingClientRect();
    const w = Math.min(r.right, b.right) - Math.max(r.left, b.left);
    const h = Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top);
    if (w > 6 && h > 6 && (!best || w * h > best.area)) {
      best = { option: k.dataset.option, area: w * h, x: Math.max(r.left, b.left) + w / 2, y: Math.max(r.top, b.top) + h / 2 };
    }
  }
  return best;
}"""


def touch(cdp, kind: str, x: float = 0, y: float = 0) -> None:
    """用 CDP 送真的觸控事件，讓 Chromium 自己在放開時補送 click（和真的手指一樣）。"""
    points = [] if kind == "touchEnd" else [{"x": x, "y": y, "radiusX": 4, "radiusY": 4, "force": 1, "id": 1}]
    cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": points})


def setup_single(page: Page, base: str, zhuyin: str, query: str = "") -> None:
    """只有一個方塊的一局：選項固定是 NUMBERS 的十二個字（順序固定，按鈕位置每一局都一樣）。"""
    page.goto(f"{base}/?test=1&seed=3{query}")
    setup_game(page, zhuyin, "，".join(NUMBERS), total=1, fall=3, tap=True)


#: 選擇區每個按鈕：國字排成哪幾行、數字鍵提示有沒有碰到國字（重疊的面積，px²）。
CHOICE_TEXT_JS = """() => [...document.querySelectorAll('#choices button.choice')].map((b) => {
  const t = b.querySelector('.choice-text');
  const node = t.firstChild;
  const lines = [];
  let prevTop = null;
  for (let i = 0; i < node.data.length; i += 1) {
    const r = document.createRange();
    r.setStart(node, i);
    r.setEnd(node, i + 1);
    const top = r.getBoundingClientRect().top;
    if (prevTop === null || top > prevTop + 1) lines.push('');
    lines[lines.length - 1] += node.data[i];
    prevTop = top;
  }
  const k = b.querySelector('.choice-key');
  let overlap = 0;
  if (k && getComputedStyle(k).display !== 'none') {
    const kr = k.getBoundingClientRect();
    const all = document.createRange();
    all.selectNodeContents(t);
    for (const tr of all.getClientRects()) {
      const w = Math.min(tr.right, kr.right) - Math.max(tr.left, kr.left);
      const h = Math.min(tr.bottom, kr.bottom) - Math.max(tr.top, kr.top);
      if (w > 0 && h > 0) overlap += w * h;
    }
  }
  return { option: b.dataset.option, lines, overlap, key: k ? k.textContent : null, font: parseFloat(b.style.fontSize) };
})"""

#: 選項很長、按鈕很窄的組合：(掉方塊區, 玩家選擇區)
HINT_CASES = (
    (f"{LONG_GROUP_6}，{LONG_GROUP}，ㄓㄨㄤ{T4}", f"{LONG_OPTION_6}，{LONG_OPTION}，壯"),
    (f"ㄏㄨㄛ{T3} ㄔㄜ", "火車，汽車，腳踏車，摩托車，公共汽車，計程車，消防車，救護車，垃圾車，警車，雲霄飛車，火車頭"),
)


def assert_choice_text(page: Page, name: str, hints: bool) -> None:
    for b in page.evaluate(CHOICE_TEXT_JS):
        if hints and b["key"]:
            assert b["overlap"] == 0, f"{name}: number hint {b['key']} touches the text of {b}"
        assert len(b["lines"]) == 1 or len(b["lines"][-1]) >= 2, f"{name}: one-character last line {b}"


def scenario_choice_hints(browser: Browser, base: str) -> None:
    """桌機的數字鍵提示不會碰到國字；長的選項換行時最後一行不會只剩一個字（瀏覽器不支援 text-wrap: balance 時也一樣）。"""
    for (width, height), touch in (((1024, 600), False), ((1024, 768), False), ((1440, 900), False), ((390, 844), True)):
        for zhuyin, options in HINT_CASES:
            name = f"{width}x{height} {options[:6]}"
            ctx = mobile_context(width, height) if touch else {"viewport": {"width": width, "height": height}}
            page, guard = new_page(browser, base, **ctx)
            page.goto(f"{base}/?test=1&seed=1&timescale=0.02")
            setup_game(page, zhuyin, options, total=3, fall=30, tap=touch)
            try:
                if not touch:
                    assert page.eval_on_selector("#choices .choice-key", "(el) => getComputedStyle(el).display") != "none"
                assert_choice_text(page, "text-wrap: balance", hints=not touch)
                assert_fits(page)
                # 不支援 text-wrap: balance 的瀏覽器（一般換行）：字級照樣避開只剩一個字的最後一行。
                # 換成一般換行之後改變視窗大小再改回來，讓按鈕重新調整字級。
                # （ResizeObserver 要在每個大小都等到下一幀才會通知。）
                frames = "() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))"
                page.set_viewport_size({"width": width + 40, "height": height})
                page.evaluate(frames)
                page.evaluate("() => document.querySelectorAll('#choices .choice-text').forEach((t) => { t.style.textWrap = 'wrap'; })")
                page.set_viewport_size({"width": width, "height": height})
                page.evaluate(frames)
                assert_choice_text(page, "no text-wrap: balance", hints=not touch)
                assert_fits(page)
            except AssertionError as exc:
                raise AssertionError(f"{name}: {exc}") from exc
            shot(page, f"hints-{width}x{height}-{len(options)}")
            guard.verify(page)
            page.context.close()


def scenario_touch_end_overlay(browser: Browser, base: str) -> None:
    """觸控：結束畫面的按鈕蓋在選擇區上。結束那一下的觸控在放開時補送的 click 不能按到「回到設定」或「再玩一次」。"""
    for width, height in ((1024, 768), (844, 390)):
        page, guard = new_page(browser, base, **mobile_context(width, height))
        cdp = page.context.new_cdp_session(page)
        name = f"{width}x{height}"
        # 先玩一局拿到結束畫面，量出哪個選項在按鈕下面
        setup_single(page, base, "ㄇㄠ=一")
        page.keyboard.press("Digit1")
        wait_state(page, "s.overlay === 'win'")
        under = {sel: page.evaluate(OVERLAP_JS, sel) for sel in ("#end-setup-btn", "#again-btn")}
        assert any(under.values()), f"{name}: no choice under the end buttons"

        # A：最後一個方塊的答案剛好在按鈕下面，一按就贏
        for sel, k in under.items():
            if not k:
                continue
            setup_single(page, base, f"ㄇㄠ={k['option']}")
            touch(cdp, "touchStart", k["x"], k["y"])
            page.wait_for_timeout(60)
            touch(cdp, "touchEnd")
            page.wait_for_timeout(400)
            s = st(page)
            assert s["screen"] == "game" and s["overlay"] == "win", f"{name} A {sel} {k['option']}: {s['screen']} {s['overlay']}"
            assert s["game"]["stats"]["correct"] == 1, f"{name} A {sel}: restarted {s['game']['stats']}"
            expect(page.locator("#end-overlay")).to_be_visible()

        # B：手指按在（不對的）選項上的時候，最後一個方塊落地（贏）
        k = next(v for v in under.values() if v)
        answer = next(ch for ch in NUMBERS if ch != k["option"])
        setup_single(page, base, f"ㄇㄠ={answer}", "&timescale=4")
        page.wait_for_function("() => { const g = window.__zhuyinDrop.getState().game; return g.time >= g.timing.fallMs - 1200; }", polling=5)
        touch(cdp, "touchStart", k["x"], k["y"])
        s = wait_state(page, "s.overlay === 'win'", timeout=3000)
        touch(cdp, "touchEnd")
        # 手指是在遊戲還在進行時按到選項上的（不是結束後才點按鈕）
        assert s["game"]["stats"]["wrong"] == 1, f"{name} B: touch did not start on a choice: {s['game']['stats']}"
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
    """結束畫面剛出現時，還在按的空白鍵和 Enter 不會按到「再玩一次」，數字鍵也不會；過一下子 Enter 才有用。"""
    page, guard = new_page(browser, base, viewport={"width": 1280, "height": 800})
    page.goto(f"{base}/?test=1&seed=1")
    setup_game(page, "ㄇㄠ", "貓，狗", total=1)
    page.keyboard.press("Digit1")
    wait_state(page, "s.overlay === 'win'")
    page.wait_for_function("() => document.activeElement && document.activeElement.id === 'again-btn'")
    s = st(page)
    assert s["endGuard"]["keys"], s["endGuard"]
    for key in ("Space", "Enter", "NumpadEnter", "Digit1", "Digit2", "Escape"):
        page.keyboard.press(key)
        s = st(page)
        assert s["overlay"] == "win" and s["game"]["stats"]["correct"] == 1 and s["game"]["stats"]["wrong"] == 0, f"{key}: {s['overlay']} {s['game']['stats']}"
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
    scenario_sync_two_browsers,
    scenario_sync_server_rules,
    scenario_sync_fallback_static,
    scenario_sync_return_focus,
    scenario_sync_offline_edits,
    scenario_sync_unreadable_at_open,
    scenario_sync_static_in_between,
    scenario_sync_replaced_older_file,
    scenario_sync_ime_composition,
    scenario_sync_cached_static_page,
    scenario_sync_two_tabs_offline,
    scenario_sync_hide_right_after_typing,
    scenario_sync_slow_reads,
    scenario_sync_offline_edit_is_older,
    scenario_sync_cached_static_page_slow_check,
    scenario_sync_close_at_once_then_older_file,
    scenario_sync_old_version_tab,
    scenario_sync_odd_times_and_line_breaks,
    scenario_sync_upgrade_from_static_version,
    scenario_sync_upgrade_two_static_browsers,
    scenario_sync_ask_which_old_list,
    scenario_sync_folder_replaced,
    scenario_sync_backups,
    scenario_sync_backups_typed_over,
    scenario_sync_old_tab_after_update,
    scenario_sync_osk_return,
    scenario_sync_folder_replaced_old_lists,
    scenario_sync_old_setting_put_back,
    scenario_sync_server_stopped_after_switching,
    scenario_file_url,
    scenario_gameplay_desktop,
    scenario_lowest_and_homophones,
    scenario_option_order,
    scenario_ime_composition,
    scenario_lose,
    scenario_no_hooks,
    scenario_phone_portrait,
    scenario_phone_landscape,
    scenario_other_sizes,
    scenario_default_content,
    scenario_many_options,
    scenario_phone_long_content,
    scenario_long_blocks,
    scenario_hud_narrow,
    scenario_hud_steady,
    scenario_choice_hints,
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
