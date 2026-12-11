#!/usr/bin/env sh
# 在本機啟動預覽伺服器（純靜態檔案）。用法：./run.sh 或 PORT=9000 ./run.sh
# 預設只聽 127.0.0.1；在 agentbox sandbox 裡給 expose 用時才設 BIND=0.0.0.0。
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
exec python3 -m http.server "${PORT:-8765}" --bind "${BIND:-127.0.0.1}" --directory "$APP_DIR"
