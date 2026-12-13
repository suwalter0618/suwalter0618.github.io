# 注音資料的原始檔

`tools/build_readings.py` 只讀下面這些原始檔，產生 `src/data/readings.js`。
原始檔**不進版控**，放在 `~/.cache/zhuyin-tools/data-sources/`（沙盒重開機後 `/tmp` 會被清掉，所以下載後先複製到這裡）。
這些都是外部下載的資料，只當資料解析（zipfile + xml），不執行裡面的任何東西。

建置腳本會比對下面的 sha256；檔案換了版本時會停下來，請確認新檔案、更新這份清單和腳本裡的 `EXPECTED_SHA256`，再重新產生。

| 檔案 | sha256 | 來源網址 | 版本／說明 |
| --- | --- | --- | --- |
| `Properties.zip` | `3d56ef14cc8099893245dac58fe4718d2fa64812b9159352a98a4588ad3efa5c` | https://www.cns11643.gov.tw/opendata/Properties.zip | 全字庫屬性資料，版本 20260805；用裡面的 `CNS_phonetic.txt`（CNS 字碼 → 注音） |
| `MapingTables.zip` | `4502fcf7b433d679dee51127298929543ec7f4aa99be93cd219df1552bc3d2bf` | https://www.cns11643.gov.tw/opendata/MapingTables.zip | 全字庫碼表，版本 20260805；用裡面的 `Unicode/CNS2UNICODE_*.txt`（CNS 字碼 → Unicode） |
| `release.txt` | `7fbda49386bf10790ab8dfda0b5df9c982482380e5dcc20d7b13b021d3988fae` | https://www.cns11643.gov.tw/opendata/release.txt | 全字庫開放資料版本說明（讀出版本號） |
| `dict_concised_2014_20260929.zip` | `5bab99dac44ad7a6ccdcf481e770e8aca05ede7445c4cc25b8199e0e5df64cf2` | https://language.moe.gov.tw/001/Upload/Files/site_content/M0001/respub/download/dict_concised_2014_20260929.zip | 《國語辭典簡編本》文字資料庫，版本編號 2014_20260929 |
| `dict_revised_2015_20260929.zip` | `65a24fff76d0fbfa078541f39761bb9f302bdf7ad6bb48be4ce1052d1b49f609` | https://language.moe.gov.tw/001/Upload/Files/site_content/M0001/respub/download/dict_revised_2015_20260929.zip | 《重編國語辭典修訂本》文字資料庫（含欄位說明），版本編號 2015_20260929 |
| `dict_mini_2019_20260929.zip` | `f83404ae6ab76c094890352eaee6703c9dad566ab529cdc6f16a72841df35232` | https://language.moe.gov.tw/001/Upload/Files/site_content/M0001/respub/download/dict_mini_2019_20260929.zip | 《國語小字典》文字資料庫，版本編號 2019_20260929；只在建置時統計讀音次數，不出貨 |
| `moe4808.ods` | `e97e29ed2aa222bbfc12c18a6d96f0270440b1d73f64366d9ad22d7fe9012408` | https://language.moe.gov.tw/uploads/files/17694982751710.ods | 「教育部4808個常用字.ods」（教育部語文成果入口網「常用字下載」頁） |
| `臺灣TW-ABCN正字甲乙丙表.xlsx` | `239a0fb2f4fa4ed176eb38c85f81df5dc3c28f15011bc0bc45564e99d3262595` | https://github.com/TraditionalChinese/TW-ABCN （分支 `常用國字標準字體表次常用國字標準字體表罕用國字標準字體表`，commit `39e40cedd439de994a0344b6ac996011b5783c24`） | 社群整理的甲乙丙表；只用「B次常用字6329」工作表選出次常用字（乙表），不出貨。這個 repo 沒有寫授權 |

教育部三本辭典的下載連結取自「教育部國語辭典公眾授權網」
（https://language.moe.gov.tw/001/Upload/Files/site_content/M0001/respub/index.html）各辭典下載頁上的相對連結 `download/<檔名>`。

另外存了一份建置不會用到的參考檔（也不進版控）：

| 檔案 | sha256 | 來源網址 | 說明 |
| --- | --- | --- | --- |
| `cns11643_license_page59.html` | `a2684a39cd9bf1dce9119177ff11a7b684b9d7b3c6d07bb9db75a6593d2b5826` | https://www.cns11643.gov.tw/pageView.jsp?ID=59 | 全字庫網站「全字庫授權」頁（和上面的檔案同一天下載）；要求加值產品註明「數位發展部，CNS11643中文標準交換碼全字庫網站，https://www.cns11643.gov.tw」 |

## 授權

- 全字庫：數位發展部，「政府資料開放授權條款－第1版」（https://data.gov.tw/license）。
  來源出處照全字庫授權頁的要求寫成「數位發展部，CNS11643中文標準交換碼全字庫網站，https://www.cns11643.gov.tw」（見 `NOTICE.md`）。
- 教育部《國語辭典簡編本》《重編國語辭典修訂本》《國語小字典》：中華民國教育部，創用CC 姓名標示-禁止改作 3.0 臺灣（CC BY-ND 3.0 TW）。
  出貨的讀音取自全字庫（少數全字庫沒有的標準讀音改用辭典的讀音，見 `tools/build_report.md`）；教育部辭典用來篩選與排序。
- 教育部 4808 常用字表、TW-ABCN 乙表：只用來決定收哪些字。

正式公開前需要公司法務／開源審查這些資料的使用方式，見 `NOTICE.md`。

## 重新產生

```sh
python3 -I tools/build_readings.py            # 讀 ~/.cache/zhuyin-tools/data-sources，寫 src/data/readings.js、tools/build_report.md、tests/fixtures/moe4808.txt
python3 -I tools/build_readings.py --sources /其他/資料夾
```
