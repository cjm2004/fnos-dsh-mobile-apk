#!/bin/bash
# 停止 dsh-bridge
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
PIDFILE="$DIR/.bridge.pid"
STOPPED=0
if [ -f "$PIDFILE" ]; then
  PID=$(cat "$PIDFILE" 2>/dev/null || true)
  if [ -n "${PID:-}" ] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null
    for _ in $(seq 1 40); do kill -0 "$PID" 2>/dev/null || break; sleep 0.1; done
    kill -9 "$PID" 2>/dev/null || true
    echo "已停止 supervise pid=$PID"
    STOPPED=1
  fi
  rm -f "$PIDFILE"
fi
# 兜底：清掉残留的 server.mjs 子进程（只匹配本目录）
if pkill -f "$DIR/server.mjs" 2>/dev/null; then echo "已清理残留 server.mjs"; STOPPED=1; fi
if [ "$STOPPED" = "1" ]; then echo "dsh-bridge 已停止"; else echo "dsh-bridge 未在运行"; fi
exit 0
