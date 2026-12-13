#!/usr/bin/env sh
# 在這台電腦啟動注音方塊雨：遊戲的檔案和存檔（saved-state.json）。用法：./run.sh 或 sh run.sh（或 python3 server.py）
# 再用瀏覽器打開 http://localhost:8766/（預設的 port）。
# 換 port：PORT=9000 ./run.sh（或 ./run.sh --port 9000）；其他選項見 python3 server.py --help。
# 預設只聽 127.0.0.1；在 agentbox sandbox 裡給 expose 用時才設 BIND=0.0.0.0。
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
exec python3 "$APP_DIR/server.py" "$@"
