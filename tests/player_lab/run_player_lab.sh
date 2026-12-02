#!/usr/bin/env bash
# =============================================================================
# 播放器慢图演示 + 浏览器自测一键脚本
#
# 做的事：
#   1. 用与 Dockerfile 完全相同的入口 `python run.py` 启动原网页（Flask:8000），
#      DATA_DIR 指向独立演示目录（等价 docker compose 的 ./data 绑定挂载）；
#   2. 播种 8 张带大号序号的 PNG 并建一张补拍单（幂等）；
#   3. 启动零依赖慢图/故障代理（:8010，对 /media/frame/ 注入延迟）；
#   4. 运行 Playwright 真实 Chromium 场景：
#        A 慢代理锁步播放（镜头页 + 补拍单详情页）
#        B 等待中切格的竞态（旧图迟到不覆盖、不自行恢复）
#        C 失败停止 / 红标 / 重试恢复
#   5. 产物在 tests/player_lab/evidence/（JSON 报告 + 截图）。
#
# 正常环境（有 Node 18+ 与 Chromium 依赖）：
#   cd tests/player_lab && npm install && npx playwright install chromium
#   cd /workspace && bash tests/player_lab/run_player_lab.sh
#
# 本沙箱无 Docker 守护进程、无 root：Python 依赖在 /tmp/pylibs，
# Chromium 系统库解压在 /tmp/chromelibs、浏览器在 /tmp/fakehome/.cache，
# 脚本会自动探测并使用（可用环境变量覆盖）。
# =============================================================================
set -euo pipefail

LAB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$LAB_DIR/../.." && pwd)"

APP_PORT="${APP_PORT:-8000}"
PROXY_PORT="${PROXY_PORT:-8010}"
DATA_DIR="${PLAYER_DEMO_DATA:-/tmp/player-demo-data}"
FRAMES_DIR="${PLAYER_DEMO_FRAMES:-/tmp/player-demo-frames}"
PYLIBS="${PYLIBS:-/tmp/pylibs}"
PYTHON_BIN="${PYTHON_BIN:-python3}"
NODE_BIN="${NODE_BIN:-node}"
DELAY_MS="${DELAY_MS:-1000}"

export DATA_DIR
export HOST="${HOST:-127.0.0.1}"
export PORT="$APP_PORT"
export PYTHONPATH="$PYLIBS${PYTHONPATH:+:$PYTHONPATH}"

# --- 沙箱特有的 Chromium 库 / 缓存位置（普通环境不存在这些目录，自动跳过）---
if [ -d /tmp/chromelibs/usr/lib/x86_64-linux-gnu ]; then
  EXTRA_LIB="$(find /tmp/chromelibs -type d -name x86_64-linux-gnu 2>/dev/null | tr '\n' ':')"
  export LD_LIBRARY_PATH="${EXTRA_LIB}/tmp/chromelibs/lib/x86_64-linux-gnu:/tmp/chromelibs/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  export HOME="${PLAYER_BROWSER_HOME:-/tmp/fakehome}"
fi

APP_LOG="/tmp/player-lab-app.log"
PROXY_LOG="/tmp/player-lab-proxy.log"
APP_PID=""
PROXY_PID=""

cleanup() {
  echo; echo "[runner] 清理后台进程…"
  [ -n "$PROXY_PID" ] && kill "$PROXY_PID" 2>/dev/null || true
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

wait_http() {
  local url="$1" tries="${2:-60}"
  for _ in $(seq 1 "$tries"); do
    if curl -fsS "$url" >/dev/null 2>&1; then return 0; fi
    sleep 0.5
  done
  echo "[runner] 等待 $url 超时" >&2
  return 1
}

echo "[runner] 1/5 生成演示帧 → $FRAMES_DIR"
if [ ! -f "$FRAMES_DIR/frame-08.png" ]; then
  "$PYTHON_BIN" "$LAB_DIR/make_demo_frames.py" "$FRAMES_DIR" >/dev/null
fi

echo "[runner] 2/5 启动原网页（python run.py，端口 $APP_PORT，DATA_DIR=$DATA_DIR）"
mkdir -p "$DATA_DIR"
( cd "$ROOT_DIR" && "$PYTHON_BIN" run.py ) >"$APP_LOG" 2>&1 &
APP_PID=$!
wait_http "http://127.0.0.1:$APP_PORT/healthz" 60
curl -fsS "http://127.0.0.1:$APP_PORT/healthz"; echo

echo "[runner] 3/5 播种 8 帧 + 1 张补拍单（幂等）"
STATE_JSON="$(curl -fsS "http://127.0.0.1:$APP_PORT/api/state")"
FRAME_COUNT="$(printf '%s' "$STATE_JSON" | "$PYTHON_BIN" -c 'import json,sys; print(len(json.load(sys.stdin)["frames"]))')"
if [ "$FRAME_COUNT" -lt 8 ]; then
  UP_ARGS=()
  for f in "$FRAMES_DIR"/frame-*.png; do UP_ARGS+=(-F "images=@$f"); done
  curl -fsS -X POST "http://127.0.0.1:$APP_PORT/frames/add" "${UP_ARGS[@]}" -o /dev/null
  echo "  已上传 8 张演示帧"
fi
IDS_JSON="$(curl -fsS "http://127.0.0.1:$APP_PORT/api/state" | "$PYTHON_BIN" -c 'import json,sys; print("\n".join(f["id"] for f in json.load(sys.stdin)["frames"]))')"
ORDER_COUNT="$(curl -fsS "http://127.0.0.1:$APP_PORT/api/orders" | "$PYTHON_BIN" -c 'import json,sys; print(len(json.load(sys.stdin)["orders"]))')"
if [ "$ORDER_COUNT" -eq 0 ]; then
  IDS=($IDS_JSON)
  "$PYTHON_BIN" - "$APP_PORT" "${IDS[1]}" "${IDS[2]}" "${IDS[3]}" <<'PY'
import json, sys, urllib.request
port, a, b, c = sys.argv[1:5]
body = json.dumps({"name": "慢图演示补拍单", "frame_ids": [a, b, c]}).encode()
req = urllib.request.Request(f"http://127.0.0.1:{port}/api/orders", data=body,
                             headers={"content-type": "application/json"}, method="POST")
with urllib.request.urlopen(req) as r:
    print("  建单:", json.load(r)["order"]["id"])
PY
fi

echo "[runner] 4/5 启动慢图代理（端口 $PROXY_PORT，帧延迟 ${DELAY_MS}ms）"
"$NODE_BIN" "$LAB_DIR/slow_proxy.mjs" --upstream "http://127.0.0.1:$APP_PORT" \
  --port "$PROXY_PORT" --delay "$DELAY_MS" >"$PROXY_LOG" 2>&1 &
PROXY_PID=$!
wait_http "http://127.0.0.1:$PROXY_PORT/__demo/health" 30
curl -fsS "http://127.0.0.1:$PROXY_PORT/__demo/health"; echo

if [ ! -d "$LAB_DIR/node_modules/playwright" ]; then
  echo "[runner] 安装 Playwright npm 包（首次）…"
  ( cd "$LAB_DIR" && npm install --no-audit --no-fund )
fi

echo "[runner] 5/5 运行 Playwright 浏览器自测"
PLAYER_DIRECT_URL="http://127.0.0.1:$APP_PORT" \
PLAYER_PROXY_URL="http://127.0.0.1:$PROXY_PORT" \
  "$NODE_BIN" "$LAB_DIR/player_browser_check.mjs"
