#!/usr/bin/env bash
# Livehitch 运维脚本。
#
# 用法：
#   bash scripts/restart-mcp.sh             # 重启 hub daemon（推荐，日常断连用这个）
#   bash scripts/restart-mcp.sh --full      # 重启 hub + stdio 进程全清理
#   bash scripts/restart-mcp.sh 9225        # 指定端口重启 hub
#   bash scripts/restart-mcp.sh --status    # 仅查看状态，不做改动
#
# 架构：端口监听由独立的 hub daemon 持有（detached，不受 MCP 客户端 kill 影响）。
# stdio MCP 进程是 client，连到 hub。日常断连 99% 是 hub 问题，重启 hub 即可。
# 注意：探测型脚本不用 set -e，否则 pgrep/lsof 无匹配时会误退出。

PORT="9223"
MODE="hub"
for arg in "$@"; do
  case "$arg" in
    --full)   MODE="full" ;;
    --status) MODE="status" ;;
    [0-9]*)   PORT="$arg" ;;
  esac
done

HERE="$(cd "$(dirname "$0")/.." && pwd)"
HUB_LOG="/tmp/livehitch-hub.log"

# ---------- 状态查看 ----------
if [ "$MODE" = "status" ]; then
  echo "== hub daemon 进程 =="
  pgrep -fl "livehitch-hub|dist/hub.js" 2>/dev/null || echo "  (无)"
  echo
  echo "== 端口 $PORT 监听 =="
  HOLD=$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null || true)
  [ -n "$HOLD" ] && echo "  监听中 (PID=$HOLD)" || echo "  未监听"
  echo
  echo "== stdio MCP 进程 =="
  pgrep -fl "dist/index.js --ws-port" 2>/dev/null || echo "  (无)"
  exit 0
fi

# ---------- 清理 ----------
if [ "$MODE" = "full" ]; then
  echo "== [full] 清理所有 stdio MCP 进程 =="
  PIDS=$(pgrep -f "dist/index.js --ws-port" 2>/dev/null || true)
  if [ -n "$PIDS" ]; then
    echo "  终止: $PIDS"
    for p in $PIDS; do kill "$p" 2>/dev/null || true; done
    sleep 1
  else
    echo "  无 stdio 进程"
  fi
fi

echo "== 清理旧 hub daemon =="
PIDS=$(pgrep -f "dist/hub.js|livehitch-hub" 2>/dev/null || true)
if [ -n "$PIDS" ]; then
  echo "  终止 hub: $PIDS"
  for p in $PIDS; do kill "$p" 2>/dev/null || true; done
  sleep 1
  REMAIN=$(pgrep -f "dist/hub.js|livehitch-hub" 2>/dev/null || true)
  if [ -n "$REMAIN" ]; then
    echo "  强杀残留: $REMAIN"
    for p in $REMAIN; do kill -9 "$p" 2>/dev/null || true; done
    sleep 1
  fi
else
  echo "  无旧 hub"
fi

echo "== 确认端口 $PORT 已释放 =="
HOLD=$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null || true)
if [ -n "$HOLD" ]; then
  echo "  端口仍被 PID=$HOLD 占用（非 hub），请手动确认"
  exit 1
fi
echo "  端口已释放"

echo "== 启动新 hub daemon（detached）=="
cd "$HERE"
nohup node packages/mcp-server/dist/hub.js "$PORT" >"$HUB_LOG" 2>&1 &
HUB_PID=$!
sleep 1.5

echo "== 验证 =="
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t >/dev/null 2>&1; then
  echo "  hub daemon 已启动 (PID=$HUB_PID)，监听 $PORT"
  echo "  扩展会自动重连（约 3s）。日志: tail -f $HUB_LOG"
  echo
  echo "  提示：stdio MCP 进程由 MCP 客户端管理，下次会话自动拉起并连到本 hub。"
else
  echo "  启动失败，日志如下："
  tail -20 "$HUB_LOG" 2>/dev/null || true
  exit 1
fi
