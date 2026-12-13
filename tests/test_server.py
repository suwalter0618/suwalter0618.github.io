"""server.py 的測試（只用 Python 標準函式庫，Python 3.8 以上）。

    /home/tester/.cache/zhuyin-tools/.venv/bin/python -m unittest tests/test_server.py

每個測試在隨機 port 開一個 server（暫時的遊戲資料夾和存檔），用 socket 直接送 HTTP 請求，
這樣路徑、標頭都能照原樣送出（不會被 HTTP 函式庫整理掉）。
"""
import io
import json
import os
import re
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
# 不要在遊戲資料夾留下 __pycache__（資料夾會整個複製到別台電腦）
sys.dont_write_bytecode = True

import server  # noqa: E402

SECRET = "SECRET-DO-NOT-SERVE"
SETTINGS = {"fallSeconds": 7.5, "totalBlocks": None, "sound": False, "optionOrder": "fixed"}
#: 兩個區和設定（PUT 的內容再加上 version、每個欄位的修改時間 changedAt、改過的欄位 edited，見 put_body）。
STATE = {"zhuyin": "ㄇㄠ，ㄛ=噢", "options": "貓，狗", "settings": SETTINGS}
_last_time = [0]


def now_ms():
    """每次都比上一次新的時間（毫秒）：每個 PUT 都是剛剛改的。"""
    _last_time[0] = max(int(time.time() * 1000), _last_time[0] + 1)
    return _last_time[0]


def put_body(state=STATE, times=None, edited=None):
    """PUT /api/state 的內容：六個欄位都是 times（預設：現在）改的，edited 預設是全部。"""
    when = now_ms() if times is None else times
    return {
        "version": 2,
        **state,
        "changedAt": {key: server.format_time(when) for key in server.FIELDS},
        "edited": list(server.FIELDS) if edited is None else edited,
    }
SECURITY = {
    "content-security-policy": server.CSP,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
}


class Response:
    def __init__(self, raw):
        head, _, self.body = raw.partition(b"\r\n\r\n")
        lines = head.decode("iso-8859-1").split("\r\n")
        self.status_line = lines[0]
        self.status = int(lines[0].split()[1])
        self.headers = []
        for line in lines[1:]:
            name, _, value = line.partition(":")
            self.headers.append((name.strip().lower(), value.strip()))

    def header(self, name):
        values = [v for k, v in self.headers if k == name.lower()]
        return values[0] if values else None

    def json(self):
        return json.loads(self.body.decode("utf-8"))


def raw_request(port, data, timeout=10, host="127.0.0.1", source=None):
    with socket.create_connection((host, port), timeout=timeout, source_address=source) as sock:
        sock.sendall(data)
        chunks = []
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            chunks.append(chunk)
    return Response(b"".join(chunks))


def make_app(root):
    """暫時的遊戲資料夾：允許的檔案、不該送出的檔案（內容都有 SECRET）和外面的檔案。"""
    files = {
        "index.html": '<!doctype html><meta name="zhuyin-drop-state" content="local"><meta name="zhuyin-drop-cache" content=""><title>index</title>',
        "styles.css": "body { color: black; }",
        "favicon.svg": "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
        "src/main.js": "export const main = 1;",
        "src/ui/view.mjs": "export const view = 1;",
        "src/data/table.json": '{"a": 1}',
        "src/notes.txt": SECRET,
        "src/.hidden.js": SECRET,
        "src/.secret/x.js": SECRET,
        "README.md": SECRET,
        "NOTICE.md": SECRET,
        "run.sh": SECRET,
        "server.py": SECRET,
        "saved-state.json": SECRET,
        ".gitignore": SECRET,
        ".git/config": SECRET,
        ".git/HEAD": SECRET,
        "tests/a.test.mjs": SECRET,
        "e2e/smoke.py": SECRET,
        "tools/build.py": SECRET,
    }
    app = root / "app"
    for rel, text in files.items():
        path = app / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    (root / "outside.js").write_text(SECRET, encoding="utf-8")
    try:
        os.symlink(str(root / "outside.js"), str(app / "src" / "link.js"))
    except (OSError, NotImplementedError):  # Windows 沒有權限建 symlink
        pass
    return app


def lan_address():
    """這台電腦不是 loopback 的 IPv4 位址（用來從「別台電腦」連線）；找不到 → None。"""
    try:
        candidates = socket.gethostbyname_ex(socket.gethostname())[2]
    except OSError:
        candidates = []
    for ip in candidates:
        if server.is_loopback(ip):
            continue
        try:
            with socket.socket() as sock:
                sock.bind((ip, 0))
        except OSError:
            continue
        return ip
    return None


class ServerTestCase(unittest.TestCase):
    allowed_origins = ()
    allowed_hosts = ()
    bind = "127.0.0.1"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="zhuyin-server-test-")
        root = Path(self.tmp.name)
        self.app = make_app(root)
        self.state_dir = root / "state"
        self.state_dir.mkdir()
        self.state_file = self.state_dir / "saved-state.json"
        self.log = io.StringIO()
        self.httpd = server.StateServer(
            (self.bind, 0), self.app, self.state_file, self.allowed_origins, self.allowed_hosts, log=self.log
        )
        self.port = self.httpd.port
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)
        self.tmp.cleanup()

    # -- 請求

    def request(self, method, path, headers=None, body=None, host="default"):
        lines = ["{} {} HTTP/1.1".format(method, path)]
        if host == "default":
            host = "127.0.0.1:{}".format(self.port)
        if host is not None:
            lines.append("Host: " + host)
        items = list(headers.items()) if isinstance(headers, dict) else list(headers or [])
        if body is not None:
            if isinstance(body, str):
                body = body.encode("utf-8")
            if not any(k.lower() in ("content-length", "transfer-encoding") for k, _ in items):
                items.append(("Content-Length", str(len(body))))
        lines.extend("{}: {}".format(k, v) for k, v in items)
        data = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8") + (body or b"")
        return raw_request(self.port, data)

    def origin(self, name="127.0.0.1"):
        return "http://{}:{}".format(name, self.port)

    def put_headers(self, **override):
        headers = {"Origin": self.origin(), "X-Zhuyin-Drop": "1", "Content-Type": "application/json"}
        headers.update(override)
        return {k: v for k, v in headers.items() if v is not None}

    def put(self, state=STATE, headers=None, host="default", body=None):
        """state：兩個區和設定（包成剛改的 PUT），或 put_body() 做好的整個內容。"""
        if body is None:
            body = json.dumps(state if "version" in state else put_body(state), ensure_ascii=False)
        return self.request("PUT", "/api/state", headers if headers is not None else self.put_headers(), body, host)

    def stored(self):
        return json.loads(self.state_file.read_text(encoding="utf-8"))

    def assert_security_headers(self, res):
        for name, value in SECURITY.items():
            self.assertEqual(res.header(name), value, "{} on {}".format(name, res.status_line))
        cors = [k for k, _ in res.headers if k.startswith("access-control-")]
        self.assertEqual(cors, [], res.status_line)


class StaticFilesTest(ServerTestCase):
    def test_allowlisted_files_with_mime_types(self):
        cases = [
            ("/", "text/html; charset=utf-8", "<title>index</title>"),
            ("/index.html", "text/html; charset=utf-8", "<title>index</title>"),
            ("/?test=1&seed=3", "text/html; charset=utf-8", "<title>index</title>"),
            ("/styles.css", "text/css; charset=utf-8", "color: black"),
            ("/favicon.svg", "image/svg+xml", "<svg"),
            ("/src/main.js", "text/javascript; charset=utf-8", "main = 1"),
            ("/src/main.js?v=2", "text/javascript; charset=utf-8", "main = 1"),
            ("/src/ui/view.mjs", "text/javascript; charset=utf-8", "view = 1"),
            ("/src/data/table.json", "application/json; charset=utf-8", '"a"'),
        ]
        for path, mime, text in cases:
            with self.subTest(path=path):
                res = self.request("GET", path)
                self.assertEqual(res.status, 200)
                self.assertEqual(res.header("content-type"), mime)
                self.assertIn(text, res.body.decode("utf-8"))
                self.assertEqual(res.header("content-length"), str(len(res.body)))
                self.assert_security_headers(res)

    def test_page_tells_the_game_that_the_state_server_is_here(self):
        for path in ("/", "/index.html", "/?test=1"):
            with self.subTest(path=path):
                res = self.request("GET", path)
                self.assertIn(server.SERVER_MARKER, res.body)
                self.assertNotIn(server.STATIC_MARKER, res.body)
                self.assertEqual(res.header("content-length"), str(len(res.body)))
        self.assertIn(server.STATIC_MARKER, (self.app / "index.html").read_bytes(), "the file itself is unchanged")
        (self.app / "src" / "page.js").write_bytes(server.STATIC_MARKER)
        self.assertEqual(self.request("GET", "/src/page.js").body, server.STATIC_MARKER, "only index.html is changed")

    def test_page_tells_the_game_when_the_browser_has_a_copy_from_another_server(self):
        # server.py 不送 Last-Modified、ETag：條件式請求表示瀏覽器快取裡的這一頁是別的伺服器（例如以前的 run.sh 用的
        # python3 -m http.server）送的，src/*.js 可能也還是快取裡的舊版
        plain = self.request("GET", "/")
        self.assertIn(server.CACHE_MARKER, plain.body)
        self.assertNotIn(server.STALE_CACHE_MARKER, plain.body)
        self.assertIsNone(plain.header("last-modified"))
        self.assertIsNone(plain.header("etag"))
        for path in ("/", "/index.html", "/?test=1"):
            for name, value in (("If-Modified-Since", "Fri, 11 Dec 2026 06:30:31 GMT"), ("If-None-Match", '"5f3-1"'), ("If-Modified-Since", "")):
                with self.subTest(path=path, header=name, value=value):
                    res = self.request("GET", path, {name: value})
                    self.assertEqual(res.status, 200)
                    self.assertIn(server.STALE_CACHE_MARKER, res.body)
                    self.assertNotIn(server.CACHE_MARKER, res.body)
                    self.assertIn(server.SERVER_MARKER, res.body)
                    self.assertEqual(res.header("content-length"), str(len(res.body)))
                    self.assertEqual(res.header("cache-control"), "no-cache")
                    self.assert_security_headers(res)
        head = self.request("HEAD", "/", {"If-Modified-Since": "Fri, 11 Dec 2026 06:30:31 GMT"})
        self.assertEqual((head.status, head.body), (200, b""))
        self.assertEqual(head.header("content-length"), str(len(self.request("GET", "/", {"If-None-Match": "x"}).body)))
        # 只換 index.html
        (self.app / "src" / "page.js").write_bytes(server.CACHE_MARKER)
        self.assertEqual(self.request("GET", "/src/page.js", {"If-None-Match": "x"}).body, server.CACHE_MARKER)
        self.assertIn(server.CACHE_MARKER, (self.app / "index.html").read_bytes(), "the file itself is unchanged")

    def test_head_sends_headers_only(self):
        res = self.request("HEAD", "/src/main.js")
        self.assertEqual(res.status, 200)
        self.assertEqual(res.body, b"")
        self.assertEqual(res.header("content-length"), str(len("export const main = 1;")))

    def test_everything_else_is_404(self):
        paths = [
            "/README.md", "/NOTICE.md", "/run.sh", "/server.py", "/saved-state.json", "/.gitignore",
            "/.git/config", "/.git/HEAD", "/.git/", "/tests/a.test.mjs", "/tests/", "/e2e/smoke.py", "/tools/build.py",
            "/index.htm", "/INDEX.HTML", "/favicon.ico", "/src", "/src/", "/src/ui", "/src/ui/", "/src/data/",
            "/src/notes.txt", "/src/.hidden.js", "/src/.secret/x.js", "/src/link.js", "/src/missing.js", "/api", "/api/",
            "/api/state/", "/api/other",
        ]
        for path in paths:
            with self.subTest(path=path):
                res = self.request("GET", path)
                self.assertEqual(res.status, 404)
                self.assertNotIn(SECRET.encode(), res.body)
                self.assert_security_headers(res)

    def test_path_traversal_is_404(self):
        paths = [
            "/src/../README.md",
            "/src/./main.js",
            "/src//main.js",
            "/src/ui/../../README.md",
            "/src/..%2fREADME.md",
            "/src/%2e%2e/README.md",
            "/src/%2E%2E%2FREADME.md",
            "/%2e%2e/%2e%2e/etc/passwd",
            "/src/%252e%252e/README.md",
            "/src/%252e%252e%252fREADME.md",
            "/src/%6d%61%69%6e.js",
            "/src/..\\README.md",
            "/src\\..\\README.md",
            "/src/ui/..\\..\\README.md",
            "/src/%5c..%5cREADME.md",
            "/src/main.js%00",
            "/src/main.js/",
            "/src/main.js.",
            "/src/main.js::$DATA",
            "/src/MAIN~1.JS",
            "/src/~/main.js",
            "//etc/passwd",
            "/src/" + "a/" * 200 + "x.js",
            "README.md",
            "*",
            "http://127.0.0.1/README.md",
        ]
        for path in paths:
            with self.subTest(path=path):
                res = self.request("GET", path)
                self.assertEqual(res.status, 404)
                self.assertNotIn(SECRET.encode(), res.body)

    def test_no_directory_listing(self):
        res = self.request("GET", "/src/")
        self.assertEqual(res.status, 404)
        self.assertNotIn(b"main.js", res.body)

    def test_other_methods(self):
        for method in ("POST", "PUT", "DELETE", "PATCH", "OPTIONS", "BREW"):
            with self.subTest(method=method):
                res = self.request(method, "/index.html", body="x")
                self.assertEqual(res.status, 405)
                self.assertEqual(res.header("allow"), "GET, HEAD")
                self.assert_security_headers(res)
                res = self.request(method, "/README.md", body="x")
                self.assertEqual(res.status, 404)

    def test_cors_preflight_gets_no_cors_headers(self):
        for path in ("/api/state", "/index.html"):
            res = self.request("OPTIONS", path, {
                "Origin": "http://evil.example",
                "Access-Control-Request-Method": "PUT",
                "Access-Control-Request-Headers": "content-type, x-zhuyin-drop",
            })
            self.assertEqual(res.status, 405)
            self.assert_security_headers(res)

    def test_server_header_has_no_versions(self):
        res = self.request("GET", "/")
        self.assertEqual(res.header("server"), "zhuyin-drop")

    def test_malformed_request_still_gets_security_headers(self):
        res = raw_request(self.port, b"GET / x HTTP/1.1\r\n\r\n")
        self.assertEqual(res.status, 400)
        self.assert_security_headers(res)

    def test_bad_request_lines_get_a_status_line_and_security_headers(self):
        # 預設的 HTTP/0.9 回應只有內容：沒有狀態行，也沒有 CSP 之類的標頭
        cases = [
            (b"GET / HTTP/9\r\n\r\n", 400),
            (b"GET / HTTP/1\r\n\r\n", 400),
            (b"GET / FTP/1.0\r\n\r\n", 400),
            (b"GARBAGE\r\n\r\n", 400),
            (b"PUT /api/state\r\n\r\n", 400),
            (b"GET / HTTP/2.0\r\n\r\n", 505),
            (b"GET /\r\n\r\n", 200),
        ]
        for data, status in cases:
            with self.subTest(data=data):
                res = raw_request(self.port, data)
                self.assertTrue(res.status_line.startswith("HTTP/1.0 "), res.status_line)
                self.assertEqual(res.status, status)
                self.assert_security_headers(res)


class StateTest(ServerTestCase):
    def test_get_204_when_no_file(self):
        res = self.request("GET", "/api/state")
        self.assertEqual(res.status, 204)
        self.assertEqual(res.body, b"")
        self.assertEqual(res.header("cache-control"), "no-store")
        self.assert_security_headers(res)

    def test_put_then_get(self):
        body = put_body()
        res = self.put(body)
        self.assertEqual(res.status, 200, res.body)
        record = res.json()
        updated = record["updatedAt"]
        self.assertRegex(updated, r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        # 回應是整份存檔：內容、每個欄位的修改時間（瀏覽器送來的）
        self.assertEqual(record, {"version": 2, "updatedAt": updated, **STATE, "changedAt": body["changedAt"]})
        self.assertEqual(res.header("cache-control"), "no-store")
        self.assert_security_headers(res)
        res = self.request("GET", "/api/state")
        self.assertEqual(res.status, 200)
        self.assertEqual(res.header("content-type"), "application/json; charset=utf-8")
        self.assertEqual(res.header("cache-control"), "no-store")
        self.assertEqual(res.json(), record)
        self.assertEqual(self.stored(), record)
        self.assert_security_headers(res)

    def test_put_merges_each_field_and_the_latest_edit_wins(self):
        t = now_ms()
        self.assertEqual(self.put(put_body(times=t)).status, 200)
        # 只看 edited 的欄位：沒列出來的欄位就算內容不一樣、時間比較新也不換（例如這個瀏覽器還沒看過的別的瀏覽器的修改）
        res = self.put(put_body({**STATE, "zhuyin": "ㄍㄡˇ", "options": "OLD", "settings": {**SETTINGS, "sound": True}},
                                times=t + 10, edited=["zhuyin"]))
        self.assertEqual(res.status, 200, res.body)
        self.assertEqual((res.json()["zhuyin"], res.json()["options"], res.json()["settings"]["sound"]), ("ㄍㄡˇ", STATE["options"], False))
        self.assertEqual(server.parse_time(res.json()["changedAt"]["zhuyin"]), t + 10)
        self.assertEqual(server.parse_time(res.json()["changedAt"]["options"]), t)
        # 比存檔裡的舊：留著存檔的（後來改的算數）
        res = self.put(put_body({**STATE, "zhuyin": "ㄅ"}, times=t + 5, edited=["zhuyin"]))
        self.assertEqual(res.status, 200, res.body)
        self.assertEqual(res.json()["zhuyin"], "ㄍㄡˇ")
        # 設定一個一個看
        res = self.put(put_body({**STATE, "settings": {**SETTINGS, "fallSeconds": 20, "optionOrder": "shuffle"}}, times=t + 20, edited=["fallSeconds"]))
        self.assertEqual(res.json()["settings"], {**SETTINGS, "fallSeconds": 20})
        self.assertEqual(self.stored(), res.json())

    def test_unchanged_put_does_not_rewrite_the_file(self):
        body = put_body()
        first = self.put(body).json()
        before = self.state_file.read_bytes()
        for again in (body, put_body(times=1000), put_body(edited=[])):
            res = self.put(again)
            self.assertEqual(res.status, 200)
            self.assertEqual(res.json(), first)
        self.assertEqual(self.state_file.read_bytes(), before)

    def test_without_a_file_the_whole_put_is_taken(self):
        # 第一個瀏覽器的內容就變成大家的：edited 是空的也一樣
        res = self.put(put_body(times=12345, edited=[]))
        self.assertEqual(res.status, 200)
        self.assertEqual(server.record_values(res.json()), {"zhuyin": STATE["zhuyin"], "options": STATE["options"], **SETTINGS})
        self.assertEqual(set(server.record_times(res.json()).values()), {12345})

    def test_put_answer_says_which_save_it_was_merged_into(self):
        # 瀏覽器看得出那一份存檔是不是它上次看過以後才寫的（例如整個資料夾換過、別的瀏覽器用比較舊的內容重新做的存檔）
        res = self.put(put_body(edited=[]))
        self.assertEqual(res.status, 200)
        self.assertIsNone(res.header(server.BASED_ON_HEADER), "no file yet: the whole PUT is taken")
        first = res.json()["updatedAt"]
        t = now_ms() + 1000
        res = self.put(put_body({**STATE, "zhuyin": "ㄅ"}, times=t, edited=["zhuyin"]))
        self.assertEqual(res.header(server.BASED_ON_HEADER), first)
        second = res.json()["updatedAt"]
        self.assertNotEqual(second, first)
        # 沒有改到東西（不寫檔案）：還是那一份
        res = self.put(put_body({**STATE, "zhuyin": "ㄅ"}, times=t, edited=["zhuyin"]))
        self.assertEqual(res.header(server.BASED_ON_HEADER), second)
        self.assertEqual(res.json()["updatedAt"], second)
        # 換成別的檔案（從別台電腦複製、還原的備份）：合併進去的是換上的那一份
        copied = server.make_record({"zhuyin": "ㄇ", "options": "貓", **SETTINGS}, {f: 0 for f in server.FIELDS}, 1000)
        self.state_file.write_text(json.dumps(copied), encoding="utf-8")
        res = self.put(put_body({**STATE, "options": "狗"}, edited=["options"]))
        self.assertEqual(res.header(server.BASED_ON_HEADER), copied["updatedAt"])
        # 檔案被刪掉、server.py 還記著最後一份：合併進去的是那一份
        last = res.json()["updatedAt"]
        self.state_file.unlink()
        res = self.put(put_body({**STATE, "options": "魚"}, edited=["options"]))
        self.assertEqual(res.header(server.BASED_ON_HEADER), last)
        # GET 沒有這個標頭（存檔本身就是那一份）
        self.assertIsNone(self.request("GET", "/api/state").header(server.BASED_ON_HEADER))

    def test_deleted_or_broken_file_is_rebuilt_from_the_last_good_save(self):
        for how in ("deleted", "broken"):
            with self.subTest(how=how):
                t = now_ms()
                self.assertEqual(self.put(put_body({**STATE, "zhuyin": "NEWEST"}, times=t)).status, 200)
                if how == "deleted":
                    self.state_file.unlink()
                else:
                    self.state_file.write_text("{oops", encoding="utf-8")
                self.assertEqual(self.request("GET", "/api/state").status, 204)
                # 比較舊的瀏覽器先打開（沒有修改，edited 是空的）：存回去的是最後的存檔，不是它的舊內容
                res = self.put(put_body({**STATE, "zhuyin": "OLD", "options": "OLD"}, times=t - 86400000, edited=[]))
                self.assertEqual(res.status, 200)
                self.assertEqual((self.stored()["zhuyin"], self.stored()["options"]), ("NEWEST", STATE["options"]))
                # 它還沒存進去的修改照樣合併
                self.put(put_body({**STATE, "options": "EDIT"}, edited=["options"]))
                self.assertEqual((self.stored()["zhuyin"], self.stored()["options"]), ("NEWEST", "EDIT"))
                self.put(put_body(edited=["options"]))
        # server.py 重新啟動以後就沒有記著的存檔了：第一個瀏覽器的內容
        self.state_file.unlink()
        self.httpd.store._last = None
        self.put(put_body({**STATE, "zhuyin": "OLD"}, times=1, edited=[]))
        self.assertEqual(self.stored()["zhuyin"], "OLD")

    def test_older_and_partial_files_are_read(self):
        # 上一版（version 1，沒有 changedAt）：每個欄位當成 1970 年改的，任何修改都比它新
        legacy = {"version": 1, "updatedAt": "2026-12-12T01:00:00.000Z", **STATE}
        self.state_file.write_text(json.dumps(legacy, ensure_ascii=False), encoding="utf-8")
        res = self.request("GET", "/api/state")
        self.assertEqual(res.status, 200)
        self.assertEqual(res.json(), {**legacy, "version": 2, "changedAt": {key: "1970-01-01T00:00:00.000Z" for key in server.FIELDS}})
        res = self.put(put_body({**STATE, "zhuyin": "ㄍㄡˇ"}, times=1, edited=["zhuyin"]))
        self.assertEqual(res.json()["zhuyin"], "ㄍㄡˇ")
        self.assertEqual(self.stored()["version"], 2)
        # version 2：changedAt 可以省略（整個或幾個欄位）
        partial = {"version": 2, "updatedAt": "2026-12-12T01:00:00.000Z", **STATE, "changedAt": {"zhuyin": "2026-12-12T00:00:00.000Z"}}
        self.state_file.write_text(json.dumps(partial, ensure_ascii=False), encoding="utf-8")
        times = server.record_times(self.request("GET", "/api/state").json())
        self.assertEqual(times, {**{key: 0 for key in server.FIELDS}, "zhuyin": server.parse_time("2026-12-12T00:00:00.000Z")})
        del partial["changedAt"]
        self.state_file.write_text(json.dumps(partial, ensure_ascii=False), encoding="utf-8")
        self.assertEqual(self.request("GET", "/api/state").status, 200)

    def test_same_time_with_other_content_is_the_later_save(self):
        # 兩個瀏覽器剛好用了同一個修改時間（例如從時鐘比較快的電腦複製過來的檔案，兩邊都改了）：後存進來的算數
        ahead = now_ms() + 600000
        self.assertEqual(self.put(put_body(times=ahead)).status, 200)
        first = self.put(put_body({**STATE, "zhuyin": "ㄇㄠ，ㄚ"}, times=ahead + 1, edited=["zhuyin"])).json()
        self.assertEqual(first["zhuyin"], "ㄇㄠ，ㄚ")
        later = self.put(put_body({**STATE, "zhuyin": "ㄇㄠ，ㄧ"}, times=ahead + 1, edited=["zhuyin"])).json()
        self.assertEqual((later["zhuyin"], server.parse_time(later["changedAt"]["zhuyin"])), ("ㄇㄠ，ㄧ", ahead + 1))
        self.assertEqual(self.stored()["zhuyin"], "ㄇㄠ，ㄧ")

    def test_edits_at_the_last_millisecond_are_still_saved(self):
        # 存檔裡的修改時間是最後一毫秒：瀏覽器的修改時間也只能是它，每次修改照樣存得進去
        last = server.MAX_TIME_MS - 1
        stored = {"version": 2, "updatedAt": "2026-12-12T01:00:00.000Z", **STATE, "changedAt": {"options": server.format_time(last)}}
        self.state_file.write_text(json.dumps(stored, ensure_ascii=False), encoding="utf-8")
        for options in ("貓，狗", "貓，狗，魚", "貓"):
            with self.subTest(options=options):
                res = self.put(put_body({**STATE, "options": options}, times=last, edited=["options"]))
                self.assertEqual(res.status, 200, res.body)
                self.assertEqual(res.json()["options"], options)
                self.assertEqual(self.stored()["options"], options)

    def test_an_edit_handled_before_does_not_come_back_after_the_file_is_replaced(self):
        # 分頁打完字馬上關掉：keepalive 的 PUT 存進去了，瀏覽器沒等到回應，修改還記著，之後會再送一次
        t = now_ms()
        self.assertEqual(self.put(put_body(times=t)).status, 200)
        sent = put_body({**STATE, "zhuyin": "ㄅㄚ，ㄆ"}, times=t + 1000, edited=["zhuyin"])
        self.assertEqual(self.put(sent).json()["zhuyin"], "ㄅㄚ，ㄆ")
        # 別的瀏覽器的修改輸給了存檔裡比較新的：也算處理過
        lost = put_body({**STATE, "options": "OLD"}, times=t - 1000, edited=["options"])
        self.assertEqual(self.put(lost).json()["options"], STATE["options"])
        # saved-state.json 換成 A 電腦比較早存的檔案（README 的「手動」複製、還原的備份）
        copied = {"version": 2, "updatedAt": server.format_time(t - 3600000), "zhuyin": "ㄇㄠ，ㄍㄡˇ", "options": "貓，狗",
                  "settings": {**SETTINGS, "fallSeconds": 20}, "changedAt": {key: server.format_time(t - 3600000) for key in server.FIELDS}}
        self.state_file.write_text(json.dumps(copied, ensure_ascii=False), encoding="utf-8")
        for body in (sent, lost):
            res = self.put(body)
            self.assertEqual(res.status, 200, res.body)
        record = self.stored()
        self.assertEqual(server.record_values(record), server.record_values(server.validate_stored(copied)), "the copied file is kept")
        # 那個欄位的時間比送來的修改新一點：每一版的瀏覽器看了回應都會拿掉它，不會一直重送
        self.assertEqual(server.parse_time(record["changedAt"]["zhuyin"]), t + 1001)
        self.assertEqual(server.parse_time(record["changedAt"]["options"]), t - 999)
        self.assertEqual(server.parse_time(record["changedAt"]["sound"]), t - 3600000)
        # 沒收過的修改照「最後改的算數」：比複製過來的新就存進去
        res = self.put(put_body({**STATE, "zhuyin": "NEW"}, times=t + 2000, edited=["zhuyin"]))
        self.assertEqual(res.json()["zhuyin"], "NEW")
        # server.py 重新啟動以後就不記得了（README 有寫）
        self.state_file.write_text(json.dumps(copied, ensure_ascii=False), encoding="utf-8")
        self.httpd.store._handled.clear()
        self.assertEqual(self.put(sent).json()["zhuyin"], "ㄅㄚ，ㄆ")

    def test_a_failed_write_is_not_remembered(self):
        # 寫不進去（500）的修改瀏覽器會再送：那時候要存，不能當成處理過
        self.assertEqual(self.put().status, 200)
        body = put_body({**STATE, "zhuyin": "ㄍㄡˇ"}, edited=["zhuyin"])
        with mock.patch.object(server.os, "replace", side_effect=OSError("disk full")):
            self.assertEqual(self.put(body).status, 500)
        res = self.put(body)
        self.assertEqual(res.status, 200)
        self.assertEqual(self.stored()["zhuyin"], "ㄍㄡˇ")

    def test_handled_edits_are_bounded(self):
        store = self.httpd.store
        for i in range(server.HANDLED_LIMIT + 50):
            store._remember([server.edit_key("zhuyin", i, "x")])
        self.assertEqual(len(store._handled), server.HANDLED_LIMIT)
        self.assertNotIn(server.edit_key("zhuyin", 0, "x"), store._handled)
        self.assertIn(server.edit_key("zhuyin", server.HANDLED_LIMIT + 49, "x"), store._handled)

    def test_times_before_1970_are_a_broken_file_and_a_bad_put(self):
        # 瀏覽器只讀得懂 1970 年以後的時間：更早的當成壞掉的檔案（瀏覽器才不會整個讀不到、也不會一直存不進去）
        good = {"version": 2, "updatedAt": "2026-12-12T01:00:00.000Z", **STATE}
        for name, data in (
            ("changedAt 1900", {**good, "changedAt": {"zhuyin": "1900-01-01T00:00:00.000Z"}}),
            ("updatedAt 1969", {**good, "updatedAt": "1969-07-20T20:17:00.000Z"}),
            ("changedAt year 999", {**good, "changedAt": {"zhuyin": "0999-01-01T00:00:00.000Z"}}),
            ("updatedAt year 999", {**good, "updatedAt": "0999-12-12T01:00:00.000Z"}),
            ("last version, 1969", {**good, "version": 1, "updatedAt": "1969-12-31T23:59:59.999Z"}),
        ):
            with self.subTest(name):
                self.log.truncate(0)
                self.log.seek(0)
                self.httpd.store._warned = None
                self.state_file.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
                self.assertEqual(self.request("GET", "/api/state").status, 204)
                self.assertIn("格式不對", self.log.getvalue())
                res = self.put({**STATE, "zhuyin": name})
                self.assertEqual(res.status, 200, res.body)
                self.assertEqual(self.stored()["zhuyin"], name)
                self.assertEqual(self.request("GET", "/api/state").status, 200)
        for bad in ("1969-12-31T23:59:59.999Z", "0999-01-01T00:00:00.000Z", "0001-01-01T00:00:00.000Z"):
            with self.subTest(put=bad):
                body = put_body()
                body["changedAt"]["sound"] = bad
                self.assertEqual(self.put(body).status, 400)
        self.assertEqual(self.put().status, 200)
        self.assertNotIn("存檔失敗", self.log.getvalue())

    def test_format_time_always_writes_what_parse_time_reads(self):
        for ms in (0, 1, 999, 1000, server.parse_time("2026-12-12T03:04:05.678Z"), server.MAX_TIME_MS - 1):
            with self.subTest(ms=ms):
                text = server.format_time(ms)
                self.assertRegex(text, r"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z\Z")
                self.assertEqual(server.parse_time(text), ms)
        self.assertEqual(server.format_time(0), "1970-01-01T00:00:00.000Z")
        self.assertEqual(server.format_time(server.MAX_TIME_MS - 1), "9999-12-31T23:59:59.998Z")

    def test_put_accepts_every_loopback_host_and_origin(self):
        names = ["localhost", "127.0.0.1", "[::1]", "LOCALHOST"]
        for host in names:
            for origin in names:
                with self.subTest(host=host, origin=origin):
                    res = self.put(host="{}:{}".format(host, self.port), headers=self.put_headers(Origin=self.origin(origin)))
                    self.assertEqual(res.status, 200, res.body)
        res = self.put(headers=self.put_headers(**{"Content-Type": "application/json; charset=UTF-8"}))
        self.assertEqual(res.status, 200)
        res = self.request("GET", "/api/state", host="localhost:{}".format(self.port))
        self.assertEqual(res.status, 200)

    def test_atomic_write_and_file_mode(self):
        calls = []
        real_replace = os.replace

        def spy(src, dst):
            calls.append((Path(src), Path(dst)))
            self.assertTrue(Path(src).is_file())
            return real_replace(src, dst)

        with mock.patch.object(server.os, "replace", spy):
            self.assertEqual(self.put().status, 200)
        self.assertEqual(len(calls), 1)
        src, dst = calls[0]
        self.assertEqual(src.parent, self.state_dir)
        self.assertEqual(dst, self.state_file)
        self.assertTrue(src.name.startswith(".saved-state.json.") and src.name.endswith(".tmp"), src.name)
        self.assertEqual(sorted(p.name for p in self.state_dir.iterdir()), ["saved-state.json"])
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(self.state_file.stat().st_mode), 0o600)
        text = self.state_file.read_text(encoding="utf-8")
        self.assertIn("ㄇㄠ", text, "the file is readable UTF-8, not \\u escapes")

    def test_failed_write_keeps_the_old_file(self):
        self.assertEqual(self.put().status, 200)
        before = self.state_file.read_bytes()
        with mock.patch.object(server.os, "replace", side_effect=OSError("disk full")):
            res = self.put({**STATE, "zhuyin": "ㄍㄡˇ"})
        self.assertEqual(res.status, 500)
        self.assertEqual(self.state_file.read_bytes(), before)
        # 沒有留下暫存檔（備份也一樣寫不進去：只有空的備份資料夾）
        self.assertEqual(sorted(str(p.relative_to(self.state_dir)) for p in self.state_dir.rglob("*")),
                         ["saved-state-backups", "saved-state.json"])
        self.assertNotIn("disk full", self.log.getvalue())

    def test_updated_at_always_increases(self):
        stamps = [self.put().json()["updatedAt"] for _ in range(5)]
        ms = [server.parse_time(s) for s in stamps]
        self.assertEqual(ms, sorted(set(ms)))
        # 別台電腦的時鐘比較快：新的 updatedAt 還是比較新
        future = server.format_time(int(time.time() * 1000) + 10 ** 9)
        self.state_file.write_text(json.dumps({**self.stored(), "updatedAt": future}), encoding="utf-8")
        later = self.put().json()["updatedAt"]
        self.assertEqual(server.parse_time(later), server.parse_time(future) + 1)

    def test_updated_at_at_the_end_of_time(self):
        # datetime 寫不出比 9999-12-31T23:59:59.999Z 更新的時間：這樣的存檔當成壞掉的，PUT 照樣存得進去
        last = {"version": 1, **STATE, "updatedAt": "9999-12-31T23:59:59.999Z"}
        self.state_file.write_text(json.dumps(last, ensure_ascii=False), encoding="utf-8")
        self.assertEqual(self.request("GET", "/api/state").status, 204)
        res = self.put({**STATE, "zhuyin": "ㄍㄡˇ"})
        self.assertEqual(res.status, 200, res.body)
        self.assertLess(server.parse_time(res.json()["updatedAt"]), server.MAX_TIME_MS)
        self.assertEqual(self.stored()["zhuyin"], "ㄍㄡˇ")
        self.assertEqual(self.request("GET", "/api/state").status, 200)
        # 再早一毫秒還可以用：下一次存檔用最後一毫秒
        self.state_file.write_text(json.dumps({**last, "updatedAt": "9999-12-31T23:59:59.998Z"}), encoding="utf-8")
        self.assertEqual(self.request("GET", "/api/state").status, 200)
        self.assertEqual(self.put().json()["updatedAt"], "9999-12-31T23:59:59.999Z")
        self.assertEqual(self.put().status, 200)
        self.assertNotIn("連線出錯", self.log.getvalue())

    def test_put_rejected_403(self):
        port = self.port
        cases = {
            "no Host": dict(host=None),
            "evil Host": dict(host="evil.example:{}".format(port)),
            "rebinding Host": dict(host="attacker.example"),
            "wrong port": dict(host="localhost:{}".format(port + 1)),
            "no port": dict(host="localhost"),
            "LAN address": dict(host="192.168.1.5:{}".format(port)),
            "no Origin": dict(headers=self.put_headers(Origin=None)),
            "Origin null": dict(headers=self.put_headers(Origin="null")),
            "evil Origin": dict(headers=self.put_headers(Origin="http://evil.example")),
            "https Origin": dict(headers=self.put_headers(Origin="https://localhost:{}".format(port))),
            "Origin wrong port": dict(headers=self.put_headers(Origin="http://localhost:{}".format(port + 1))),
            "Origin with path": dict(headers=self.put_headers(Origin=self.origin() + "/x")),
            "no X-Zhuyin-Drop": dict(headers=self.put_headers(**{"X-Zhuyin-Drop": None})),
            "X-Zhuyin-Drop 0": dict(headers=self.put_headers(**{"X-Zhuyin-Drop": "0"})),
            "X-Zhuyin-Drop true": dict(headers=self.put_headers(**{"X-Zhuyin-Drop": "true"})),
        }
        dup_host = list(self.put_headers().items()) + [("Host", "evil.example")]
        dup_origin = list(self.put_headers().items()) + [("Origin", "http://evil.example")]
        dup_flag = list(self.put_headers().items()) + [("X-Zhuyin-Drop", "1")]
        for name, kwargs in cases.items():
            with self.subTest(name):
                res = self.put(**kwargs)
                self.assertEqual(res.status, 403, res.body)
                self.assert_security_headers(res)
        for name, headers in (("two Hosts", dup_host), ("two Origins", dup_origin), ("two flags", dup_flag)):
            with self.subTest(name):
                self.assertEqual(self.put(headers=headers).status, 403)
        self.assertFalse(self.state_file.exists())

    def test_get_with_foreign_host_is_403(self):
        self.assertEqual(self.put().status, 200)
        for host in ("evil.example:{}".format(self.port), "evil.example", None):
            with self.subTest(host=host):
                res = self.request("GET", "/api/state", host=host)
                self.assertEqual(res.status, 403)
                self.assertNotIn("ㄇㄠ".encode(), res.body)

    def test_put_rejected_415(self):
        for ctype in (None, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x",
                      "application/json; charset=latin-1", "application/jsonx", "application/json, text/plain", "text/json"):
            with self.subTest(ctype=ctype):
                res = self.put(headers=self.put_headers(**{"Content-Type": ctype}))
                self.assertEqual(res.status, 415)
                self.assert_security_headers(res)
        self.assertFalse(self.state_file.exists())

    def test_put_rejected_413(self):
        base = len(json.dumps(put_body({**STATE, "zhuyin": "", "options": ""}), ensure_ascii=False).encode("utf-8"))
        # 剛好 64 KiB 可以；多一個位元組就不行
        fill = server.MAX_BODY - base
        exact = put_body({**STATE, "zhuyin": "a" * (fill - 3 * 19000), "options": "ㄇ" * 19000})
        body = json.dumps(exact, ensure_ascii=False).encode("utf-8")
        self.assertEqual(len(body), server.MAX_BODY)
        self.assertEqual(self.put(body=body).status, 200)
        before = self.state_file.read_bytes()
        res = self.put(body=body + b" ")
        self.assertEqual(res.status, 413)
        self.assert_security_headers(res)
        # 說內容很大但只送一點點：馬上回 413，不會一直等
        started = time.monotonic()
        res = self.put(headers={**self.put_headers(), "Content-Length": str(10 * 1024 * 1024)}, body=b"{}")
        self.assertEqual(res.status, 413)
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(self.state_file.read_bytes(), before)

    def test_put_rejected_400(self):
        too_long = "ㄇ" * (server.MAX_TEXT + 1)
        astral = "\U0002A6A5" * (server.MAX_TEXT // 2 + 1)  # 10001 個字，UTF-16 是 20002
        good = put_body()
        bodies = {
            "empty": b"",
            "not JSON": b"{oops",
            "not UTF-8": json.dumps(put_body({**STATE, "zhuyin": "MARK"})).encode().replace(b"MARK", b"\xff"),
            "array": b"[]",
            "string": b'"x"',
            "null": b"null",
            "NaN": json.dumps(put_body({**STATE, "settings": {**SETTINGS, "fallSeconds": "NaN"}})).replace('"NaN"', "NaN").encode(),
            "Infinity": json.dumps(put_body({**STATE, "settings": {**SETTINGS, "fallSeconds": "X"}})).replace('"X"', "Infinity").encode(),
            "duplicate key": ('{"version": 2, ' + json.dumps(good)[1:]).encode(),
            "deep nesting": b"[" * 30000 + b"]" * 30000,
            "lone surrogate": json.dumps(put_body({**STATE, "zhuyin": "\ud800"})).encode(),
        }
        fullwidth = "２０２６-12-12T01:00:00.000Z"
        states = {
            "missing zhuyin": {k: v for k, v in good.items() if k != "zhuyin"},
            "missing settings": {k: v for k, v in good.items() if k != "settings"},
            "missing version": {k: v for k, v in good.items() if k != "version"},
            "missing changedAt": {k: v for k, v in good.items() if k != "changedAt"},
            "missing edited": {k: v for k, v in good.items() if k != "edited"},
            "extra key": {**good, "extra": 1},
            "client updatedAt": {**good, "updatedAt": "2030-01-01T00:00:00.000Z"},
            "version 1 (the whole state, last version's format)": {"version": 1, **STATE},
            "version 3": {**good, "version": 3},
            "version string": {**good, "version": "2"},
            "version true": {**good, "version": True},
            "zhuyin number": {**good, "zhuyin": 5},
            "options null": {**good, "options": None},
            "options list": {**good, "options": ["貓"]},
            "zhuyin too long": {**good, "zhuyin": too_long},
            "options too long (UTF-16)": {**good, "options": astral},
            "settings list": {**good, "settings": []},
            "settings missing key": {**good, "settings": {k: v for k, v in SETTINGS.items() if k != "sound"}},
            "settings extra key": {**good, "settings": {**SETTINGS, "speed": "fast"}},
            "changedAt list": {**good, "changedAt": []},
            "changedAt missing a field": {**good, "changedAt": {k: v for k, v in good["changedAt"].items() if k != "sound"}},
            "changedAt extra field": {**good, "changedAt": {**good["changedAt"], "speed": good["changedAt"]["sound"]}},
            "changedAt number": {**good, "changedAt": {**good["changedAt"], "zhuyin": 5}},
            "changedAt not a time": {**good, "changedAt": {**good["changedAt"], "zhuyin": "yesterday"}},
            "changedAt fullwidth digits": {**good, "changedAt": {**good["changedAt"], "zhuyin": fullwidth}},
            "changedAt end of time": {**good, "changedAt": {**good["changedAt"], "zhuyin": "9999-12-31T23:59:59.999Z"}},
            "edited not a list": {**good, "edited": "zhuyin"},
            "edited unknown field": {**good, "edited": ["zhuyin", "speed"]},
            "edited twice": {**good, "edited": ["zhuyin", "zhuyin"]},
            "edited number": {**good, "edited": [1]},
        }
        bad_settings = {
            "fallSeconds": [2.5, 30.5, 8.2, "8", True, None, 0, -3, 1e400],
            "totalBlocks": [0, 100, 7.5, "7", True, False, "auto", -1],
            "sound": ["yes", 1, 0, None],
            "optionOrder": ["random", None, "", "FIXED", 1],
        }
        for key, values in bad_settings.items():
            for value in values:
                states["{} = {!r}".format(key, value)] = {**good, "settings": {**SETTINGS, key: value}}
        for name, state in states.items():
            bodies[name] = json.dumps(state, ensure_ascii=False).encode("utf-8")
        self.assertEqual(self.put().status, 200)
        before = self.state_file.read_bytes()
        for name, body in bodies.items():
            with self.subTest(name):
                self.assertLessEqual(len(body), server.MAX_BODY)
                res = self.put(body=body)
                self.assertEqual(res.status, 400, res.body)
                self.assert_security_headers(res)
        self.assertEqual(self.state_file.read_bytes(), before)

    def test_huge_integers_are_bad_state_not_a_dropped_connection(self):
        # 300 多位數的整數超過 float 的範圍（math.isfinite() 會丟 OverflowError），但還在 int() 的 4300 位數以內
        huge = 10 ** 400
        self.assertEqual(self.put().status, 200)
        before = self.state_file.read_bytes()
        for key, value in (("fallSeconds", huge), ("fallSeconds", -huge), ("totalBlocks", huge), ("totalBlocks", -huge)):
            with self.subTest(key=key, sign=value > 0):
                res = self.put({**STATE, "settings": {**SETTINGS, key: value}})
                self.assertEqual(res.status, 400, res.body)
                self.assert_security_headers(res)
        self.assertEqual(self.state_file.read_bytes(), before)
        # 手動改過、或別的程式寫的存檔：當成還沒有存檔（204），下一次 PUT 換掉它
        stored = {"version": 1, **STATE, "updatedAt": "2026-12-12T01:00:00.000Z", "settings": {**SETTINGS, "fallSeconds": huge}}
        self.state_file.write_text(json.dumps(stored), encoding="utf-8")
        self.httpd.store._last = None
        res = self.request("GET", "/api/state")
        self.assertEqual(res.status, 204)
        self.assert_security_headers(res)
        res = self.put({**STATE, "zhuyin": "ㄍㄡˇ"})
        self.assertEqual(res.status, 200, res.body)
        self.assertEqual(self.stored()["zhuyin"], "ㄍㄡˇ")
        self.assertEqual(self.request("GET", "/api/state").status, 200)
        self.assertNotIn("連線出錯", self.log.getvalue())
        self.assertNotIn("存檔失敗", self.log.getvalue())

    def test_times_with_non_ascii_digits_are_a_broken_file(self):
        # \d 和 strptime 也收全形（中文輸入法的全形模式）、阿拉伯數字之類的字，瀏覽器的 Date.parse 卻不收
        good = {"version": 2, "updatedAt": "2026-12-12T01:00:00.000Z", **STATE}
        for name, data in (
            ("fullwidth updatedAt (last version's file)", {**good, "version": 1, "updatedAt": "２０２６-12-12T01:00:00.000Z"}),
            ("fullwidth updatedAt", {**good, "updatedAt": "２０２６-12-12T01:00:00.000Z"}),
            ("Arabic-Indic updatedAt", {**good, "updatedAt": "٢٠٢٦-12-12T01:00:00.000Z"}),
            ("fullwidth changedAt", {**good, "changedAt": {"zhuyin": "2026-12-12T０1:00:00.000Z"}}),
        ):
            with self.subTest(name):
                self.log.truncate(0)
                self.log.seek(0)
                self.httpd.store._warned = None
                self.state_file.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
                self.assertEqual(self.request("GET", "/api/state").status, 204)
                self.assertIn("格式不對", self.log.getvalue())
                with self.assertRaises(server.BadState):
                    server.parse_time(data["updatedAt"] if "changedAt" not in data else data["changedAt"]["zhuyin"])
        res = self.put({**STATE, "zhuyin": "ㄍㄡˇ"})
        self.assertEqual(res.status, 200)
        self.assertEqual(self.stored()["zhuyin"], "ㄍㄡˇ")

    def test_content_length_must_be_ascii_digits(self):
        body = json.dumps(put_body(), ensure_ascii=False).encode("utf-8")
        head = "PUT /api/state HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n".format(self.port)
        head += "".join("{}: {}\r\n".format(k, v) for k, v in self.put_headers().items())
        # 標頭用 Latin-1 解碼：0xB2 是「²」，str.isdigit() 說它是數字，int() 卻不收
        for value, status in ((b"\xb2", 400), (b"\xb9\xb2", 400), (b"+12", 400), (b"1_0", 400), (b"0x10", 400),
                              (b"12 34", 400), (b"-1", 400), (b"9" * 5000, 413), (b"0" * 30 + b"99999999999", 413)):
            with self.subTest(value=value[:20]):
                res = raw_request(self.port, head.encode("ascii") + b"Content-Length: " + value + b"\r\n\r\n" + body)
                self.assertEqual(res.status, status, res.body)
                self.assert_security_headers(res)
        self.assertFalse(self.state_file.exists())
        res = raw_request(self.port, head.encode("ascii") + b"Content-Length: 000" + str(len(body)).encode() + b"\r\n\r\n" + body)
        self.assertEqual(res.status, 200, res.body)
        self.assertNotIn("連線出錯", self.log.getvalue())

    def test_put_without_content_length_is_400(self):
        headers = list(self.put_headers().items())
        data = "PUT /api/state HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n".format(self.port)
        data += "".join("{}: {}\r\n".format(k, v) for k, v in headers) + "\r\n"
        res = raw_request(self.port, data.encode() + json.dumps(put_body()).encode())
        self.assertEqual(res.status, 400)
        chunked = list(headers) + [("Transfer-Encoding", "chunked")]
        body = json.dumps(put_body()).encode()
        res = self.put(headers=chunked, body=b"%x\r\n%s\r\n0\r\n\r\n" % (len(body), body))
        self.assertEqual(res.status, 400)
        self.assertFalse(self.state_file.exists())

    def test_valid_settings_edges(self):
        for settings in (
            {**SETTINGS, "fallSeconds": 3, "totalBlocks": 1, "optionOrder": "shuffle", "sound": True},
            {**SETTINGS, "fallSeconds": 30, "totalBlocks": 99},
            {**SETTINGS, "fallSeconds": 12.0, "totalBlocks": None},
        ):
            with self.subTest(settings=settings):
                self.assertEqual(self.put({**STATE, "settings": settings}).status, 200)
        long_ok = {**STATE, "zhuyin": "a" * server.MAX_TEXT, "options": "\U0002A6A5" * (server.MAX_TEXT // 2)}
        self.assertEqual(self.put(long_ok).status, 200)

    def test_state_methods(self):
        for method in ("POST", "DELETE", "PATCH", "OPTIONS", "TRACE", "BREW"):
            with self.subTest(method=method):
                res = self.request(method, "/api/state", self.put_headers(), json.dumps(put_body()))
                self.assertEqual(res.status, 405)
                self.assertEqual(res.header("allow"), "GET, HEAD, PUT")
                self.assert_security_headers(res)
        self.assertFalse(self.state_file.exists())
        for method in ("GET", "PUT", "POST"):
            with self.subTest(path="/api/other", method=method):
                self.assertEqual(self.request(method, "/api/other", self.put_headers(), json.dumps(put_body())).status, 404)

    def test_broken_state_file(self):
        legacy = {"version": 1, **STATE}
        for text in ("{oops", "[]", json.dumps({**legacy, "updatedAt": "yesterday"}), json.dumps(legacy),
                     json.dumps({**legacy, "updatedAt": "2026-01-01T00:00:00.000Z", "settings": {**SETTINGS, "fallSeconds": 99}}),
                     json.dumps({**legacy, "updatedAt": "2026-01-01T00:00:00.000Z", "changedAt": {}}),
                     json.dumps({**legacy, "version": 2, "updatedAt": "2026-01-01T00:00:00.000Z", "changedAt": {"speed": "2026-01-01T00:00:00.000Z"}}),
                     json.dumps({**legacy, "version": 3, "updatedAt": "2026-01-01T00:00:00.000Z"})):
            with self.subTest(text=text[:40]):
                self.state_file.write_text(text, encoding="utf-8")
                res = self.request("GET", "/api/state")
                self.assertEqual(res.status, 204)
        self.assertIn("格式不對", self.log.getvalue())
        self.assertEqual(self.put().status, 200)
        self.assertEqual(self.request("GET", "/api/state").status, 200)
        # Windows 記事本存的 UTF-8 BOM 也讀得到
        self.state_file.write_bytes(b"\xef\xbb\xbf" + self.state_file.read_bytes())
        self.assertEqual(self.request("GET", "/api/state").status, 200)

    def test_log_has_only_method_path_status(self):
        marker = "BODY-MARKER-1234"
        self.put({**STATE, "zhuyin": marker}, headers={**self.put_headers(), "Cookie": "session=COOKIE-MARKER", "Authorization": "Bearer AUTH-MARKER"})
        self.put(headers=self.put_headers(Origin="http://origin-marker.example"))
        self.request("GET", "/?token=QUERY-MARKER")
        self.request("GET", "/src/%e4%b8%ad.js\x7f")
        self.request("GET", "/api/state", host="host-marker.example")
        self.put(body=json.dumps({**put_body({**STATE, "options": marker}), "extra": 1}))
        raw_request(self.port, b"GET / x HTTP/1.1\r\n\r\n")
        lines = self.log.getvalue().splitlines()
        self.assertEqual(lines[:6], [
            "PUT /api/state 200",
            "PUT /api/state 403",
            "GET / 200",
            "GET /src/%e4%b8%ad.js\\x7f 404",
            "GET /api/state 403",
            "PUT /api/state 400",
        ])
        self.assertEqual(len(lines), 7)
        self.assertRegex(lines[6], r"^\S+ \S+ 400$")
        text = self.log.getvalue()
        for secret in (marker, "COOKIE-MARKER", "AUTH-MARKER", "origin-marker", "QUERY-MARKER", "host-marker", "ㄇㄠ"):
            self.assertNotIn(secret, text)


_WORDS = ["ㄇㄠ", "ㄍㄡˇ", "ㄩˊ", "ㄋㄧㄠˇ", "ㄋㄧㄡˊ", "ㄧㄤˊ"]
#: 掉方塊區一組一組加（每加一組點別的地方，存一次）的每一步。
BUILT = ["，".join(_WORDS[: i + 1]) for i in range(len(_WORDS))]
#: 用畫面鍵盤一個鍵一個鍵按。
KEYS = ["ㄏ", "ㄨ", "ㄛ", "ˇ", " ", "ㄔ", "ㄜ", "，", "ㄆ", "ㄧ", "ㄥ", "ˊ", " ", "ㄍ", "ㄨ", "ㄛ", "ˇ"]


class BackupTest(ServerTestCase):
    def setUp(self):
        super().setUp()
        # 內容放了多久用假的時鐘量（秒，用 0.25 的倍數才算得準）：沒有 later() 的存檔都在同一個時間，內容都放了 0 秒
        self.clock = [1000.0]
        patcher = mock.patch.object(server, "_monotonic", lambda: self.clock[0])
        patcher.start()
        self.addCleanup(patcher.stop)

    def later(self, seconds):
        self.clock[0] += seconds

    def backup_names(self, folder=None):
        folder = folder or self.state_dir / server.BACKUP_DIR_NAME
        return sorted(p.name for p in folder.iterdir() if server.BACKUP_RE.match(p.name))

    def backup_zhuyin(self):
        folder = self.state_dir / server.BACKUP_DIR_NAME
        return [json.loads((folder / name).read_text(encoding="utf-8"))["zhuyin"] for name in self.backup_names()]

    def backup_lived(self):
        """每一份備份（舊的在前）檔名上記的內容放了幾秒；沒有記的（放了很久、被換掉一大半、不知道）是 None。"""
        return [lived for _ms, lived, _path in server.list_backups(self.state_dir / server.BACKUP_DIR_NAME)]

    def save_zhuyin(self, texts, pause):
        """掉方塊區一次一次存成 texts（打字時停 0.5 秒就存一次）：每一次比上一次晚 pause 秒。"""
        for text in texts:
            self.later(pause)
            res = self.put({**STATE, "zhuyin": text})
            self.assertEqual(res.status, 200, res.body)

    def fresh_folder(self):
        """沒有存檔、沒有備份，server 重新啟動過。"""
        if self.state_file.exists():
            self.state_file.unlink()
        folder = self.state_dir / server.BACKUP_DIR_NAME
        for path in folder.iterdir() if folder.exists() else ():
            path.unlink()
        self.httpd.store = server.StateStore(self.state_file, self.httpd.log_line)

    def test_typing_over_a_list_keeps_the_list_from_before(self):
        # 全選掉方塊區、打新的清單：打字時停 0.5 秒就存一次，每一次都做一份備份。打到一半的內容（只改了一點、一下子就又改了）
        # 先刪；換掉以前的清單（被換掉一大半）留著，剛做好就換掉的也一樣。最新的一份還是最後一次存檔以前的內容
        built = BUILT
        by_key = ["".join(KEYS[: i + 1]) for i in range(len(KEYS))]
        new_words = ["ㄏㄨㄛˇ ㄔㄜ", "ㄆㄧㄥˊ ㄍㄨㄛˇ", "ㄒㄧㄠˇ ㄇㄠ", "ㄉㄚˋ ㄒㄧㄤˋ", "ㄑㄧˋ ㄔㄜ", "ㄋㄧˇ ㄏㄠˇ"]
        by_word = ["，".join(new_words[: i + 1]) for i in range(len(new_words))]
        cases = {
            # 清單用了 10 分鐘；畫面鍵盤一個鍵一個鍵按（每個鍵 0.75 秒）、用輸入法一組一組打（每組 1.25 秒）
            "畫面鍵盤": (600, 0.75, by_key),
            "一組一組打": (600, 1.25, by_word),
            # 清單做好馬上就換掉了：放的時間和打到一半的內容一樣短
            "做好馬上換掉": (0.75, 0.75, by_key),
        }
        for case, (sat, pause, typed) in cases.items():
            with self.subTest(case=case):
                self.fresh_folder()
                self.save_zhuyin(["ㄅ"], 0)
                self.later(600)  # 以前的清單 ㄅ 用了很久
                self.save_zhuyin(built, 2)  # 一組一組加，每 2 秒存一次
                self.later(sat - pause)
                self.save_zhuyin(typed, pause)
                self.assertEqual(self.stored()["zhuyin"], typed[-1])
                self.assertEqual(self.backup_zhuyin(), ["ㄅ", built[3], built[4], built[-1], typed[-2]])
                self.assertEqual(self.backup_lived(), [None, 2, 2, None, int(pause)])
                self.assertNotIn("備份失敗", self.log.getvalue())

    def test_a_list_used_for_a_while_stays_while_adding_to_it(self):
        # 用了 10 分鐘的清單，之後用畫面鍵盤在後面加了很多組（只改了一點）：放了 1 分鐘以上的內容留著，打到一半的先刪
        built = BUILT
        self.save_zhuyin(built, 2)
        self.later(600)
        added = [built[-1] + "，" + "".join(KEYS[: i + 1]) for i in range(len(KEYS))]
        self.save_zhuyin(added, 0.75)
        self.assertEqual(self.backup_zhuyin(), [built[2], built[3], built[4], built[-1], added[-2]])
        self.assertEqual(self.backup_lived(), [2, 2, 2, None, 0])

    def test_mostly_replaced(self):
        # 一個區的文字被換掉（刪掉）一大半：前後都沒變的那一段以外的字至少 3 個，而且超過原本的一半
        a = "ㄇㄠ，ㄍㄡˇ，ㄩˊ"
        table = [
            (a, "ㄏ", True),  # 全選以後打字
            (a, "ㄏㄨㄛˇ ㄔㄜ，ㄆㄧㄥˊ", True),  # 全選以後貼上
            (a, "", True),  # 全部刪掉
            (a, "ㄇㄠ，ㄋ", True),  # 刪掉後面一大半
            (a, a + "，ㄋ", False),  # 在後面加
            (a, "ㄋ，" + a, False),  # 在前面加
            (a, "ㄇㄠ，ㄍㄡˇ，ㄩ", False),  # 刪掉一個字
            (a, "ㄇㄠ，ㄩˊ", False),  # 刪掉中間一組：不到一半
            ("ㄇㄠ", "", False),  # 只有 2 個字
            ("ㄏㄨㄛˇ", "ㄏㄨㄛˋ", False),  # 改錯字
        ]
        for old, new, want in table:
            for key in ("zhuyin", "options"):
                with self.subTest(key=key, old=old, new=new):
                    values = {"zhuyin": "ㄅ", "options": "八", **SETTINGS}
                    self.assertEqual(server.mostly_replaced({**values, key: old}, {**values, key: new}), want)
        # 只改了設定：不算
        values = {"zhuyin": a, "options": "八", **SETTINGS}
        self.assertFalse(server.mostly_replaced(values, {**values, "fallSeconds": 12, "sound": True}))

    def test_files_from_elsewhere_count_as_kept_long(self):
        # 不是這個 server 寫的內容不知道放了多久，當成放了很久：從別台電腦複製過來的檔案（1 秒後就打了新的字）、
        # server 重新啟動以前就在的檔案，之後一下子存了很多次也留著
        copied = server.make_record({"zhuyin": "ㄅㄚ", "options": "八", **SETTINGS}, {f: 1000 for f in server.FIELDS}, 2000)
        self.save_zhuyin(["ㄇㄠ"], 0)
        self.later(1)
        self.state_file.write_text(json.dumps(copied, ensure_ascii=False), encoding="utf-8")
        self.save_zhuyin(["ㄆ{}".format(i) for i in range(8)], 0.75)
        self.assertEqual(self.backup_zhuyin(), ["ㄅㄚ", "ㄆ3", "ㄆ4", "ㄆ5", "ㄆ6"])
        self.assertEqual(self.backup_lived(), [None, 0, 0, 0, 0])
        # 重新啟動：檔名上記著放了幾秒，打到一半的還是先刪；啟動以前就在的 ㄆ7 不知道放了多久，留著
        self.httpd.store = server.StateStore(self.state_file, self.httpd.log_line)
        self.save_zhuyin(["ㄈ{}".format(i) for i in range(8)], 0.75)
        self.assertEqual(self.backup_zhuyin(), ["ㄅㄚ", "ㄆ7", "ㄈ4", "ㄈ5", "ㄈ6"])
        self.assertEqual(self.backup_lived(), [None, None, 0, 0, 0])

    def test_which_backup_goes_first(self):
        # 每一份（舊的在前）的內容放了幾秒，None 是不知道；回傳要刪的那一份。最新的一份（最後一個）不刪
        settled = server.BACKUP_SETTLED_SECONDS
        table = [
            ([None, None, None, None, None, None], 0),  # 都不知道：最舊的
            ([0.75, 300, 0.5, None, 2, 0.25], 2),  # 放得最短的；最新的一份更短也不刪
            ([settled + 10, settled, None, settled * 100, 90, 0], 0),  # 放了 BACKUP_SETTLED_SECONDS 以上的都一樣：最舊的
            ([5, 5, 1, 1, 30, 0], 2),  # 一樣短：舊的先刪
            ([None, 59, None, None, None, 0], 1),
        ]
        for lived, want in table:
            with self.subTest(lived=lived):
                self.assertEqual(server.backup_to_drop(lived), want)

    def test_each_save_keeps_the_previous_file_and_only_five(self):
        # 假的時鐘沒有往前走：每一份的內容都放了 0 秒，先刪最舊的
        # 第一次存檔：沒有要換掉的檔案，也不做備份資料夾
        self.assertEqual(self.put({**STATE, "zhuyin": "ㄅ"}).status, 200)
        self.assertEqual([p.name for p in self.state_dir.iterdir()], ["saved-state.json"])
        folder = self.state_dir / server.BACKUP_DIR_NAME
        previous = []
        # 時鐘一直往回調（也比同一毫秒存兩次更糟）：備份的檔名還是一個比一個新，最新的不會先被刪
        clock = iter(range(10 ** 12, 0, -1000))
        with mock.patch.object(server, "_now_ms", side_effect=lambda: next(clock)):
            for i in range(7):
                if i == 4:
                    self.state_file.write_bytes(b'{"broken')  # 手動改壞的檔案也原樣備份
                previous.append(self.state_file.read_bytes())
                self.assertEqual(self.put({**STATE, "zhuyin": "ㄆ{}".format(i)}).status, 200)
                if i == 0:
                    (folder / "my-copy.json").write_text("{}", encoding="utf-8")  # 別的檔案不算備份，也不會被刪
        last = self.put(put_body({**STATE, "zhuyin": "ㄆ6"}, edited=[]))  # 沒有改變就不寫，也不備份
        self.assertEqual(last.status, 200)
        names = self.backup_names()
        self.assertEqual(len(names), server.BACKUP_KEEP)
        self.assertEqual([(folder / name).read_bytes() for name in names], previous[-server.BACKUP_KEEP:])
        self.assertEqual(sorted(p.name for p in folder.iterdir()), sorted(names + ["my-copy.json"]))
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(folder.stat().st_mode), 0o700)
            for name in names:
                self.assertEqual(stat.S_IMODE((folder / name).stat().st_mode), 0o600, name)
        self.assertNotIn("備份失敗", self.log.getvalue())

    def test_saves_that_only_change_edit_times_make_no_backup(self):
        # 打了字又刪掉、音效按兩下、滑桿移過去又移回來：內容一樣，只有修改的時間比較新。修改的時間照樣存進去，
        # 但不做備份：內容不一樣的舊備份不會被和現在一樣的內容擠掉
        for i in range(server.BACKUP_KEEP + 1):
            self.assertEqual(self.put({**STATE, "zhuyin": "ㄆ{}".format(i)}).status, 200)
        older = ["ㄆ{}".format(i) for i in range(server.BACKUP_KEEP)]
        self.assertEqual(self.backup_zhuyin(), older)
        names = self.backup_names()
        current = {**STATE, "zhuyin": "ㄆ{}".format(server.BACKUP_KEEP)}
        for field in ("zhuyin", "sound", "fallSeconds", "zhuyin", "options", "optionOrder"):
            before = self.stored()
            res = self.put(put_body(current, edited=[field]))
            self.assertEqual(res.status, 200, res.body)
            after = self.stored()
            self.assertGreater(server.parse_time(after["changedAt"][field]), server.parse_time(before["changedAt"][field]), field)
            self.assertEqual(server.record_values(after), server.record_values(before))
        self.assertEqual(self.backup_names(), names)
        # 下一次真的改了內容：備份的是改之前的內容，一份
        self.assertEqual(self.put({**current, "options": "貓，狗，魚"}).status, 200)
        self.assertEqual(self.backup_zhuyin(), older[1:] + [current["zhuyin"]])

    def test_restoring_the_newest_backup_does_not_push_out_an_older_one(self):
        # 不小心換掉了清單 → 照 README 還原最新的備份 → 音效按兩下（內容沒變）→ 再改：
        # 還原的內容已經是最新的備份（檔案的位元組不一樣了，內容一樣），不再做一份
        for i in range(server.BACKUP_KEEP + 1):
            self.assertEqual(self.put({**STATE, "zhuyin": "ㄆ{}".format(i)}).status, 200)
        older = self.backup_zhuyin()
        folder = self.state_dir / server.BACKUP_DIR_NAME
        self.state_file.write_bytes((folder / self.backup_names()[-1]).read_bytes())
        restored = {**STATE, "zhuyin": older[-1]}
        self.assertEqual(self.put(put_body(restored, edited=["sound"])).status, 200)
        self.assertEqual(self.backup_zhuyin(), older)
        self.assertEqual(self.put({**restored, "options": "貓，狗，魚"}).status, 200)
        self.assertEqual(self.backup_zhuyin(), older)
        self.assertEqual((self.stored()["zhuyin"], self.stored()["options"]), (older[-1], "貓，狗，魚"))

    def test_backup_content_ignores_edit_times(self):
        values = {"zhuyin": "ㄇㄠ", "options": "貓", **SETTINGS}

        def file_bytes(record, **dump):
            return json.dumps(record, ensure_ascii=False, **dump).encode("utf-8")

        a = file_bytes(server.make_record(values, {f: 1000 for f in server.FIELDS}, 2000), indent=2)
        b = b"\xef\xbb\xbf" + file_bytes(server.make_record(values, {f: 5000 for f in server.FIELDS}, 9000))
        legacy = file_bytes({"version": 1, "updatedAt": "2026-12-12T01:00:00.000Z", "zhuyin": "ㄇㄠ", "options": "貓", "settings": SETTINGS})
        other = file_bytes(server.make_record({**values, "sound": True}, {f: 1000 for f in server.FIELDS}, 2000), indent=2)
        self.assertEqual(server.backup_content(a), values)
        self.assertEqual(server.backup_content(a), server.backup_content(b))
        self.assertEqual(server.backup_content(a), server.backup_content(legacy))
        self.assertNotEqual(server.backup_content(a), server.backup_content(other))
        # 格式不對的檔案比位元組
        for broken in (b'{"broken', b"\xff\xfe", a.replace(b'"version": 2', b'"version": 3')):
            self.assertEqual(server.backup_content(broken), broken)
            self.assertNotEqual(server.backup_content(broken), server.backup_content(a))

    def test_a_failed_backup_never_blocks_the_save(self):
        self.assertEqual(self.put({**STATE, "zhuyin": "ㄅ"}).status, 200)
        # 備份資料夾的位置是一個檔案：備份失敗，寫進紀錄，照樣存檔
        blocker = self.state_dir / server.BACKUP_DIR_NAME
        blocker.write_text("not a folder", encoding="utf-8")
        res = self.put({**STATE, "zhuyin": "ㄆ"})
        self.assertEqual(res.status, 200, res.body)
        self.assertEqual(self.stored()["zhuyin"], "ㄆ")
        self.assertIn("備份失敗：FileExistsError", self.log.getvalue())
        self.assertNotIn("Traceback", self.log.getvalue())
        blocker.unlink()
        self.assertEqual(self.put({**STATE, "zhuyin": "ㄇ"}).status, 200)
        self.assertEqual(self.backup_zhuyin(), ["ㄆ"])
        # 存檔一直失敗、瀏覽器一直重送：要換掉的檔案只備份一次，比較舊的備份不會被擠掉
        real_write = server.atomic_write

        def failing(path, data):
            if Path(path) == self.state_file:
                raise OSError("disk full")
            return real_write(path, data)

        with mock.patch.object(server, "atomic_write", failing):
            for _ in range(server.BACKUP_KEEP + 1):
                self.assertEqual(self.put({**STATE, "zhuyin": "ㄈ"}).status, 500)
        self.assertEqual(self.backup_zhuyin(), ["ㄆ", "ㄇ"])
        self.assertEqual(self.put({**STATE, "zhuyin": "ㄈ"}).status, 200)
        self.assertEqual(self.backup_zhuyin(), ["ㄆ", "ㄇ"])
        self.assertEqual(self.stored()["zhuyin"], "ㄈ")

    def test_backups_are_never_served(self):
        # 預設的存檔在遊戲資料夾裡；--state-file 放在 src/ 底下時，存檔和備份也不送出
        for prefix in ("/", "/src/"):
            with self.subTest(prefix=prefix):
                state = self.app / prefix.strip("/") / "saved-state.json"
                self.httpd.store = server.StateStore(state, self.httpd.log_line)
                for i in range(3):
                    self.assertEqual(self.put({**STATE, "zhuyin": SECRET + str(i)}).status, 200)
                folder = state.parent / server.BACKUP_DIR_NAME
                names = self.backup_names(folder)
                self.assertTrue(names)
                paths = [prefix + "saved-state.json", prefix + server.BACKUP_DIR_NAME, prefix + server.BACKUP_DIR_NAME + "/"]
                for path in paths + [prefix + server.BACKUP_DIR_NAME + "/" + name for name in names]:
                    res = self.request("GET", path)
                    self.assertEqual(res.status, 404, path)
                    self.assertNotIn(SECRET.encode(), res.body)
                self.assertEqual(self.request("GET", "/src/main.js").status, 200)


class PeerAddressTest(ServerTestCase):
    """標頭（Host、Origin、X-Zhuyin-Drop）誰都能偽造：/api/state 還要連線是從這台電腦來的。"""

    def test_is_loopback(self):
        for host in ("127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1", "localhost", "LOCALHOST"):
            with self.subTest(host=host):
                self.assertTrue(server.is_loopback(host))
        for host in ("240.11.26.4", "192.168.1.5", "10.0.0.1", "0.0.0.0", "::", "", "::ffff:192.168.1.5",
                     "fe80::1", "fe80::1%eth0", "2001:db8::1", "example.test", "localhost.example.test", "127.0.0.1.example"):
            with self.subTest(host=host):
                self.assertFalse(server.is_loopback(host))

    def test_state_needs_a_loopback_peer(self):
        self.assertEqual(self.put().status, 200)
        before = self.state_file.read_bytes()
        with mock.patch.object(server, "is_loopback", return_value=False):
            res = self.request("GET", "/api/state", host="localhost:{}".format(self.port))
            self.assertEqual(res.status, 403)
            self.assertNotIn("ㄇㄠ".encode(), res.body)
            self.assert_security_headers(res)
            self.assertEqual(self.put({**STATE, "zhuyin": "LAN"}, host="localhost:{}".format(self.port)).status, 403)
            # 遊戲本身照樣打得開
            self.assertEqual(self.request("GET", "/").status, 200)
            self.assertEqual(self.request("GET", "/src/main.js").status, 200)
        self.assertEqual(self.state_file.read_bytes(), before)


class AllowListPeerTest(ServerTestCase):
    allowed_origins = ("https://game.example.test",)
    allowed_hosts = ("game.example.test",)

    def test_explicit_allow_list_accepts_other_peers(self):
        # tunnel／proxy 從別的位址連進來：設了 ALLOWED_ORIGINS／ALLOWED_HOSTS 就是同意這樣用
        with mock.patch.object(server, "is_loopback", return_value=False):
            res = self.put(host="game.example.test", headers=self.put_headers(Origin="https://game.example.test"))
            self.assertEqual(res.status, 200, res.body)
            self.assertEqual(self.request("GET", "/api/state", host="game.example.test").status, 200)
            self.assertEqual(self.request("GET", "/api/state", host="evil.example").status, 403)


@unittest.skipUnless(lan_address(), "這台電腦沒有 loopback 以外的位址")
class LanClientTest(ServerTestCase):
    """BIND=0.0.0.0：從這台電腦的區網位址連線（就像別台電腦），偽造 Host／Origin 也讀不到、改不了存檔。"""

    bind = "0.0.0.0"

    def test_lan_client_cannot_read_or_write_state(self):
        self.assertEqual(self.put().status, 200)
        before = self.state_file.read_bytes()
        ip = lan_address()
        lan = dict(host=ip, source=(ip, 0))
        host = "Host: localhost:{}\r\n".format(self.port)
        res = raw_request(self.port, ("GET /api/state HTTP/1.1\r\n" + host + "\r\n").encode(), **lan)
        self.assertEqual(res.status, 403)
        self.assertNotIn("ㄇㄠ".encode(), res.body)
        body = json.dumps(put_body({**STATE, "zhuyin": "LAN-PWN"})).encode()
        head = "PUT /api/state HTTP/1.1\r\n" + host + "".join("{}: {}\r\n".format(k, v) for k, v in self.put_headers(Origin="http://localhost:{}".format(self.port)).items())
        res = raw_request(self.port, head.encode() + "Content-Length: {}\r\n\r\n".format(len(body)).encode() + body, **lan)
        self.assertEqual(res.status, 403)
        self.assertEqual(self.state_file.read_bytes(), before)
        # 遊戲本身打得開
        res = raw_request(self.port, ("GET / HTTP/1.1\r\nHost: {}:{}\r\n\r\n".format(ip, self.port)).encode(), **lan)
        self.assertEqual(res.status, 200)
        # 這台電腦自己（127.0.0.1）照樣讀得到
        self.assertEqual(self.request("GET", "/api/state").status, 200)


class SlowClientTest(ServerTestCase):
    """一點一點慢慢送資料的連線：整個請求有一個期限（不是每次讀 socket 各自的 timeout），回應後的清理也一樣。"""

    def setUp(self):
        super().setUp()
        # Handler.timeout：舊版每次讀寫 socket 的 timeout（也縮短，這樣舊版也是「每次 1 秒」）
        for target, name, value in ((server, "REQUEST_SECONDS", 1), (server, "LINGER_SECONDS", 0.5), (server.Handler, "timeout", 1)):
            patcher = mock.patch.object(target, name, value, create=True)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.closed = []
        close_request = self.httpd.close_request

        def spy(request):
            self.closed.append(time.monotonic())
            close_request(request)

        self.httpd.close_request = spy

    def drip(self, head, seconds=4, every=0.2):
        """送 head，接著每 every 秒送一個位元組，直到 server 關掉連線。回傳 (花了幾秒；一直沒關是 None, 收到的內容)。"""
        received = b""
        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as sock:
            sock.sendall(head)
            started = time.monotonic()
            sock.settimeout(every)
            while time.monotonic() - started < seconds:
                try:
                    sock.sendall(b"a")
                    chunk = sock.recv(65536)
                except socket.timeout:
                    continue
                except OSError:  # RST
                    return time.monotonic() - started, received
                if not chunk:  # FIN
                    return time.monotonic() - started, received
                received += chunk
        return None, received

    def test_request_line_and_headers_have_one_deadline(self):
        elapsed, received = self.drip("GET / HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Pad: ".format(self.port).encode())
        self.assertIsNotNone(elapsed, "a client sending one byte at a time held the connection")
        self.assertLess(elapsed, 3)
        self.assertEqual(received, b"")
        # 每次都慢一點、但整個請求在期限內送完：照常回應
        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as sock:
            for part in ("GET /src/main.js HTTP/1.1\r\n", "Host: 127.0.0.1:{}\r\n".format(self.port), "\r\n"):
                sock.sendall(part.encode())
                time.sleep(0.2)
            self.assertTrue(sock.recv(65536).startswith(b"HTTP/1.0 200 "))

    def test_request_body_has_the_same_deadline(self):
        body = json.dumps(put_body()).encode("utf-8")
        head = "PUT /api/state HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n".format(self.port)
        head += "".join("{}: {}\r\n".format(k, v) for k, v in self.put_headers().items())
        head += "Content-Length: {}\r\n\r\n".format(len(body) + 200)
        elapsed, received = self.drip(head.encode("utf-8") + body)
        self.assertIsNotNone(elapsed, "a client sending the body one byte at a time held the connection")
        self.assertLess(elapsed, 3)
        self.assertEqual(received, b"")
        self.assertFalse(self.state_file.exists())

    def test_reading_after_the_response_has_one_deadline(self):
        # 被拒絕的 PUT（沒有 Origin → 403）：server 不讀內容就回應，之後讀掉對方還在送的內容，全部最多 LINGER_SECONDS 秒
        head = "PUT /api/state HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: 60000\r\n\r\n"
        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as sock:
            sock.sendall(head.format(self.port).encode())
            response = b""
            while b"\r\n\r\n" not in response:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                response += chunk
            answered = time.monotonic()
            self.assertTrue(response.startswith(b"HTTP/1.0 403 "), response[:40])
            while not self.closed and time.monotonic() - answered < 4:
                try:
                    sock.sendall(b"a")
                except OSError:
                    break
                time.sleep(0.2)
        self.assertTrue(self.closed, "the server kept reading a client that sends one byte at a time")
        self.assertLess(self.closed[0] - answered, 2)


class StrictJsonTest(unittest.TestCase):
    def test_parse_json_rejects_constants_and_duplicate_keys(self):
        for text in ("NaN", "[Infinity]", '{"a": -Infinity}', '{"a": 1, "a": 2}', '{"a": {"b": 1, "b": 1}}'):
            with self.subTest(text=text):
                with self.assertRaises(ValueError):
                    server.parse_json(text)
        self.assertEqual(server.parse_json('{"a": [1, 2.5, null, true]}'), {"a": [1, 2.5, None, True]})


class AllowListTest(ServerTestCase):
    allowed_origins = ("https://game.example.test/",)
    allowed_hosts = ("Game.Example.Test",)

    def test_extra_origins_and_hosts(self):
        res = self.put(host="game.example.test", headers=self.put_headers(Origin="https://game.example.test"))
        self.assertEqual(res.status, 200, res.body)
        self.assertEqual(self.request("GET", "/api/state", host="game.example.test").status, 200)
        self.assertEqual(self.put(host="other.example.test", headers=self.put_headers(Origin="https://game.example.test")).status, 403)
        self.assertEqual(self.put(headers=self.put_headers(Origin="https://other.example.test")).status, 403)


class RulesMatchClientTest(unittest.TestCase):
    """server.py 檢查設定的規則和瀏覽器（src/game.js、src/storage.js）一樣；CSP 和 index.html 的一樣。"""

    def test_settings_rules(self):
        game = (ROOT / "src" / "game.js").read_text(encoding="utf-8")
        storage = (ROOT / "src" / "storage.js").read_text(encoding="utf-8")
        fall = re.search(r"FALL_SECONDS = Object\.freeze\(\{ min: (\d+), max: (\d+), step: ([\d.]+)", game)
        self.assertEqual((int(fall.group(1)), int(fall.group(2)), float(fall.group(3))), (server.FALL_MIN, server.FALL_MAX, 0.5))
        self.assertEqual(int(re.search(r"MIN_TOTAL = (\d+)", game).group(1)), server.TOTAL_MIN)
        self.assertEqual(int(re.search(r"MAX_TOTAL = (\d+)", game).group(1)), server.TOTAL_MAX)
        self.assertEqual(int(re.search(r"const MAX_TEXT = (\d+)", storage).group(1)), server.MAX_TEXT)
        orders = re.search(r"OPTION_ORDERS = Object\.freeze\(\[([^\]]*)\]\)", storage).group(1)
        self.assertEqual(tuple(re.findall(r"'(\w+)'", orders)), server.OPTION_ORDERS)
        keys = re.search(r"DEFAULT_SETTINGS = Object\.freeze\(\{([^}]*)\}\)", storage).group(1)
        self.assertEqual(tuple(re.findall(r"^\s*(\w+):", keys, re.M)), server.SETTINGS_KEYS)

    def test_index_html_has_the_static_marker_once(self):
        # 純靜態主機原樣送出：頁面只用 localStorage；server.py 換掉這一行
        html = (ROOT / "index.html").read_bytes()
        self.assertEqual(html.count(server.STATIC_MARKER), 1)
        self.assertNotIn(server.SERVER_MARKER, html)
        main = (ROOT / "src" / "main.js").read_text(encoding="utf-8")
        self.assertIn("meta[name=\"zhuyin-drop-state\"]", main)
        self.assertIn("=== 'server'", main)
        # 快取裡是別的伺服器送的舊檔案：server.py 換掉這一行，src/boot.js 看到就全部重新讀
        self.assertEqual(html.count(server.CACHE_MARKER), 1)
        self.assertNotIn(server.STALE_CACHE_MARKER, html)
        boot = (ROOT / "src" / "boot.js").read_text(encoding="utf-8")
        self.assertIn("meta[name=\"zhuyin-drop-cache\"]", boot)
        self.assertIn("=== 'stale'", boot)
        self.assertIn(b'<script type="module" src="src/boot.js"></script>', html)

    def test_csp_matches_index_html(self):
        html = (ROOT / "index.html").read_text(encoding="utf-8")
        meta = re.search(r'http-equiv="Content-Security-Policy" content="([^"]+)"', html).group(1)
        self.assertIn("connect-src 'self'", meta)
        self.assertEqual(server.CSP, meta + "; frame-ancestors 'none'")


class CommandLineTest(unittest.TestCase):
    def run_server(self, args, env=None):
        full_env = dict(os.environ, PYTHONIOENCODING="utf-8")
        for name in ("PORT", "BIND", "STATE_FILE", "ALLOWED_ORIGINS", "ALLOWED_HOSTS"):
            full_env.pop(name, None)
        full_env.update(env or {})
        return subprocess.Popen(
            [sys.executable, str(ROOT / "server.py")] + args,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=full_env,
        )

    def wait_ready(self, proc):
        """讀到「按 Ctrl+C 停止」那一行為止，回傳 (port, 讀到的輸出)。"""
        lines = []
        while not lines or "Ctrl+C" not in lines[-1]:
            line = proc.stdout.readline().decode("utf-8")
            self.assertTrue(line, "".join(lines))
            lines.append(line)
        match = re.search(r"http://localhost:(\d+)/", lines[0])
        self.assertTrue(match, lines[0])
        return int(match.group(1)), "".join(lines)

    def stop(self, proc):
        if os.name == "posix":
            proc.send_signal(signal.SIGINT)
        else:
            proc.terminate()
        out, err = proc.communicate(timeout=10)
        return proc.returncode, out.decode("utf-8"), err.decode("utf-8")

    def test_starts_prints_url_and_stops_on_ctrl_c(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "s.json"
            proc = self.run_server(["--port", "0", "--state-file", str(state)])
            try:
                port, first = self.wait_ready(proc)
                self.assertNotEqual(port, server.DEFAULT_PORT)
                res = raw_request(port, "GET /api/state HTTP/1.1\r\nHost: localhost:{}\r\n\r\n".format(port).encode())
                self.assertEqual(res.status, 204)
            finally:
                code, out, err = self.stop(proc)
            if os.name == "posix":
                self.assertEqual(code, 0, err)
                self.assertIn("已停止", out)
                self.assertNotIn("Traceback", err)
            self.assertIn(str(state), first)
            self.assertEqual(err.strip(), "GET /api/state 204")

    def test_hint_when_the_folder_has_no_save_yet(self):
        # 第一次用、剛從沒有 server.py 的版本更新（瀏覽器快取裡可能還是舊版），或整個資料夾換過：提醒要看存檔狀態、按一次重新整理
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "saved-state.json"
            for exists in (False, True):
                if exists:
                    state.write_text("{}", encoding="utf-8")
                proc = self.run_server(["--port", "0", "--state-file", str(state)])
                try:
                    _port, first = self.wait_ready(proc)
                finally:
                    self.stop(proc)
                hint = "這個資料夾還沒有 saved-state.json"
                if exists:
                    self.assertNotIn(hint, first)
                else:
                    self.assertIn(hint, first)
                    self.assertIn("請按一次重新整理", first)
                    self.assertLess(first.index(hint), first.index("Ctrl+C"))
                self.assertNotIn("備份", first)

    def test_hint_names_the_newest_backup_when_the_save_is_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "saved-state.json"
            folder = Path(tmp) / server.BACKUP_DIR_NAME
            folder.mkdir()
            for name in [server.backup_name(ms) for ms in (1000, 3000, 2000)] + ["saved-state-zzz.json"]:
                (folder / name).write_text("{}", encoding="utf-8")
            newest = folder / server.backup_name(3000)
            for exists in (False, True):
                if exists:
                    state.write_text("{}", encoding="utf-8")
                proc = self.run_server(["--port", "0", "--state-file", str(state)])
                try:
                    _port, first = self.wait_ready(proc)
                finally:
                    self.stop(proc)
                lines = [line for line in first.splitlines() if "備份" in line]
                if exists:
                    self.assertEqual(lines, [])
                else:
                    hint = "\n".join(lines)
                    # 最新的備份是最後一次存檔以前的內容：只是檔案不見了的話，最後的內容要從瀏覽器存回來，不是還原備份
                    for piece in ("最新的備份是 " + str(newest), "最後一次存檔以前的內容", "沒有最後一次存的修改",
                                  "不用還原備份", "打開遊戲", "Ctrl+C", "複製成 " + str(state), "重新啟動"):
                        self.assertIn(piece, hint)
                    self.assertLess(hint.index("不用還原備份"), hint.index("Ctrl+C"))

    def test_default_port_is_8766(self):
        # 筆電上用新的網址：以前的版本在 localhost:8765 留在瀏覽器裡的內容不會讀到
        self.assertEqual(server.DEFAULT_PORT, 8766)
        proc = self.run_server(["--help"])
        out, _err = proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 0)
        self.assertIn("預設 8766", out.decode("utf-8"))

    def test_environment_variables(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "env.json"
            proc = self.run_server([], {"PORT": "0", "BIND": "127.0.0.1", "STATE_FILE": str(state)})
            try:
                port, first = self.wait_ready(proc)
                self.assertNotEqual(port, server.DEFAULT_PORT)
            finally:
                self.stop(proc)
            self.assertIn(str(state), first)

    def test_bind_all_interfaces_notice(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = str(Path(tmp) / "s.json")
            proc = self.run_server(["--bind", "0.0.0.0", "--port", "0", "--state-file", state])
            try:
                _port, first = self.wait_ready(proc)
            finally:
                self.stop(proc)
            self.assertIn("存檔只接受這台電腦自己的連線", first)
            self.assertNotIn("連得到這個 port 的程式都讀得到", first)
            proc = self.run_server(["--bind", "0.0.0.0", "--port", "0", "--state-file", state], {"ALLOWED_HOSTS": "game.example.test"})
            try:
                _port, first = self.wait_ready(proc)
            finally:
                self.stop(proc)
            self.assertIn("連得到這個 port 的程式都讀得到、也改得了存檔", first)
            proc = self.run_server(["--port", "0", "--state-file", state])
            try:
                _port, first = self.wait_ready(proc)
            finally:
                self.stop(proc)
            self.assertNotIn("注意", first)

    def test_bad_port_values(self):
        def run(args, env=None):
            proc = self.run_server(args, env)
            try:
                _out, err = proc.communicate(timeout=10)
            except subprocess.TimeoutExpired:  # 舊版把「٠」當成 0，server 就一直開著
                proc.kill()
                proc.communicate()
                self.fail("server.py started with {} {}".format(args, env))
            return proc.returncode, err.decode("utf-8")

        with tempfile.TemporaryDirectory() as tmp:
            state = str(Path(tmp) / "s.json")
            for value in ("\u00b2", "\u0660", "abc", "-1", "65536", "99999999"):
                with self.subTest(PORT=value):
                    code, err = run(["--state-file", state], {"PORT": value})
                    self.assertNotEqual(code, 0)
                    self.assertIn("PORT 要是 0–65535 之間的數字", err)
                    self.assertNotIn("Traceback", err)
                with self.subTest(port=value):
                    code, err = run(["--port", value, "--state-file", state])
                    self.assertEqual(code, 2)
                    self.assertIn("port 要是 0–65535 之間的數字", err)
                    self.assertNotIn("Traceback", err)

    def test_missing_state_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = self.run_server(["--port", "0", "--state-file", str(Path(tmp) / "nope" / "s.json")])
            out, err = proc.communicate(timeout=10)
            self.assertEqual(proc.returncode, 2)
            self.assertIn("找不到存檔的資料夾", err.decode("utf-8"))


if __name__ == "__main__":
    unittest.main()
