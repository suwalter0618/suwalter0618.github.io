#!/usr/bin/env python3
"""從開放資料產生國字注音表 src/data/readings.js，並寫出 tools/build_report.md。

    python3 -I tools/build_readings.py [--sources DIR] [--out FILE] [--report FILE] [--accept-new-sources]

也會寫出 tests/fixtures/moe4808.txt（4808 常用字，只有字），讓單元測試檢查涵蓋率。

只用 Python 標準函式庫。原始檔是外部下載的資料：只用 zipfile + xml.etree 解析文字，
不執行、不解壓到磁碟；請用 -I 執行，而且不要在資料夾裡面執行。原始檔清單與 sha256 見 tools/SOURCES.md。

收字：教育部 4808 常用字 + 次常用字（TW-ABCN 乙表），去掉私用區（PUA）的字。
每個字可以接受的讀音（出貨的值都取自全字庫）：
  a) 《國語辭典簡編本》有這個字：只留簡編也有的全字庫讀音；交集是空的就用簡編的第一個讀音。
  b) 否則《重編國語辭典修訂本》有這個字：只留重編裡「變體類型」是空白或「語音」的全字庫讀音
     （不收又音、讀音、或讀）；交集是空的就用重編的第一個讀音。
     重編只把這個字收成「X」的異體字、沒有注音時（体→體、蚕→蠶），用正字 X 在重編裡的讀音。
  c) 兩本都沒有：照全字庫。
辭典的讀音包括「多音參見訊息」裡打了 ▲、收在別的字頭底下的讀音（例如 万 ㄨㄢˋ ▲萬、唇 ㄔㄨㄣˊ）。
排序（第一個是預設讀音，設定畫面先顯示、遊戲的注音提示也用它）：簡編「多音排序」（沒有簡編就用重編），
再套用預設讀音調整：《國語小字典》釋義裡的注音明顯以某個讀音為主時（至少 5 次，而且是原本第一個讀音的 2 倍以上）
改用它；一 ㄧ、不 ㄅㄨˋ（本調）、台 ㄊㄞˊ 固定。小字典只拿來統計，不出貨。
"""
from __future__ import annotations

import argparse
import collections
import hashlib
import io
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SOURCES = Path.home() / ".cache" / "zhuyin-tools" / "data-sources"
DEFAULT_OUT = ROOT / "src" / "data" / "readings.js"
DEFAULT_REPORT = ROOT / "tools" / "build_report.md"
#: 4808 常用字的字（只有字，給單元測試檢查涵蓋率）。
DEFAULT_COMMON_FIXTURE = ROOT / "tests" / "fixtures" / "moe4808.txt"

FILES = {
    "properties": "Properties.zip",
    "mapping": "MapingTables.zip",
    "release": "release.txt",
    "concised": "dict_concised_2014_20260929.zip",
    "revised": "dict_revised_2015_20260929.zip",
    "mini": "dict_mini_2019_20260929.zip",
    "common": "moe4808.ods",
    "abcn": "臺灣TW-ABCN正字甲乙丙表.xlsx",
}
EXPECTED_SHA256 = {
    "Properties.zip": "3d56ef14cc8099893245dac58fe4718d2fa64812b9159352a98a4588ad3efa5c",
    "MapingTables.zip": "4502fcf7b433d679dee51127298929543ec7f4aa99be93cd219df1552bc3d2bf",
    "release.txt": "7fbda49386bf10790ab8dfda0b5df9c982482380e5dcc20d7b13b021d3988fae",
    "dict_concised_2014_20260929.zip": "5bab99dac44ad7a6ccdcf481e770e8aca05ede7445c4cc25b8199e0e5df64cf2",
    "dict_revised_2015_20260929.zip": "65a24fff76d0fbfa078541f39761bb9f302bdf7ad6bb48be4ce1052d1b49f609",
    "dict_mini_2019_20260929.zip": "f83404ae6ab76c094890352eaee6703c9dad566ab529cdc6f16a72841df35232",
    "moe4808.ods": "e97e29ed2aa222bbfc12c18a6d96f0270440b1d73f64366d9ad22d7fe9012408",
    "臺灣TW-ABCN正字甲乙丙表.xlsx": "239a0fb2f4fa4ed176eb38c85f81df5dc3c28f15011bc0bc45564e99d3262595",
}
#: 壓縮檔裡單一檔案解開後的大小上限（防止壓縮炸彈）。
MAX_MEMBER_BYTES = 256 * 1024 * 1024

#: 預設讀音調整：小字典裡的讀音至少要這麼多次，而且是原本第一個讀音的這麼多倍。
MINI_MIN_COUNT = 5
MINI_RATIO = 2
#: 固定的預設讀音（不在可接受的讀音裡時也加進去）。
FORCED_PRIMARY = {"一": "ㄧ", "不": "ㄅㄨˋ", "台": "ㄊㄞˊ"}
#: 重編裡可以接受的「變體類型」。
REVISED_OK_TYPES = {"", "語音"}

# ---------------------------------------------------------------------------- 注音


INITIALS = "ㄅㄆㄇㄈㄉㄊㄋㄌㄍㄎㄏㄐㄑㄒㄓㄔㄕㄖㄗㄘㄙ"
MEDIALS = "ㄧㄨㄩ"
FINALS = "ㄚㄛㄜㄝㄞㄟㄠㄡㄢㄣㄤㄥㄦ"
RANK = {**{c: 0 for c in INITIALS}, **{c: 1 for c in MEDIALS}, **{c: 2 for c in FINALS}}
TONES = "ˊˇˋ"
NEUTRAL = "˙"
LOOKALIKE = {
    "一": "ㄧ",  # 資料裡偶爾用國字「一」代替注音 ㄧ
    "´": "ˊ", "ʹ": "ˊ", "′": "ˊ", "`": "ˋ", "｀": "ˋ",
    "·": NEUTRAL, "・": NEUTRAL, "•": NEUTRAL, "･": NEUTRAL, "‧": NEUTRAL, "∙": NEUTRAL, "⋅": NEUTRAL,
}
DROPPED = set("ˉ \t　 ")


def norm_syllable(text: str) -> str | None:
    """一個音節統一成教育部寫法（輕聲 ˙ 在前），不合法時回傳 None。"""
    s = "".join(LOOKALIKE.get(c, c) for c in str(text) if c not in DROPPED)
    neutral = s.count(NEUTRAL)
    body = s.replace(NEUTRAL, "")
    tone = ""
    if body and body[-1] in TONES:
        tone, body = body[-1], body[:-1]
    if neutral > 1 or (neutral and tone) or not 1 <= len(body) <= 3:
        return None
    if any(c not in RANK for c in body):
        return None
    ranks = [RANK[c] for c in body]
    if any(a >= b for a, b in zip(ranks, ranks[1:])):
        return None
    return (NEUTRAL if neutral else "") + body + tone


def is_pua(cp: int) -> bool:
    return 0xE000 <= cp <= 0xF8FF or 0xF0000 <= cp <= 0xFFFFD or 0x100000 <= cp <= 0x10FFFD


# ---------------------------------------------------------------------------- 讀檔


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def member_name(info: zipfile.ZipInfo) -> str:
    """沒有 UTF-8 旗標的檔名，zipfile 會當成 cp437；這些檔案其實是 UTF-8。"""
    name = info.filename
    if not info.flag_bits & 0x800:
        try:
            name = name.encode("cp437").decode("utf-8")
        except UnicodeError:
            pass
    return name


def read_member(z: zipfile.ZipFile, wanted: str) -> bytes:
    for info in z.infolist():
        if member_name(info) == wanted:
            if info.file_size > MAX_MEMBER_BYTES:
                raise SystemExit(f"{wanted} 太大（{info.file_size} bytes），不處理")
            return z.read(info)
    raise SystemExit(f"壓縮檔裡找不到 {wanted}")


def open_inner_zip(path: Path, inner: str | None = None) -> zipfile.ZipFile:
    if inner is None:
        return zipfile.ZipFile(path)
    with zipfile.ZipFile(path) as outer:
        return zipfile.ZipFile(io.BytesIO(read_member(outer, inner)))


XL = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
XL_REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
PKG_REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"


def _col(ref: str) -> int:
    n = 0
    for ch in re.match(r"[A-Z]+", ref).group(0):
        n = n * 26 + ord(ch) - 64
    return n - 1


class Xlsx:
    """最小的 xlsx 讀取器：串流讀取工作表，共用字串只留需要的那些（重編的共用字串有 50 MB）。"""

    def __init__(self, z: zipfile.ZipFile):
        self.z = z
        for info in z.infolist():
            if info.file_size > MAX_MEMBER_BYTES:
                raise SystemExit(f"xlsx 裡的 {info.filename} 太大，不處理")

    def sheet_paths(self) -> dict[str, str]:
        wb = ET.fromstring(self.z.read("xl/workbook.xml"))
        rels = ET.fromstring(self.z.read("xl/_rels/workbook.xml.rels"))
        target = {r.get("Id"): r.get("Target") for r in rels.iter(PKG_REL + "Relationship")}
        out = {}
        for s in wb.iter(XL + "sheet"):
            t = target.get(s.get(XL_REL + "id"), "")
            out[s.get("name")] = "xl/" + t.lstrip("/").removeprefix("xl/")
        return out

    def _raw_rows(self, path: str, columns: set[int] | None, limit: int | None = None):
        """每列回傳 {欄: 原始值}；原始值是 ('s', 共用字串編號) 或 ('v', 字串)。"""
        n = 0
        with self.z.open(path) as f:
            for _, el in ET.iterparse(f):
                if el.tag != XL + "row":
                    continue
                row = {}
                for c in el.iter(XL + "c"):
                    col = _col(c.get("r"))
                    if columns is not None and col not in columns:
                        continue
                    t = c.get("t")
                    v = c.find(XL + "v")
                    if t == "s" and v is not None:
                        row[col] = ("s", int(v.text))
                    elif t == "inlineStr":
                        node = c.find(XL + "is")
                        row[col] = ("v", "".join(x.text or "" for x in node.iter(XL + "t")) if node is not None else "")
                    elif v is not None:
                        row[col] = ("v", v.text or "")
                el.clear()
                yield row
                n += 1
                if limit is not None and n >= limit:
                    return

    def _shared(self, wanted: set[int]) -> dict[int, str]:
        out = {}
        if not wanted or "xl/sharedStrings.xml" not in self.z.namelist():
            return out
        i = 0
        with self.z.open("xl/sharedStrings.xml") as f:
            for _, el in ET.iterparse(f):
                if el.tag == XL + "si":
                    if i in wanted:
                        out[i] = "".join(t.text or "" for t in el.iter(XL + "t"))
                    i += 1
                    el.clear()
        return out

    def _resolve(self, rows: list[dict]) -> list[dict]:
        shared = self._shared({v for r in rows for k, v in r.values() if k == "s"})
        return [{col: (shared.get(v, "") if k == "s" else v) for col, (k, v) in r.items()} for r in rows]

    def table(self, path: str, names: list[str]) -> list[dict[str, str]]:
        """依第一列的欄名讀出指定的欄（欄名比對空白前的部分）。"""
        header = self._resolve(list(self._raw_rows(path, None, limit=1)))[0]
        index = {}
        for col, text in header.items():
            key = (text or "").split(" ")[0].split("\n")[0].strip()
            index.setdefault(key, col)
        missing = [n for n in names if n not in index]
        if missing:
            raise SystemExit(f"{path} 找不到欄位 {missing}（有：{sorted(index)}）")
        cols = {index[n] for n in names}
        rows = self._resolve(list(self._raw_rows(path, cols))[1:])
        return [{n: (r.get(index[n]) or "") for n in names} for r in rows]


OD_TABLE = "{urn:oasis:names:tc:opendocument:xmlns:table:1.0}"
OD_TEXT = "{urn:oasis:names:tc:opendocument:xmlns:text:1.0}"


def ods_rows(path: Path, table_name: str) -> list[list[str]]:
    with zipfile.ZipFile(path) as z:
        content = read_member(z, "content.xml")
    out = []
    for tbl in ET.fromstring(content).iter(OD_TABLE + "table"):
        if tbl.get(OD_TABLE + "name") != table_name:
            continue
        for row in tbl.iter(OD_TABLE + "table-row"):
            vals = []
            for cell in row:
                if cell.tag not in (OD_TABLE + "table-cell", OD_TABLE + "covered-table-cell"):
                    continue
                rep = min(int(cell.get(OD_TABLE + "number-columns-repeated", "1")), 64)
                text = "\n".join("".join(p.itertext()) for p in cell.iter(OD_TEXT + "p"))
                vals.extend([text] * rep)
            while vals and not vals[-1]:
                vals.pop()
            if vals:
                out.append(vals)
    if not out:
        raise SystemExit(f"{path.name} 裡沒有「{table_name}」工作表")
    return out


# ---------------------------------------------------------------------------- 各來源


def load_versions(src: Path) -> dict[str, str]:
    text = (src / FILES["release"]).read_text(encoding="utf-8-sig")
    found = dict(re.findall(r"檔案名稱：(\S+)\s+版本：(\d{8})", text))
    versions = {}
    for key in ("Properties.zip", "MapingTables.zip"):
        if key not in found:
            raise SystemExit(f"release.txt 沒有 {key} 的版本")
        versions[key] = found[key]
    if versions["Properties.zip"] != versions["MapingTables.zip"]:
        raise SystemExit(f"全字庫屬性與碼表版本不同：{versions}")
    out = {"cns": versions["Properties.zip"]}
    for key in ("concised", "revised", "mini"):
        m = re.fullmatch(r"dict_[a-z]+_(\d{4}_\d{8})\.zip", FILES[key])
        out[key] = m.group(1)
    return out


def load_cns(src: Path, stats: dict) -> dict[str, list[str]]:
    """全字庫：CNS 字碼 → Unicode → 注音（照 CNS_phonetic.txt 的順序，重複的去掉）。"""
    cns2u: dict[str, int] = {}
    with zipfile.ZipFile(src / FILES["mapping"]) as z:
        for info in z.infolist():
            if not re.fullmatch(r"Unicode/CNS2UNICODE_Unicode [^/]+\.txt", member_name(info)):
                continue
            for line in read_member(z, member_name(info)).decode("utf-8-sig").splitlines():
                parts = line.strip().split("\t")
                if len(parts) >= 2 and re.fullmatch(r"\d{1,2}-[0-9A-F]{4}", parts[0]) and re.fullmatch(r"[0-9A-Fa-f]{4,6}", parts[1]):
                    cns2u[parts[0]] = int(parts[1], 16)
    with zipfile.ZipFile(src / FILES["properties"]) as z:
        text = read_member(z, "CNS_phonetic.txt").decode("utf-8-sig")
    readings: dict[str, list[str]] = {}
    rows = unmapped = pua = invalid = 0
    for line in text.splitlines():
        parts = line.strip().split("\t")
        if len(parts) < 2:
            continue
        rows += 1
        cp = cns2u.get(parts[0])
        if cp is None:
            unmapped += 1
            continue
        if is_pua(cp):
            pua += 1
            continue
        r = norm_syllable(parts[1])
        if r is None:
            invalid += 1
            continue
        lst = readings.setdefault(chr(cp), [])
        if r not in lst:
            lst.append(r)
    stats.update(cns_rows=rows, cns_unmapped=unmapped, cns_pua_rows=pua, cns_invalid=invalid, cns_chars=len(readings))
    return readings


def load_common(src: Path, stats: dict) -> list[str]:
    """4808 常用字。以「常用字」欄的字為準；「Unicode」欄寫錯的（例如 A02149 汨 寫成 6c69 汩）記在報告裡。"""
    rows = ods_rows(src / FILES["common"], "教育部4808個常用字")
    head = rows[0]
    if head[:4] != ["流水序", "教育部字號", "Unicode", "常用字"]:
        raise SystemExit(f"moe4808.ods 欄位變了：{head}")
    chars = []
    mismatch = []
    for r in rows[1:]:
        if len(r) < 4 or not re.fullmatch(r"A\d{5}", r[1]):
            continue
        ch = r[3].strip()
        if len(ch) != 1:
            raise SystemExit(f"moe4808.ods：{r} 的「常用字」不是一個字")
        if not re.fullmatch(r"[0-9A-Fa-f]{4,6}", r[2]) or chr(int(r[2], 16)) != ch:
            mismatch.append((r[1], r[2], ch))
        chars.append(ch)
    if len(chars) != 4808 or len(set(chars)) != 4808:
        raise SystemExit(f"moe4808.ods 讀到 {len(chars)} 個字（不重複 {len(set(chars))} 個），不是 4808 個")
    stats["common_unicode_mismatch"] = mismatch
    return chars


def load_abcn(src: Path, letter: str) -> list[str]:
    """TW-ABCN 的甲表（A）或乙表（B）：依字號排好的字。"""
    with zipfile.ZipFile(src / FILES["abcn"]) as z:
        x = Xlsx(z)
        paths = x.sheet_paths()
        name = next((n for n in paths if n.startswith(letter) and n[1:2] != "B"), None)
        if name is None:
            raise SystemExit(f"TW-ABCN 沒有 {letter} 工作表：{sorted(paths)}")
        found = []
        for row in x._resolve(list(x._raw_rows(paths[name], {0, 1, 2}))):
            hexcp, ch, code = (row.get(i, "").strip() for i in (0, 1, 2))
            if not re.fullmatch(letter + r"\d{5}", code) or not re.fullmatch(r"[0-9A-Fa-f]{4,6}", hexcp):
                continue
            c = chr(int(hexcp, 16))
            if ch and ch != c:
                raise SystemExit(f"TW-ABCN {code}：Unicode {hexcp} 和字「{ch}」不一樣")
            found.append((code, c))
    chars = [c for _, c in sorted(found)]
    if len(chars) != len(set(chars)):
        raise SystemExit(f"TW-ABCN {letter} 表有重複的字")
    return chars


#: 「多音參見訊息」裡的一個讀音：「(二)ㄨㄢˋ　　wàn（▲6382萬）」「(一)（讀音）ㄅㄛˊ bó（00062）」。
#: 括號裡的數字是這個讀音的多音排序；▲ 表示這個讀音收在別的字頭底下（例如 万 ㄨㄢˋ 收在 萬），這個字自己沒有那一列。
XREF_ITEM = re.compile(r"\(([一二三四五六七八九十]+)\)\s*(?:（((?:[^（）]|\([^)]*\))*)）)?\s*([˙ㄅ-ㄩˊˇˋ]+)[^（(]*（(▲?)")
CN_NUM = {c: i for i, c in enumerate("一二三四五六七八九十", start=1)}
#: 沒有注音、只說是別的字的異體字的列（重編「体」：釋義「「體」的異體字。」）。
VARIANT_NOTE = re.compile(r"「(.)」的異體字。?")


def xref_type(note: str) -> str:
    """參見訊息裡的「（又音）」「（(一)之又音）」「（讀音）」…換成變體類型。"""
    return next((t for t in ("又音", "讀音", "語音", "或讀") if t in note), "")


def load_dict(src: Path, key: str, stats: dict) -> dict[str, list[tuple[str, str]]]:
    """單字條目：字 → [(讀音, 變體類型)]，依「多音排序」排好（同序號依列的順序）。

    「多音參見訊息」裡打了 ▲ 的讀音（收在別的字頭底下，這個字沒有自己的那一列，例如 簡編 万 (二)ㄨㄢˋ ▲萬、
    重編 唇 (一)ㄔㄨㄣˊ ▲）也算這個字的讀音，依參見訊息裡的序號排序。沒有 ▲ 的參見讀音本來就有自己的列，不另外加
    （少數聲調和那一列寫得不一樣的，以那一列為準）。

    沒有注音、釋義只寫「「X」的異體字。」的列不算讀音；完全沒有讀音、只有這種列的字（重編 体→體、蚕→蠶）
    記在 stats[key]["variant_of"]（字 → 正字清單），由 build() 改用正字的讀音。
    """
    inner = FILES[key].removesuffix(".zip") + ".xlsx"
    z = open_inner_zip(src / FILES[key], inner)
    x = Xlsx(z)
    sheets = x.sheet_paths()
    rows = x.table(next(iter(sheets.values())), ["字詞名", "多音排序", "注音一式", "變體類型", "多音參見訊息", "釋義"])
    entries: dict[str, list[tuple[int, float, str, str]]] = {}
    xrefs: dict[str, list[tuple[int, float, str, str]]] = {}
    variant_rows: dict[str, list[str]] = {}
    invalid = []
    types = collections.Counter()
    for i, r in enumerate(rows):
        name = r["字詞名"].strip()
        if len(name) != 1:
            continue
        for num, note, zy, mark in XREF_ITEM.findall(r["多音參見訊息"]):
            if not mark:
                continue
            reading = norm_syllable(zy)
            if reading is None:
                invalid.append((name, zy))
                continue
            xrefs.setdefault(name, []).append((CN_NUM[num], i + 0.5, reading, xref_type(note)))
        zy = r["注音一式"].strip()
        if not zy:
            m = VARIANT_NOTE.fullmatch(r["釋義"].strip())
            if m and m.group(1) != name and m.group(1) not in variant_rows.setdefault(name, []):
                variant_rows[name].append(m.group(1))
            continue
        reading = norm_syllable(zy)
        if reading is None:
            invalid.append((name, zy))
            continue
        seq = int(r["多音排序"]) if r["多音排序"].strip().isdigit() else 0
        vtype = r["變體類型"].strip()
        types[vtype] += 1
        entries.setdefault(name, []).append((seq, i, reading, vtype))
    added = []
    for ch, lst in xrefs.items():
        for item in lst:
            # 同一個參見讀音會出現在好幾列的參見訊息裡，只加一次；這個字自己有那一列時也不加。
            if all(item[2] != e[2] for e in entries.get(ch, [])):
                entries.setdefault(ch, []).append(item)
                added.append((ch, item[2], item[3]))
    out = {}
    for ch, lst in entries.items():
        seen = []
        for _, _, reading, vtype in sorted(lst):
            if all(reading != s for s, _ in seen):
                seen.append((reading, vtype))
        out[ch] = seen
    variant_of = {ch: bases for ch, bases in variant_rows.items() if bases and ch not in out}
    stats[key] = {"rows": len(rows), "chars": len(out), "invalid": invalid, "types": dict(types), "xref_added": added,
                  "variant_of": variant_of}
    return out


IDEOGRAPH = "㐀-䶿一-鿿豈-﫿\U00020000-\U0003134f"
MINI_TOKEN = re.compile(f"([{IDEOGRAPH}])([ㄅ-ㄩ一ˊˇˋ˙]{{1,5}})")


def load_mini_counts(src: Path, wanted: set[str], stats: dict) -> dict[str, collections.Counter]:
    """《國語小字典》釋義裡逐字標的注音（「&&浮ㄈㄨˊ&&在ㄗㄞˋ&&…」）：統計每個字每個讀音出現幾次。"""
    inner = FILES["mini"].removesuffix(".zip") + ".xlsx"
    x = Xlsx(open_inner_zip(src / FILES["mini"], inner))
    rows = x.table(next(iter(x.sheet_paths().values())), ["單字", "注音", "解釋"])
    counts: dict[str, collections.Counter] = collections.defaultdict(collections.Counter)
    tokens = 0
    for r in rows:
        for token in r["解釋"].split("&&"):
            m = MINI_TOKEN.fullmatch(token.strip())
            if not m or m.group(1) not in wanted:
                continue
            reading = norm_syllable(m.group(2))
            if reading:
                counts[m.group(1)][reading] += 1
                tokens += 1
    stats["mini"] = {"rows": len(rows), "tokens": tokens, "chars": len(counts)}
    return counts


# ---------------------------------------------------------------------------- 計算


def build(src: Path) -> tuple[dict[str, list[str]], dict]:
    stats: dict = {}
    stats["versions"] = load_versions(src)
    cns = load_cns(src, stats)
    common = load_common(src, stats)
    abcn_a = load_abcn(src, "A")
    # TW-ABCN 只用來選次常用字；甲表和教育部 4808 表不一樣的地方記在報告裡（以教育部的表為準）。
    stats["abcn_a_diff"] = ("".join(c for c in common if c not in set(abcn_a)), "".join(c for c in abcn_a if c not in set(common)))
    second = load_abcn(src, "B")
    charset = list(dict.fromkeys(common + second))
    stats["charset"] = {"common": len(common), "second": len(second), "overlap": len(common) + len(second) - len(charset)}
    pua = [c for c in charset if is_pua(ord(c))]
    charset = [c for c in charset if not is_pua(ord(c))]
    stats["charset"]["pua_dropped"] = pua
    stats["charset"]["non_bmp"] = sum(1 for c in charset if ord(c) > 0xFFFF)
    concised = load_dict(src, "concised", stats)
    revised = load_dict(src, "revised", stats)
    mini = load_mini_counts(src, set(charset), stats)

    table: dict[str, list[str]] = {}
    rule_of: dict[str, str] = {}
    empty: dict[str, list] = {"a": [], "b": []}
    rule_c: list = []
    missing: list = []
    refs: dict[str, list[str]] = {}
    variants_used: list = []
    revised_variant_of = stats["revised"]["variant_of"]
    for ch in charset:
        have = cns.get(ch, [])
        # 重編只把這個字收成異體字（「体」：「「體」的異體字。」）：用正字的讀音。
        bases = [ch] if ch in revised else [b for b in revised_variant_of.get(ch, []) if b in revised]
        if ch in concised:
            rule = "a"
            ref = [r for r, _ in concised[ch]]
            keep = [r for r in ref if r in have]
            if not keep:
                keep = [ref[0]]
                empty["a"].append((ch, have, ref, keep[0]))
        elif bases:
            rule = "b"
            rev_rows = list(dict.fromkeys(item for b in bases for item in revised[b]))
            ok = list(dict.fromkeys(r for r, t in rev_rows if t in REVISED_OK_TYPES))
            keep = [r for r in ok if r in have]
            if not keep:
                keep = [(ok or [r for r, _ in rev_rows])[0]]
                empty["b"].append((ch, have, [f"{r}{f'（{t}）' if t else ''}" for r, t in rev_rows], keep[0]))
            if bases != [ch]:
                variants_used.append((ch, "".join(bases), have, ok, keep))
            ref = ok
        else:
            rule = "c"
            keep = list(have)
            ref = []
            if not keep:
                missing.append(ch)
                continue
            rule_c.append((ch, keep))
        refs[ch] = ref
        table[ch] = keep
        rule_of[ch] = rule

    # 預設讀音調整
    overrides = []
    for ch, readings in table.items():
        if len(readings) < 2 or ch in FORCED_PRIMARY:
            continue
        c = mini.get(ch, collections.Counter())
        best = max(readings, key=lambda r: (c[r], -readings.index(r)))
        first = readings[0]
        if best != first and c[best] >= MINI_MIN_COUNT and c[best] >= MINI_RATIO * c[first]:
            table[ch] = [best] + [r for r in readings if r != best]
            overrides.append((ch, "小字典", first, best, {r: c[r] for r in readings}))
    for ch, primary in FORCED_PRIMARY.items():
        if ch not in table:
            raise SystemExit(f"固定讀音的字「{ch}」不在字表裡")
        readings = table[ch]
        old = readings[0]
        added = primary not in readings
        if added and primary not in cns.get(ch, []):
            raise SystemExit(f"固定讀音「{ch} {primary}」不在全字庫裡")
        table[ch] = [primary] + [r for r in readings if r != primary]
        c = mini.get(ch, collections.Counter())
        overrides.append((ch, "固定" + ("（加入）" if added else ""), old, primary, {r: c[r] for r in table[ch]}))

    # 照最後的表算（預設讀音調整可能加回讀音，例如以前的 台 ㄊㄞˊ）。
    dropped_cns = sum(1 for ch, rs in table.items() for r in cns.get(ch, []) if r not in rs)
    # 辭典有、全字庫沒有、也沒有出貨的讀音（交集是空的而改用辭典讀音的字不算，那些有出貨）。
    ref_not_shipped = [(ch, r) for ch, ref in refs.items() for r in ref if r not in cns.get(ch, []) and r not in table[ch]]
    stats.update(
        rule_of=rule_of, empty=empty, rule_c=rule_c, missing=missing, overrides=overrides, variants_used=variants_used,
        dropped_cns=dropped_cns, ref_not_shipped=ref_not_shipped, common=common,
        xref_added={"concised": stats["concised"]["xref_added"], "revised": stats["revised"]["xref_added"]},
    )
    return table, stats


# 必須成立的檢查（也寫在 tests/readings.test.mjs）。
def run_checks(table: dict[str, list[str]], common: list[str]) -> list[tuple[str, bool]]:
    get = lambda ch: table.get(ch, [])  # noqa: E731
    only = lambda ch, *rs: get(ch) == list(rs)  # noqa: E731
    checks = [
        ("垃 = ㄌㄜˋ", only("垃", "ㄌㄜˋ")),
        ("圾 = ㄙㄜˋ（沒有 ㄐㄧˊ）", only("圾", "ㄙㄜˋ")),
        ("期 預設 ㄑㄧˊ，也收 ㄐㄧ，沒有 ㄑㄧ", get("期")[:1] == ["ㄑㄧˊ"] and "ㄐㄧ" in get("期") and "ㄑㄧ" not in get("期")),
        ("危 = ㄨㄟˊ", only("危", "ㄨㄟˊ")),
        ("微 = ㄨㄟˊ（沒有 ㄨㄟ）", only("微", "ㄨㄟˊ")),
        ("企 = ㄑㄧˋ", only("企", "ㄑㄧˋ")),
        ("暫 = ㄓㄢˋ", only("暫", "ㄓㄢˋ")),
        ("質 預設 ㄓˊ", get("質")[:1] == ["ㄓˊ"]),
        ("綜 = ㄗㄨㄥˋ", only("綜", "ㄗㄨㄥˋ")),
        ("癌 = ㄞˊ", only("癌", "ㄞˊ")),
        ("帆 = ㄈㄢˊ", only("帆", "ㄈㄢˊ")),
        ("息 = ㄒㄧˊ", only("息", "ㄒㄧˊ")),
        ("惜 = ㄒㄧˊ", only("惜", "ㄒㄧˊ")),
        ("夕 = ㄒㄧˋ", only("夕", "ㄒㄧˋ")),
        ("誼 = ㄧˋ", only("誼", "ㄧˋ")),
        ("究 = ㄐㄧㄡˋ", only("究", "ㄐㄧㄡˋ")),
        ("髮 = ㄈㄚˇ", only("髮", "ㄈㄚˇ")),
        ("蝸 = ㄍㄨㄚ", only("蝸", "ㄍㄨㄚ")),
        ("行 有 ㄒㄧㄥˊ 和 ㄏㄤˊ", "ㄒㄧㄥˊ" in get("行") and "ㄏㄤˊ" in get("行")),
        ("和 沒有 ㄉㄨㄥ", bool(get("和")) and "ㄉㄨㄥ" not in get("和")),
        ("一 = ㄧ", only("一", "ㄧ")),
        ("不 有 ㄅㄨˋ、沒有 ㄅㄨˊ", "ㄅㄨˋ" in get("不") and "ㄅㄨˊ" not in get("不")),
        ("的 有 ˙ㄉㄜ", "˙ㄉㄜ" in get("的")),
        ("唇 有 ㄔㄨㄣˊ、万 有 ㄨㄢˋ（多音參見訊息裡的 ▲ 讀音）", "ㄔㄨㄣˊ" in get("唇") and "ㄨㄢˋ" in get("万")),
        ("重編只收成異體字的字用正字的讀音：体 = ㄊㄧˇ（體）、蚕 = ㄘㄢˊ（蠶）", only("体", "ㄊㄧˇ") and only("蚕", "ㄘㄢˊ")),
        ("4808 常用字全部都有", all(ch in table for ch in common)),
    ]
    return checks


# ---------------------------------------------------------------------------- 輸出


def render_js(table: dict[str, list[str]], meta: dict) -> str:
    lines = [f"{ch}\t{' '.join(rs)}" for ch, rs in table.items()]
    body = "\n".join(lines)
    if any(bad in body for bad in ("`", "\\", "${")):
        raise SystemExit("資料裡有不能放進 template literal 的字元")
    meta_js = ",\n".join(f"  {k}: {v!r}" if isinstance(v, str) else f"  {k}: {v}" for k, v in meta.items())
    return (
        "// 由 tools/build_readings.py 自動產生，請不要手動修改。\n"
        f"// 注音資料：全字庫（數位發展部，CNS11643中文標準交換碼全字庫網站），依「政府資料開放授權條款－第1版」使用，版本 {meta['cns']}。\n"
        "// 讀音篩選與排序參考：中華民國教育部（Ministry of Education, R.O.C.）"
        f"《國語辭典簡編本》（版本編號：{meta['concised']}）、《重編國語辭典修訂本》（版本編號：{meta['revised']}）、"
        f"《國語小字典》（版本編號：{meta['mini']}），CC BY-ND 3.0 TW。詳見 NOTICE.md。\n"
        "// 每一行是「字<tab>讀音 讀音…」，第一個讀音是預設讀音；輕聲照教育部寫法放在前面（˙ㄉㄜ）。\n"
        "\n"
        f"export const READINGS_META = Object.freeze({{\n{meta_js},\n}});\n"
        "\n"
        f"export const READINGS_TABLE = `\n{body}\n`;\n"
    )


def md_list(items, fmt) -> str:
    return "\n".join(fmt(x) for x in items) if items else "（無）"


def render_report(table, stats, checks, js_bytes, sources) -> str:
    rule_count = collections.Counter(stats["rule_of"].values())
    poly = sum(1 for rs in table.values() if len(rs) > 1)
    total_readings = sum(len(rs) for rs in table.values())
    v = stats["versions"]
    cs = stats["charset"]
    out = []
    w = out.append
    w("# 注音表建置報告\n")
    w("由 `tools/build_readings.py` 產生，請不要手動修改。規則說明見腳本開頭與 `NOTICE.md`。\n")
    w("## 來源\n")
    w("| 檔案 | sha256 |\n| --- | --- |")
    for name, digest in sources:
        w(f"| `{name}` | `{digest}` |")
    w(f"\n版本：全字庫 {v['cns']}；簡編 {v['concised']}；重編 {v['revised']}；小字典 {v['mini']}。\n")
    w("## 收字\n")
    w(f"- 教育部 4808 常用字：{cs['common']} 字")
    mism = stats["common_unicode_mismatch"]
    if mism:
        w("- 4808 表「Unicode」欄和「常用字」欄不一樣的（以「常用字」欄為準）：" + "、".join(f"{code} {ch}（Unicode 欄寫 {cp}）" for code, cp, ch in mism))
    only_moe, only_abcn = stats["abcn_a_diff"]
    if only_moe or only_abcn:
        w(f"- TW-ABCN 甲表和教育部 4808 表不一樣：4808 表是「{only_moe}」、TW-ABCN 是「{only_abcn}」（以教育部的表為準）")
    w(f"- 次常用字（TW-ABCN 乙表）：{cs['second']} 字（和常用字重複 {cs['overlap']} 字）")
    w(f"- 去掉私用區（PUA）的字：{len(cs['pua_dropped'])} 字{('：' + ''.join(cs['pua_dropped'])) if cs['pua_dropped'] else ''}")
    w(f"- 全字庫和兩本辭典都查不到注音、沒有收進表裡：{len(stats['missing'])} 字{('：' + ''.join(stats['missing'])) if stats['missing'] else ''}")
    w(f"- 表裡的字：**{len(table)}** 字（BMP 以外 {cs['non_bmp']} 字），讀音 {total_readings} 個，多音字 {poly} 字")
    covered = sum(1 for ch in stats["common"] if ch in table)
    w(f"- 4808 常用字涵蓋率：{covered}/{len(stats['common'])}（{100 * covered / len(stats['common']):.1f}%）\n")
    w("全字庫：" + "、".join([
        f"注音資料 {stats['cns_rows']} 筆",
        f"對不到 Unicode {stats['cns_unmapped']} 筆",
        f"對到私用區 {stats['cns_pua_rows']} 筆",
        f"不合法的注音 {stats['cns_invalid']} 筆",
        f"有注音的字 {stats['cns_chars']} 字",
    ]) + "。")
    for key, label in (("concised", "簡編"), ("revised", "重編")):
        d = stats[key]
        types = "、".join(f"{t or '空白'} {n}" for t, n in sorted(d["types"].items(), key=lambda x: -x[1]))
        w(f"{label}：{d['rows']} 列，單字條目 {d['chars']} 字；單字讀音的變體類型：{types}；不合法的注音 {len(d['invalid'])} 筆。")
    m = stats["mini"]
    w(f"小字典：{m['rows']} 列，釋義裡逐字標注的注音 {m['tokens']} 個（只算表裡的字，{m['chars']} 字）。\n")
    w("## 規則\n")
    common_set = set(stats["common"])
    in_common = collections.Counter(r for ch, r in stats["rule_of"].items() if ch in common_set)
    w("| 規則 | 字數 | 其中 4808 常用字 | 交集是空的 |\n| --- | ---: | ---: | ---: |")
    w(f"| a）簡編有這個字：全字庫 ∩ 簡編 | {rule_count['a']} | {in_common['a']} | {len(stats['empty']['a'])} |")
    w(f"| b）只有重編有：全字庫 ∩ 重編（變體類型空白或語音；重編只收成異體字的用正字的讀音） | {rule_count['b']} | {in_common['b']} | {len(stats['empty']['b'])} |")
    w(f"| c）兩本都沒有：照全字庫 | {rule_count['c']} | {in_common['c']} | — |\n")
    w(f"去掉的全字庫讀音：{stats['dropped_cns']} 個（照最後出貨的表算）。"
      f"簡編／重編有、但全字庫沒有而且沒有出貨的讀音：{len(stats['ref_not_shipped'])} 個"
      "（交集是空的、改用辭典第一個讀音的字有出貨，不算在這裡，列在下面兩張表）。\n")
    w("### a）交集是空的（改用簡編的第一個讀音）\n")
    w("| 字 | 全字庫 | 簡編 | 採用 |\n| --- | --- | --- | --- |")
    w(md_list(stats["empty"]["a"], lambda e: f"| {e[0]} | {' '.join(e[1]) or '（無）'} | {' '.join(e[2])} | {e[3]} |"))
    w("\n### b）交集是空的（改用重編的第一個讀音）\n")
    w("| 字 | 全字庫 | 重編 | 採用 |\n| --- | --- | --- | --- |")
    w(md_list(stats["empty"]["b"], lambda e: f"| {e[0]} | {' '.join(e[1]) or '（無）'} | {' '.join(e[2])} | {e[3]} |"))
    w(f"\n### b）重編只把這個字收成異體字（沒有注音，用正字的讀音；{len(stats['variants_used'])} 字）\n")
    w("重編裡這些字只有一列「「X」的異體字。」、沒有注音，所以用正字 X 在重編裡的讀音（變體類型空白或語音）篩選和排序。\n")
    w("| 字 | 正字 | 全字庫 | 正字的重編讀音 | 出貨 |\n| --- | --- | --- | --- | --- |")
    w(md_list(stats["variants_used"], lambda e: f"| {e[0]} | {e[1]} | {' '.join(e[2]) or '（無）'} | {' '.join(e[3]) or '（無）'} | {' '.join(table[e[0]])} |"))
    w(f"\n### c）兩本辭典都沒有、照全字庫的字（{len(stats['rule_c'])} 字）\n")
    w(md_list(stats["rule_c"], lambda e: f"- {e[0]} {' '.join(e[1])}"))
    w("\n### 簡編／重編有、但全字庫沒有而且沒有出貨的讀音\n")
    gaps = [(ch, r) for ch, r in stats["ref_not_shipped"] if ch in common_set]
    w("出貨的讀音都要在全字庫裡（規則 a／b），所以下面這些辭典讀音沒有出貨，打這些讀音會算錯；"
      "需要的話可以在設定畫面用「字=注音」指定（例如 `噢=ㄛ`）。要不要讓它們出貨，請使用者決定。\n")
    w(f"其中 4808 常用字（{len(gaps)} 個）：" + ("、".join(f"{ch} {r}" for ch, r in gaps) or "（無）") + "\n")
    w("全部：\n")
    w(md_list(stats["ref_not_shipped"], lambda e: f"- {e[0]} {e[1]}"))
    for key, label in (("concised", "簡編"), ("revised", "重編")):
        added = stats["xref_added"][key]
        w(f"\n### {label}「多音參見訊息」裡收在別的字頭底下（▲）的讀音（{len(added)} 個）\n")
        w("這些讀音這個字沒有自己的一列（例如 万 (二)ㄨㄢˋ 收在 萬），照參見訊息裡的序號算進這個字的讀音和順序。"
          "規則 a／b 只會用到簡編或重編其中一本，所以這裡列的不一定都有用到。\n")
        w(md_list(added, lambda e: f"- {e[0]} {e[1]}{f'（{e[2]}）' if e[2] else ''}"))
    w(f"\n## 預設讀音調整（{len(stats['overrides'])} 字）\n")
    w(f"小字典：釋義裡的注音以某個讀音為主（至少 {MINI_MIN_COUNT} 次，而且是原本第一個讀音的 {MINI_RATIO} 倍以上）就改成預設讀音；"
      "固定：一 ㄧ、不 ㄅㄨˋ（本調）、台 ㄊㄞˊ。括號裡是小字典的次數。\n")
    w("| 字 | 依據 | 原本 | 改成 | 小字典次數 |\n| --- | --- | --- | --- | --- |")
    w(md_list(stats["overrides"], lambda e: f"| {e[0]} | {e[1]} | {e[2]} | {e[3]} | {'、'.join(f'{r} {n}' for r, n in e[4].items())} |"))
    w("\n## 檢查\n")
    w("\n".join(f"- {'✔' if ok else '✘'} {name}" for name, ok in checks))
    w("\n## 輸出\n")
    w(f"`src/data/readings.js`：{js_bytes} bytes（{js_bytes / 1024:.1f} KiB），{len(table)} 行。")
    return "\n".join(out) + "\n"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--sources", type=Path, default=DEFAULT_SOURCES)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--report", type=Path, default=DEFAULT_REPORT)
    ap.add_argument("--common-fixture", type=Path, default=DEFAULT_COMMON_FIXTURE)
    ap.add_argument("--accept-new-sources", action="store_true", help="原始檔的 sha256 和清單不同時也繼續")
    args = ap.parse_args(argv)
    src = args.sources.expanduser().resolve()

    sources = []
    for name in FILES.values():
        path = src / name
        if not path.is_file():
            raise SystemExit(f"找不到 {path}；原始檔清單見 tools/SOURCES.md")
        digest = sha256(path)
        if digest != EXPECTED_SHA256[name]:
            msg = f"{name} 的 sha256 是 {digest}，和 tools/SOURCES.md 記錄的不同"
            if not args.accept_new_sources:
                raise SystemExit(msg + "；確認新檔案後請更新 SOURCES.md 與 EXPECTED_SHA256，或加上 --accept-new-sources")
            print("警告：" + msg, file=sys.stderr)
        sources.append((name, digest))

    table, stats = build(src)
    checks = run_checks(table, stats["common"])
    failed = [name for name, ok in checks if not ok]
    v = stats["versions"]
    meta = {
        "cns": v["cns"],
        "concised": v["concised"],
        "revised": v["revised"],
        "mini": v["mini"],
        "chars": len(table),
        "readings": sum(len(rs) for rs in table.values()),
    }
    js = render_js(table, meta)
    js_bytes = len(js.encode("utf-8"))
    report = render_report(table, stats, checks, js_bytes, sources)
    args.report.write_text(report, encoding="utf-8")
    if failed:
        print("檢查沒通過：\n  " + "\n  ".join(failed), file=sys.stderr)
        return 1
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(js, encoding="utf-8")
    args.common_fixture.parent.mkdir(parents=True, exist_ok=True)
    args.common_fixture.write_text("".join(stats["common"]) + "\n", encoding="utf-8")
    rc = collections.Counter(stats["rule_of"].values())
    print(f"{len(table)} 字、{meta['readings']} 個讀音；規則 a {rc['a']}、b {rc['b']}、c {rc['c']}；"
          f"交集是空的 a {len(stats['empty']['a'])}、b {len(stats['empty']['b'])}；預設讀音調整 {len(stats['overrides'])} 字；"
          f"{args.out.name} {js_bytes} bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
