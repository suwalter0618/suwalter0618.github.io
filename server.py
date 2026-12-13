#!/usr/bin/env python3
"""注音方塊雨的本機伺服器：送出遊戲的檔案，並把設定畫面的內容存在遊戲資料夾的 saved-state.json。

這台電腦上的每個瀏覽器打開 http://localhost:PORT/ 都讀寫同一份存檔；把整個資料夾（或只有 saved-state.json）
複製到另一台電腦，那台電腦也會用同樣的內容。只用 Python 標準函式庫，Python 3.8 以上（macOS、Windows、Linux）。

    python3 server.py [--port 8766] [--bind 127.0.0.1] [--state-file PATH]

也可以用環境變數 PORT、BIND、STATE_FILE；ALLOWED_ORIGINS、ALLOWED_HOSTS（逗號分開）是額外允許讀寫存檔的
Origin 與 Host（例如經過 tunnel 的網址）。預設只聽 127.0.0.1：只有這台電腦連得到。

存檔：兩個區和四個設定（六個欄位）各自記著最後一次修改的時間（changedAt）。
瀏覽器的 PUT 只把它改過的欄位（edited）連同修改的時間送來，一個欄位一個欄位看：送來的比存檔裡的新才換掉，
時間一樣、內容不一樣時也換（後存進來的算數），其他欄位照舊（最後改的算數）。回應是合併後的整份存檔。
還沒有存檔時（或檔案壞了、被刪了而且這個 server 還沒讀過好的存檔）整份收下。
這個 server 處理過的修改（存進去了，或比不過存檔裡比較新的）會記著：同一個修改再送來（例如分頁關掉時送的，
瀏覽器沒等到回應），而 saved-state.json 已經換成了比它舊的檔案時，不再存一次（換上的檔案算數）。
PUT 的回應帶 X-Zhuyin-Drop-Based-On 標頭：合併進去的那一份存檔的 updatedAt（瀏覽器看得出那一份是不是它上次看過以後才寫的）。

安全：
- 只送出遊戲需要的檔案（/、/index.html、/styles.css、/favicon.svg、/src/ 底下的檔案），其他一律 404。
- /api/state 只回應這台電腦自己的連線（127.0.0.1、::1），而且 Host 是 localhost:PORT、127.0.0.1:PORT、[::1]:PORT
  或 ALLOWED_HOSTS。BIND=0.0.0.0 時別台電腦打得開遊戲，但讀不到也改不了存檔（標頭可以偽造，連線的位址不行）。
  有設 ALLOWED_ORIGINS／ALLOWED_HOSTS 時不看連線的位址（tunnel／proxy 是從別的位址連進來的）：
  連得到這個 port 的程式都能讀寫存檔，只在只有可信任的 tunnel／proxy 連得到時這樣設定。
  PUT 還要 Origin 是這個遊戲的網址、有 X-Zhuyin-Drop: 1 標頭、Content-Type 是 application/json、
  內容不超過 64 KiB 而且格式正確。沒有任何 CORS 標頭：別的網站讀不到也寫不了存檔。
- 存檔先寫到同一個資料夾的暫存檔再換過去（不會寫到一半），權限 0600（系統支援時）。
  內容（兩個區、設定）要改變時，換掉之前先把原本的檔案複製到旁邊的 saved-state-backups/（權限 0600，只留 5 份，不會送出）：
  最新的備份是最後一次存檔以前的內容；其他的先刪打字打到一半時存的（見 backup_to_drop、mostly_replaced）。
  只改了修改時間的存檔不做備份，和最新的備份內容一樣的檔案也不再做一份。
- 紀錄只有方法、路徑和狀態碼，不記內容、cookie 或其他標頭。
- 一個請求（請求行、標頭、內容）要在 15 秒內送完，不然就關掉連線：一點一點慢慢送的連線不會一直佔著。
"""
import argparse
import collections
import hashlib
import http.server
import io
import ipaddress
import json
import math
import os
import re
import signal
import socket
import socketserver
import sys
import tempfile
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
DEFAULT_PORT = 8766
DEFAULT_BIND = "127.0.0.1"
STATE_FILE_NAME = "saved-state.json"
#: 存檔旁邊放備份的資料夾，和只留的份數。
BACKUP_DIR_NAME = "saved-state-backups"
BACKUP_KEEP = 5
#: 備份太多時先刪打字時存的：內容在 saved-state.json 裡放不到這麼多秒、又只改了一點就換掉的（打字時停 0.5 秒就存一次），
#: 放得最短的先刪。其他的（放了這麼久的、被換掉一大半的、不知道放了多久的）都一樣，先刪最舊的。見 backup_to_drop。
BACKUP_SETTLED_SECONDS = 60
#: 備份的檔名：saved-state-<UTC 時間，到毫秒>.json；時間的「:」換成「-」（Windows 的檔名不能有「:」）。
#: 打字時存的後面加上內容放了幾秒：saved-state-<UTC 時間>-<秒>s.json（重新啟動以後也知道）。
BACKUP_RE = re.compile(
    r"saved-state-([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2})-([0-9]{2})-([0-9]{2}\.[0-9]{3}Z)(?:-([0-9]{1,9})s)?\.json\Z"
)
STATE_PATH = "/api/state"
STATE_VERSION = 2
#: 上一版的存檔（沒有 changedAt）：還讀得到，每個欄位當成 1970 年改的（比任何修改都舊）。
LEGACY_VERSION = 1
#: PUT 內容的上限（位元組）。
MAX_BODY = 64 * 1024
#: 一個請求（請求行、標頭、內容）全部送到的期限（秒）；送回應時每次寫 socket 最多等的秒數。
REQUEST_SECONDS = 15
WRITE_SECONDS = 15
#: 回應完、關連線前最多再讀掉這麼多對方還在送的資料（被拒絕的 PUT 沒讀的內容），全部最多 LINGER_SECONDS 秒。
DRAIN_LIMIT = 256 * 1024
LINGER_SECONDS = 2
#: 存檔的上限（手動改過的檔案太大就不讀）。
MAX_FILE = 1024 * 1024
#: 兩個區的文字上限（和瀏覽器一樣用 UTF-16 長度算）。
MAX_TEXT = 20000
FALL_MIN, FALL_MAX = 3, 30
TOTAL_MIN, TOTAL_MAX = 1, 99
OPTION_ORDERS = ("fixed", "shuffle")
SETTINGS_KEYS = ("fallSeconds", "totalBlocks", "sound", "optionOrder")
#: 各自記修改時間、各自合併的六個欄位。
FIELDS = ("zhuyin", "options") + SETTINGS_KEYS
PUT_KEYS = frozenset(("version", "zhuyin", "options", "settings", "changedAt", "edited"))
LEGACY_KEYS = frozenset(("version", "updatedAt", "zhuyin", "options", "settings"))
STORED_KEYS = LEGACY_KEYS | {"changedAt"}

#: 和 index.html 的 <meta> CSP 一樣（connect-src 'self'：只連得到這個網站自己的 /api/state），
#: 加上只有標頭才有用的 frame-ancestors。
CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'none'; "
    "connect-src 'self'; media-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; "
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)
SECURITY_HEADERS = (
    ("Content-Security-Policy", CSP),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "no-referrer"),
    ("X-Frame-Options", "DENY"),
    ("Cross-Origin-Resource-Policy", "same-origin"),
)
#: index.html 原樣送出時（純靜態主機）頁面只用 localStorage；server.py 送的時候換成 SERVER_MARKER，頁面才連 /api/state。
STATIC_MARKER = b'<meta name="zhuyin-drop-state" content="local">'
SERVER_MARKER = b'<meta name="zhuyin-drop-state" content="server">'
#: 瀏覽器問「快取裡的這一頁換過了嗎」（If-Modified-Since、If-None-Match）時，index.html 的這個 <meta> 換成 STALE_CACHE_MARKER。
#: 這個 server 從來不送 Last-Modified、ETag，所以那份快取是別的伺服器（例如以前的 run.sh 用的 python3 -m http.server）送的：
#: 它沒有 Cache-Control，瀏覽器會一直用快取裡的舊 JS、CSS（一般的重新整理也一樣），src/boot.js 看到這個就全部重新讀。
CACHE_MARKER = b'<meta name="zhuyin-drop-cache" content="">'
STALE_CACHE_MARKER = b'<meta name="zhuyin-drop-cache" content="stale">'
#: 最上層只送這幾個檔案；其他的只有 src/ 底下的檔案。
TOP_FILES = {"/": "index.html", "/index.html": "index.html", "/styles.css": "styles.css", "/favicon.svg": "favicon.svg"}
STATIC_DIR = "src"
#: 自己寫 MIME（不用 mimetypes：Windows 的登錄檔可能把 .js 設成 text/plain，ES modules 就載入不了）。
MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
}
#: src/ 底下路徑的每一段：不能是空的、不能以 . 開頭（沒有 . 、..、隱藏檔），不能有 % \ : ~ 空格之類的字元。
SEGMENT_RE = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9._-]*\Z")
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
#: 只收 ASCII 的 0–9（\d 和 strptime 也收全形「２０２６」、阿拉伯數字之類的字，瀏覽器的 Date.parse 卻不收）。
_ISO_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z\Z")
#: datetime 寫得出來的最後一毫秒（9999-12-31T23:59:59.999Z）。存檔的 updatedAt 要比它早，下一次存檔才有更新的時間可以用。
MAX_TIME_MS = (datetime(9999, 12, 31, 23, 59, 59, 999000, tzinfo=timezone.utc) - _EPOCH) // timedelta(milliseconds=1)
#: 只有 ASCII 的 0–9（str.isdigit() 和 \d 也收「²」「٣」之類的字，int() 卻不一定收）。
_DIGITS_RE = re.compile(r"[0-9]+\Z")
#: 記著最近處理過的修改的數量（一個修改是欄位、修改的時間和內容的雜湊，幾百個位元組）。
HANDLED_LIMIT = 4096
#: PUT 的回應標頭：這次合併進去的那一份存檔（檔案裡的，或檔案壞了、被刪了時記著的最後一份）的 updatedAt。
#: 沒有存檔、整份收下時沒有這個標頭。
BASED_ON_HEADER = "X-Zhuyin-Drop-Based-On"


class BadState(ValueError):
    """內容不符合存檔的格式。"""


#: 讀或檢查格式不對的內容時可能丟出的錯誤（json 的 ValueError、太深的巢狀 RecursionError、超大的數字 OverflowError）。
BAD_INPUT = (ValueError, RecursionError, OverflowError)


# ---------------------------------------------------------------------------- 存檔的格式


def _utf16_len(text):
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def _check_text(value, name):
    if not isinstance(value, str):
        raise BadState(name)
    if _utf16_len(value) > MAX_TEXT:
        raise BadState(name)
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:  # 落單的 surrogate
        raise BadState(name) from None
    return value


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def validate_settings(raw):
    """和瀏覽器（src/storage.js）一樣的規則：落下時間 3–30 秒、每格 0.5 秒；方塊總數 1–99 或 null（自動）；
    音效 true／false；選項順序 fixed／shuffle。不能有別的 key。"""
    if not isinstance(raw, dict) or set(raw) != set(SETTINGS_KEYS):
        raise BadState("settings")
    fall = raw["fallSeconds"]
    # 範圍先比（int 和 float 直接比）：math.isfinite() 遇到超過 float 範圍的大整數（300 多位數）會丟 OverflowError
    if not _is_number(fall) or not FALL_MIN <= fall <= FALL_MAX or not math.isfinite(fall) or (fall * 2) % 1 != 0:
        raise BadState("fallSeconds")
    total = raw["totalBlocks"]
    if total is not None and not (isinstance(total, int) and not isinstance(total, bool) and TOTAL_MIN <= total <= TOTAL_MAX):
        raise BadState("totalBlocks")
    if not isinstance(raw["sound"], bool):
        raise BadState("sound")
    if raw["optionOrder"] not in OPTION_ORDERS:
        raise BadState("optionOrder")
    return {key: raw[key] for key in SETTINGS_KEYS}


def _version(data):
    version = data.get("version")
    if not isinstance(version, int) or isinstance(version, bool):
        raise BadState("version")
    return version


def _check_values(data):
    """兩個區和設定 → 六個欄位的內容。"""
    return {
        "zhuyin": _check_text(data["zhuyin"], "zhuyin"),
        "options": _check_text(data["options"], "options"),
        **validate_settings(data["settings"]),
    }


def _check_time(text, name):
    """時間要在 1970-01-01T00:00:00.000Z 和 MAX_TIME_MS 之間（和瀏覽器一樣；更早的瀏覽器讀不懂）。"""
    if not isinstance(text, str):
        raise BadState(name)
    ms = parse_time(text)
    if not 0 <= ms < MAX_TIME_MS:
        raise BadState(name)
    return ms


def _check_times(raw, complete):
    """changedAt：欄位 → 修改的時間。complete：六個欄位都要有；不然缺的當成 1970 年改的。"""
    if not isinstance(raw, dict) or not set(raw) <= set(FIELDS) or (complete and set(raw) != set(FIELDS)):
        raise BadState("changedAt")
    return {key: _check_time(raw[key], "changedAt") if key in raw else 0 for key in FIELDS}


def validate_put(data):
    """PUT /api/state 的內容：{version: 2, zhuyin, options, settings, changedAt: {六個欄位: 時間}, edited: [改過的欄位]}。
    回傳 {"values": 六個欄位的內容, "times": 毫秒, "edited": [...]}。"""
    if not isinstance(data, dict) or set(data) != PUT_KEYS or _version(data) != STATE_VERSION:
        raise BadState("keys")
    edited = data["edited"]
    if not isinstance(edited, list) or not all(isinstance(key, str) and key in FIELDS for key in edited) or len(set(edited)) != len(edited):
        raise BadState("edited")
    return {"values": _check_values(data), "times": _check_times(data["changedAt"], complete=True), "edited": edited}


def make_record(values, times, updated_ms):
    """存檔（也是 GET、PUT 的回應）：{version: 2, updatedAt, zhuyin, options, settings, changedAt}。"""
    return {
        "version": STATE_VERSION,
        "updatedAt": format_time(updated_ms),
        "zhuyin": values["zhuyin"],
        "options": values["options"],
        "settings": {key: values[key] for key in SETTINGS_KEYS},
        "changedAt": {key: format_time(times[key]) for key in FIELDS},
    }


def record_values(record):
    return {"zhuyin": record["zhuyin"], "options": record["options"], **record["settings"]}


def record_times(record):
    return {key: parse_time(record["changedAt"][key]) for key in FIELDS}


def validate_stored(data):
    """存檔 → 整理好的存檔（make_record 的格式）。上一版（version 1，沒有 changedAt）的也收；
    changedAt 可以省略（整個或幾個欄位），缺的當成 1970 年改的。"""
    if not isinstance(data, dict):
        raise BadState("keys")
    version = _version(data)
    keys = set(data)
    if version == LEGACY_VERSION:
        if keys != LEGACY_KEYS:
            raise BadState("keys")
    elif version != STATE_VERSION or not LEGACY_KEYS <= keys <= STORED_KEYS:
        raise BadState("keys")
    updated = _check_time(data["updatedAt"], "updatedAt")
    times = _check_times(data.get("changedAt", {}), complete=False)
    return make_record(_check_values(data), times, updated)


def format_time(ms):
    """毫秒 → 2026-12-12T03:04:05.678Z（UTC；年份一定是四位數，strftime 的 %Y 不一定補 0）。"""
    when = _EPOCH + timedelta(milliseconds=ms)
    return "{:04d}-{:02d}-{:02d}T{:02d}:{:02d}:{:02d}.{:03d}Z".format(
        when.year, when.month, when.day, when.hour, when.minute, when.second, when.microsecond // 1000)


def parse_time(text):
    if not _ISO_RE.match(text):
        raise BadState("updatedAt")
    try:
        when = datetime.strptime(text, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    except ValueError:
        raise BadState("updatedAt") from None
    return (when - _EPOCH) // timedelta(milliseconds=1)


def _reject_constant(name):
    raise ValueError("JSON constant " + name)


def _unique_pairs(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError("duplicate key")
        out[key] = value
    return out


def parse_json(text):
    """嚴格的 JSON：不接受 NaN、Infinity，也不接受重複的 key。"""
    return json.loads(text, parse_constant=_reject_constant, object_pairs_hook=_unique_pairs)


# ---------------------------------------------------------------------------- 存檔


class StateStore:
    """saved-state.json 的讀寫。寫入：同一個資料夾的暫存檔 → fsync → os.replace，不會留下寫到一半的檔案。"""

    def __init__(self, path, log=None):
        self.path = Path(path)
        self._lock = threading.Lock()
        self._log = log or (lambda _text: None)
        self._warned = None
        #: 最後讀到或寫進去的好的存檔：檔案被刪掉或改壞時，下一次存檔從它合併（不會換成比較舊的瀏覽器的內容）。
        self._last = None
        #: 處理過的修改（edit_key）：同一個修改再送來時不再存一次（見 write）。只記在記憶體裡，最近的 HANDLED_LIMIT 個。
        self._handled = collections.OrderedDict()
        #: 這個 server 最後寫進去的內容（record_values）和寫的時間（_monotonic）：只改了修改時間的存檔不算。
        self._written = None

    def read(self):
        with self._lock:
            return self._read()

    def owns(self, real):
        """real（resolve 過的路徑）是存檔或備份：--state-file 放在 src/ 底下時也不當成遊戲的檔案送出。"""
        state = self.path.resolve()
        return real == state or (state.parent / BACKUP_DIR_NAME).resolve() in (real, *real.parents)

    def _read(self):
        try:
            with open(str(self.path), "rb") as f:
                raw = f.read(MAX_FILE + 1)
        except FileNotFoundError:
            return None
        try:
            if len(raw) > MAX_FILE:
                raise BadState("too large")
            record = validate_stored(parse_json(raw.decode("utf-8-sig")))
        except BAD_INPUT:
            key = (len(raw), raw[:64])
            if self._warned != key:
                self._warned = key
                self._log("{} 的格式不對，當成還沒有存檔（下次存檔時會換掉）".format(self.path.name))
            return None
        self._last = record
        return record

    def write(self, put):
        """合併 PUT（validate_put 的結果）並存起來，回傳新的存檔（見 merge）。"""
        return self.merge(put)[0]

    def merge(self, put):
        """合併 PUT（validate_put 的結果）並存起來，回傳 (新的存檔, 合併進去的那一份的 updatedAt；整份收下時是 None)。

        edited 的欄位：送來的修改時間比存檔裡的新才換（最後改的算數）；時間一樣、內容不一樣時也換
        （兩個瀏覽器剛好用了同一個時間：後存進來的算數，例如從時鐘比較快的電腦複製過來的檔案之後兩邊都改了）。
        其他欄位照存檔的。存檔裡的一樣新或更新的話不換。

        這個 server 處理過的修改（存進去了，或比不過存檔裡的）不再存一次：存檔裡那個欄位比它舊，表示
        saved-state.json 之後被換成了別的檔案（從別台電腦複製的、還原的備份），換上的檔案算數。
        那個欄位的時間改成比那個修改新一點，送它的瀏覽器（每一版）都會拿掉它，不會一直重送。
        回應裡每個 edited 的欄位一定比送來的修改新，或是一樣新、一樣的內容：瀏覽器看了回應就知道處理過了。

        沒有存檔（檔案壞了、被刪了，而且這個 server 還沒讀過好的存檔）：整份收下。
        都沒變就不寫，回傳原本的存檔。updatedAt 一定比原本的新（別台電腦的時鐘比較快時也一樣）。
        """
        with self._lock:
            stored = self._read()
            previous = stored if stored is not None else self._last
            based_on = previous["updatedAt"] if previous is not None else None
            keys = [edit_key(field, put["times"][field], put["values"][field]) for field in put["edited"]]
            if previous is None:
                values, times = dict(put["values"]), dict(put["times"])
            else:
                values, times = record_values(previous), record_times(previous)
                for field, key in zip(put["edited"], keys):
                    when, value = put["times"][field], put["values"][field]
                    if times[field] > when or (times[field] == when and values[field] == value):
                        continue  # 存檔裡的比較新，或就是這個修改
                    if key in self._handled:
                        times[field] = max(times[field], min(when + 1, MAX_TIME_MS - 1))
                    else:
                        values[field], times[field] = value, when
                if stored is not None and values == record_values(stored) and times == record_times(stored):
                    self._remember(keys)
                    return stored, based_on
            now = _now_ms()
            if previous is not None:
                after = parse_time(previous["updatedAt"]) + 1
                # 檔案裡的 updatedAt 一定比 MAX_TIME_MS 早；記著的最後一份可能就是最後一毫秒（那時候的檔案讀不回來了）
                if stored is not None or after < MAX_TIME_MS:
                    now = max(now, after)
            record = make_record(values, times, now)
            data = (json.dumps(record, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
            changed = stored is None or values != record_values(stored)
            if changed:
                # 只有修改的時間比較新（打了字又刪掉、音效按兩下）的存檔不做備份：不會擠掉內容不一樣的舊備份
                self._backup(values)
            atomic_write(self.path, data)
            if changed:
                self._written = (values, _monotonic())
            self._last = record
            self._remember(keys)  # 存進去了才算處理過：寫失敗（500）時瀏覽器會再送，那時候要存
            return record, based_on

    def _backup(self, values):
        """把要換掉的 saved-state.json（壞掉的也一樣）原樣複製到 saved-state-backups/，只留 BACKUP_KEEP 份；
        values 是要換上去的內容。和最新的備份內容一樣時不再做一份（見 backup_content；存檔一直失敗、瀏覽器一直重送，
        或還原了最新的備份時，舊的備份不會被擠掉）。失敗只寫紀錄，照樣存檔。

        要刪的時候最新的一份（最後一次存檔以前的內容）一定留著，其他的先刪打字時存的（見 backup_to_drop）：
        全選以後一個字一個字打新的清單，打到一半的內容先刪；換掉以前的清單（被換掉一大半）留著。"""
        try:
            try:
                with open(str(self.path), "rb") as f:
                    data = f.read()
            except FileNotFoundError:
                return
            content = backup_content(data)
            folder = self.path.parent / BACKUP_DIR_NAME
            folder.mkdir(mode=0o700, exist_ok=True)
            backups = list_backups(folder)
            if backups and backup_content(backups[-1][2].read_bytes()) == content:
                return
            ms = _now_ms()
            if backups:
                # 檔名的時間一定比現有的新：同一毫秒存兩次、時鐘往回調時也不會蓋掉或先刪掉新的備份
                ms = max(ms, backups[-1][0] + 1)
            lived = None
            if self._written is not None and self._written[0] == content:
                # 這個 server 寫的內容放了多久；不是的話（啟動以前就在、從別的地方換進來的檔案）不知道，當成放了很久
                seconds = _monotonic() - self._written[1]
                if seconds < BACKUP_SETTLED_SECONDS and not mostly_replaced(content, values):
                    lived = max(0, int(seconds))
            path = folder / backup_name(ms, lived)
            atomic_write(path, data)
            backups.append((ms, lived, path))
            while len(backups) > BACKUP_KEEP:
                _when, _lived, old = backups.pop(backup_to_drop([b[1] for b in backups]))
                old.unlink()
        except Exception as e:  # 備份不能擋住存檔
            self._log("備份失敗：{}".format(type(e).__name__))

    def _remember(self, keys):
        for key in keys:
            self._handled[key] = True
            self._handled.move_to_end(key)
        while len(self._handled) > HANDLED_LIMIT:
            self._handled.popitem(last=False)


def edit_key(field, ms, value):
    """一個修改：欄位、修改的時間和內容的雜湊（文字可能很長，不整個記著）。"""
    digest = hashlib.sha256(json.dumps(value, ensure_ascii=False).encode("utf-8", "surrogatepass")).hexdigest()
    return (field, ms, digest)


def _now_ms():
    return int(time.time() * 1000)


def _monotonic():
    """量內容放了多久用的時鐘（秒）：調電腦的時間也不會變。"""
    return time.monotonic()


def backup_name(ms, lived=None):
    """毫秒 → saved-state-2026-12-12T03-04-05.678Z.json（UTC）。內容只放了 lived 秒（不到 BACKUP_SETTLED_SECONDS）的：
    saved-state-2026-12-12T03-04-05.678Z-3s.json。"""
    suffix = "" if lived is None or lived >= BACKUP_SETTLED_SECONDS else "-{}s".format(lived)
    return "saved-state-{}{}.json".format(format_time(ms).replace(":", "-"), suffix)


def backup_content(data):
    """備份比的是內容：格式對的存檔是兩個區和設定（updatedAt、changedAt 每次存檔都會變，不算），格式不對的是原本的位元組。"""
    if len(data) <= MAX_FILE:
        try:
            return record_values(validate_stored(parse_json(data.decode("utf-8-sig"))))
        except BAD_INPUT:
            pass
    return data


def mostly_replaced(old, new):
    """內容從 old 換成 new（record_values）時，有沒有一個區的文字被換掉（刪掉）一大半：全選以後打字、貼上別的清單、刪掉清單。
    換掉的是前後都沒變的那一段以外的字：至少 3 個字，而且超過那個區原本的一半。打字、改錯字只換了一點。"""
    for key in ("zhuyin", "options"):
        a, b = old[key], new[key]
        start = len(os.path.commonprefix([a, b]))
        end = len(os.path.commonprefix([a[start:][::-1], b[start:][::-1]]))
        lost = len(a) - start - end
        if lost >= 3 and lost * 2 > len(a):
            return True
    return False


def backup_to_drop(lived):
    """備份太多時要刪哪一份：lived 是每一份（舊的在前）檔名上記的內容放了幾秒（打字時存的）；
    沒有記的（放了很久、被換掉一大半、不知道放了多久）是 None。回傳要刪的那一份的位置。
    最新的一份不刪。其他的先刪放得最短的；None 和放了 BACKUP_SETTLED_SECONDS 以上的都一樣，一樣的先刪最舊的。"""
    def score(i):
        seconds = lived[i]
        return (BACKUP_SETTLED_SECONDS if seconds is None else min(seconds, BACKUP_SETTLED_SECONDS), i)

    return min(range(len(lived) - 1), key=score)


def list_backups(folder):
    """備份資料夾裡的備份 → [(毫秒, 內容放了幾秒（不知道或放了很久的是 None）, 路徑)]，舊的在前。
    檔名不是 backup_name 的格式的檔案不算（也不會被刪）。"""
    out = []
    for path in Path(folder).iterdir():
        match = BACKUP_RE.match(path.name)
        if match is None or not path.is_file():
            continue
        try:
            ms = parse_time("{}:{}:{}".format(*match.groups()[:3]))
        except BadState:
            continue
        out.append((ms, None if match.group(4) is None else int(match.group(4)), path))
    return sorted(out, key=lambda b: (b[0], b[2].name))


def newest_backup(state_file):
    """存檔旁邊最新的備份的路徑；沒有（或讀不到資料夾）→ None。"""
    try:
        backups = list_backups(Path(state_file).parent / BACKUP_DIR_NAME)
    except OSError:
        return None
    return backups[-1][2] if backups else None


def atomic_write(path, data):
    path = Path(path)
    fd, tmp = tempfile.mkstemp(prefix="." + path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        fchmod = getattr(os, "fchmod", None)  # Windows 沒有
        if fchmod is not None:
            fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        _replace(tmp, str(path))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    if os.name == "posix":
        try:
            dir_fd = os.open(str(path.parent), os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass


def _replace(src, dst):
    # Windows：雲端同步程式或防毒軟體剛好開著存檔時，os.replace 會暫時失敗，等一下再試。
    for attempt in range(5):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if os.name != "nt" or attempt == 4:
                raise
            time.sleep(0.05 * (attempt + 1))


# ---------------------------------------------------------------------------- HTTP


def _printable(text, limit=200):
    """紀錄用：控制字元、空格、非 ASCII 字元都寫成跳脫序列，一個請求一定只佔一行。"""
    out = []
    for c in str(text)[:limit]:
        if " " < c < "\x7f":
            out.append(c)
        elif c == " ":
            out.append("\\x20")
        else:
            out.append(c.encode("unicode_escape").decode("ascii"))
    return "".join(out)


class _DeadlineReader(io.RawIOBase):
    """讀 socket，但整個請求只有一個期限：socket 的 timeout 只管每一次 recv，
    一點一點慢慢送資料的連線（每次都在 timeout 之前送一個位元組）會一直佔著。"""

    def __init__(self, sock, deadline):
        super().__init__()
        self._sock = sock
        self._deadline = deadline

    def readable(self):
        return True

    def readinto(self, buffer):
        left = self._deadline - time.monotonic()
        if left <= 0:
            raise socket.timeout("request deadline")
        self._sock.settimeout(left)
        return self._sock.recv_into(buffer)


def is_loopback(host):
    """127.0.0.0/8、::1（也包括 IPv4-mapped 的 ::ffff:127.x.x.x）和 localhost 是這台電腦自己；其他都不是。"""
    if str(host).lower() == "localhost":
        return True
    try:
        ip = ipaddress.ip_address(str(host))
    except ValueError:
        return False
    return (getattr(ip, "ipv4_mapped", None) or ip).is_loopback


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "zhuyin-drop"
    #: 看不懂的請求行也用 HTTP/1.0 回應（預設的 HTTP/0.9 只送內容，沒有狀態行，也沒有安全標頭）。
    default_request_version = "HTTP/1.0"
    error_message_format = "%(code)d %(message)s\n"
    error_content_type = "text/plain; charset=utf-8"

    def version_string(self):
        return self.server_version

    def setup(self):
        super().setup()
        # 讀請求用 _DeadlineReader：REQUEST_SECONDS 秒內沒送完整個請求（請求行、標頭、內容）就關掉連線
        self.rfile.close()  # 只是 makefile() 的包裝，socket 本身還開著
        self.rfile = io.BufferedReader(_DeadlineReader(self.connection, time.monotonic() + REQUEST_SECONDS))

    def flush_headers(self):
        # 開始送回應：寫 socket 的 timeout 不用讀請求時剩下的時間（sendall 的 timeout 是整次送完的時間）
        self.connection.settimeout(WRITE_SECONDS)
        super().flush_headers()

    def handle_one_request(self):
        # 和 BaseHTTPRequestHandler 一樣，但每一種方法都交給 _route（不認識的方法也回 404／405，不是 501）。
        # protocol_version 是 HTTP/1.0：每個連線只處理一個請求，回應完就關。
        try:
            self.raw_requestline = self.rfile.readline(65537)
            if len(self.raw_requestline) > 65536:
                self.requestline = ""
                self.request_version = ""
                self.command = ""
                self.send_error(414)
                return
            if not self.raw_requestline:
                self.close_connection = True
                return
            if not self.parse_request():
                return
            self._route()
            self.wfile.flush()
        except (socket.timeout, ConnectionError):
            self.close_connection = True

    # -- 紀錄：只有方法、路徑、狀態碼

    def log_request(self, code="-", size="-"):
        path = (getattr(self, "path", None) or "-").split("?", 1)[0].split("#", 1)[0]
        try:
            code = int(code)
        except (TypeError, ValueError):
            pass
        self.server.log_line("{} {} {}".format(_printable(self.command or "-", 16), _printable(path), code))

    def log_error(self, *_args):
        pass

    def log_message(self, *_args):
        pass

    # -- 回應

    def end_headers(self):
        for name, value in SECURITY_HEADERS:
            self.send_header(name, value)
        super().end_headers()

    def _send(self, status, body=b"", content_type=None, headers=()):
        self.send_response(status)
        if content_type:
            self.send_header("Content-Type", content_type)
        if status != 204:
            self.send_header("Content-Length", str(len(body)))
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        if body and status != 204 and self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(self, status, data, headers=()):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self._send(status, body, "application/json; charset=utf-8", (("Cache-Control", "no-store"),) + tuple(headers))

    def _send_text(self, status, text, headers=()):
        self._send(status, (text + "\n").encode("utf-8"), "text/plain; charset=utf-8", headers)

    # -- 路由

    def _route(self):
        path = self.path.split("?", 1)[0].split("#", 1)[0]
        if path == STATE_PATH:
            if self.command in ("GET", "HEAD"):
                self._get_state()
            elif self.command == "PUT":
                self._put_state()
            else:
                self._send_json(405, {"error": "method not allowed"}, (("Allow", "GET, HEAD, PUT"),))
            return
        found = self._static_file(path)
        if found is None:
            self._send_text(404, "404 Not Found")
        elif self.command not in ("GET", "HEAD"):
            self._send_text(405, "405 Method Not Allowed", (("Allow", "GET, HEAD"),))
        else:
            self._send_file(*found, page=TOP_FILES.get(path) == "index.html")

    def _static_file(self, path):
        """允許的靜態檔案 → (實際路徑, MIME)；其他的（包括目錄、隱藏檔、不認識的副檔名）→ None。"""
        app_dir = self.server.app_dir
        if path in TOP_FILES:
            root = app_dir
            candidate = app_dir / TOP_FILES[path]
        elif path.startswith("/" + STATIC_DIR + "/"):
            parts = path[len(STATIC_DIR) + 2:].split("/")
            if not all(SEGMENT_RE.match(part) for part in parts):
                return None
            root = app_dir / STATIC_DIR
            candidate = root.joinpath(*parts)
        else:
            return None
        mime = MIME_TYPES.get(candidate.suffix.lower())
        if mime is None:
            return None
        try:
            real = candidate.resolve(strict=True)
            real_root = root.resolve(strict=True)
        except (OSError, RuntimeError):
            return None
        if real.parent != real_root and real_root not in real.parents:
            return None
        if not real.is_file() or self.server.store.owns(real):
            return None
        return real, mime

    def _send_file(self, real, mime, page=False):
        try:
            with open(str(real), "rb") as f:
                body = f.read()
        except OSError:
            self._send_text(404, "404 Not Found")
            return
        if page:
            body = body.replace(STATIC_MARKER, SERVER_MARKER, 1)
            if self.headers.get("If-Modified-Since") is not None or self.headers.get("If-None-Match") is not None:
                body = body.replace(CACHE_MARKER, STALE_CACHE_MARKER, 1)
        self._send(200, body, mime, (("Cache-Control", "no-cache"),))

    # -- /api/state

    def _host_ok(self):
        # 標頭誰都能偽造（curl 之類的程式），所以還要看連線是不是從這台電腦來的（有設 ALLOWED_* 時除外）。
        if not (self.server.remote_peers_ok or is_loopback(self.client_address[0])):
            return False
        hosts = self.headers.get_all("Host") or []
        return len(hosts) == 1 and hosts[0].strip().lower() in self.server.allowed_hosts

    def _origin_ok(self):
        origins = self.headers.get_all("Origin") or []
        return len(origins) == 1 and origins[0].strip().lower() in self.server.allowed_origins

    def _json_content_type(self):
        values = self.headers.get_all("Content-Type") or []
        if len(values) != 1:
            return False
        media, *params = [p.strip() for p in values[0].split(";")]
        if media.lower() != "application/json":
            return False
        for param in params:
            if not param:
                continue
            name, _, value = param.partition("=")
            if name.strip().lower() != "charset" or value.strip().strip('"').lower() not in ("utf-8", "utf8"):
                return False
        return True

    def _get_state(self):
        if not self._host_ok():
            self._send_json(403, {"error": "forbidden"})
            return
        try:
            record = self.server.store.read()
        except OSError:
            self._send_json(500, {"error": "read failed"})
            return
        if record is None:
            self._send(204, headers=(("Cache-Control", "no-store"),))
        else:
            self._send_json(200, record)

    def _put_state(self):
        if not (self._host_ok() and self._origin_ok() and self.headers.get_all("X-Zhuyin-Drop") == ["1"]):
            self._send_json(403, {"error": "forbidden"})
            return
        if not self._json_content_type():
            self._send_json(415, {"error": "Content-Type must be application/json"})
            return
        lengths = self.headers.get_all("Content-Length") or []
        if self.headers.get("Transfer-Encoding") or len(lengths) != 1 or not _DIGITS_RE.match(lengths[0].strip()):
            self._send_json(400, {"error": "Content-Length required"})
            return
        digits = lengths[0].strip().lstrip("0") or "0"
        # 很長的數字一定超過上限（也不交給 int()：超過 4300 位數的字串 int() 會出錯）
        length = int(digits) if len(digits) <= 9 else MAX_BODY + 1
        if length > MAX_BODY:
            self._send_json(413, {"error": "too large"})
            return
        body = self.rfile.read(length) if length else b""
        if len(body) != length:
            self._send_json(400, {"error": "incomplete body"})
            return
        try:
            state = validate_put(parse_json(body.decode("utf-8")))
        except BAD_INPUT:
            self._send_json(400, {"error": "invalid state"})
            return
        try:
            record, based_on = self.server.store.merge(state)
        except (OSError, ValueError, OverflowError) as e:
            self.server.log_line("存檔失敗：{}".format(type(e).__name__))
            self._send_json(500, {"error": "write failed"})
            return
        self._send_json(200, record, ((BASED_ON_HEADER, based_on),) if based_on is not None else ())


def _loopback_names(port):
    names = ["localhost", "127.0.0.1", "[::1]"]
    out = {"{}:{}".format(name, port) for name in names}
    if port == 80:
        out.update(names)
    return out


class StateServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    # Windows 的 SO_REUSEADDR 會讓兩個程式聽同一個 port，所以只在其他系統打開。
    allow_reuse_address = os.name != "nt"

    def __init__(self, address, app_dir=APP_DIR, state_file=None, allowed_origins=(), allowed_hosts=(), log=None):
        if ":" in address[0]:
            self.address_family = socket.AF_INET6
        self.log = log if log is not None else sys.stderr
        self._log_lock = threading.Lock()
        super().__init__(address, Handler)
        self.app_dir = Path(app_dir).resolve()
        self.store = StateStore(state_file or self.app_dir / STATE_FILE_NAME, self.log_line)
        self.port = self.server_address[1]
        extra_hosts = {h.strip().lower() for h in allowed_hosts if h.strip()}
        extra_origins = {o.strip().rstrip("/").lower() for o in allowed_origins if o.strip()}
        self.allowed_hosts = _loopback_names(self.port) | extra_hosts
        self.allowed_origins = {"http://" + h for h in _loopback_names(self.port)} | extra_origins
        #: 有另外允許的 Host／Origin（tunnel、proxy）時，/api/state 也回應別的位址來的連線。
        self.remote_peers_ok = bool(extra_hosts or extra_origins)

    def server_bind(self):
        # 不用 HTTPServer.server_bind：它會查 socket.getfqdn()，有些電腦要等好幾秒。
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]

    def log_line(self, text):
        with self._log_lock:
            try:
                self.log.write(text + "\n")
                self.log.flush()
            except (OSError, ValueError):
                pass

    def shutdown_request(self, request):
        # 先送出 FIN，再讀掉對方還在送的資料（例如被拒絕的 PUT 沒讀的內容）才關：
        # 有沒讀的資料就關掉的話，對方會收到 RST，可能看不到已經送出的回應。
        # 全部最多 LINGER_SECONDS 秒：一點一點慢慢送的連線也不會一直佔著
        try:
            request.shutdown(socket.SHUT_WR)
            deadline = time.monotonic() + LINGER_SECONDS
            left = DRAIN_LIMIT
            while left > 0:
                wait = deadline - time.monotonic()
                if wait <= 0:
                    break
                request.settimeout(wait)
                chunk = request.recv(min(left, 65536))
                if not chunk:
                    break
                left -= len(chunk)
        except OSError:
            pass
        self.close_request(request)

    def handle_error(self, request, client_address):
        self.log_line("連線出錯：{}".format(sys.exc_info()[0].__name__))


# ---------------------------------------------------------------------------- 命令列


def _split_env(name):
    return [part.strip() for part in os.environ.get(name, "").split(",") if part.strip()]


def parse_port(text):
    """"8766" → 8766；不是 0–65535 的 ASCII 數字 → ValueError。"""
    text = str(text).strip()
    if not _DIGITS_RE.match(text) or len(text) > 5 or int(text) > 65535:
        raise ValueError(text)
    return int(text)


def _port_arg(text):
    try:
        return parse_port(text)
    except ValueError:
        raise argparse.ArgumentTypeError("port 要是 0–65535 之間的數字：{}".format(text)) from None


def _env_port():
    text = os.environ.get("PORT", "").strip()
    if not text:
        return DEFAULT_PORT
    try:
        return parse_port(text)
    except ValueError:
        raise SystemExit("PORT 要是 0–65535 之間的數字：{}".format(text)) from None


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")
        except (AttributeError, ValueError):
            pass
    parser = argparse.ArgumentParser(description="注音方塊雨：遊戲的檔案和存檔（saved-state.json）的本機伺服器")
    parser.add_argument("--port", type=_port_arg, default=_env_port(), help="port（預設 {}；0 = 隨便一個空的 port）".format(DEFAULT_PORT))
    parser.add_argument("--bind", default=os.environ.get("BIND", "").strip() or DEFAULT_BIND, help="聽哪個位址（預設 127.0.0.1：只有這台電腦）")
    parser.add_argument("--state-file", default=os.environ.get("STATE_FILE", "").strip() or str(APP_DIR / STATE_FILE_NAME), help="存檔的位置（預設：遊戲資料夾的 saved-state.json）")
    args = parser.parse_args(argv)
    state_file = Path(args.state_file).expanduser().absolute()
    if not state_file.parent.is_dir():
        print("找不到存檔的資料夾：{}".format(state_file.parent), file=sys.stderr)
        return 2
    try:
        httpd = StateServer((args.bind, args.port), APP_DIR, state_file, _split_env("ALLOWED_ORIGINS"), _split_env("ALLOWED_HOSTS"))
    except OSError as e:
        print("沒辦法在 {}:{} 啟動（{}）。這個 port 可能已經有程式在用，可以換一個，例如 --port 9000".format(args.bind, args.port, e), file=sys.stderr)
        return 1

    def stop(_signum, _frame):
        raise KeyboardInterrupt

    # Ctrl+C 一定能停（從背景啟動時 SIGINT 可能被設成忽略）；SIGTERM 也一樣好好地停。
    signal.signal(signal.SIGINT, signal.default_int_handler)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, stop)
    try:
        print("注音方塊雨：請用瀏覽器打開 http://localhost:{}/".format(httpd.port), flush=True)
        print("存檔：{}".format(state_file), flush=True)
        if not state_file.exists():
            # 第一次用、剛從還沒有 server.py 的版本換過來（瀏覽器快取裡可能還是舊版），或整個遊戲資料夾換過（存檔跟著不見了）
            print("這個資料夾還沒有 saved-state.json：第一個打開遊戲的瀏覽器的內容會存進去。", flush=True)
            backup = newest_backup(state_file)
            if backup is not None:
                # 備份是每次存檔「以前」的內容：saved-state.json 只是不見了的話，最後存的內容在瀏覽器裡，不在備份裡
                print("最新的備份是 {}：那是最後一次存檔以前的內容，沒有最後一次存的修改。".format(backup), flush=True)
                print("saved-state.json 只是不見了的話不用還原備份：用這台電腦最後改過清單的那個瀏覽器打開遊戲，"
                      "它記著最後的內容，會存回 saved-state.json（在別台電腦改的話，把那台電腦的 saved-state.json 複製過來）。", flush=True)
                print("要回到備份的內容的話：按 Ctrl+C 停止，把備份複製成 {}，再重新啟動。".format(state_file), flush=True)
            print("每個瀏覽器打開遊戲時，開始按鈕下面要有「已存到遊戲資料夾…」的小字；沒有的話是瀏覽器快取裡的舊版，"
                  "改的只存在那個瀏覽器：請按一次重新整理（Ctrl+R，Mac：Cmd+R）。", flush=True)
        if not is_loopback(args.bind):
            if httpd.remote_peers_ok:
                print("注意：伺服器聽 {}，而且設了 ALLOWED_ORIGINS／ALLOWED_HOSTS：連得到這個 port 的程式都讀得到、也改得了存檔"
                      "（標頭可以偽造）。只在只有可信任的 tunnel／proxy 連得到這個 port 時這樣設定。".format(args.bind), flush=True)
            else:
                print("注意：伺服器聽 {}，同一個網路的其他電腦也打得開遊戲；存檔只接受這台電腦自己的連線，"
                      "別台電腦讀不到也改不了。".format(args.bind), flush=True)
        print("按 Ctrl+C 停止。", flush=True)
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    print("已停止。", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
