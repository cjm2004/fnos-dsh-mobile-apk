#!/bin/bash
# dsh-bridge 状态
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
PIDFILE="$DIR/.bridge.pid"
NODE_BIN="${NODE_BIN:-}"
if [ -z "$NODE_BIN" ]; then
  for c in /var/apps/nodejs_v24/target/bin/node "$(command -v node 2>/dev/null)" /usr/bin/node; do
    if [ -n "$c" ] && [ -x "$c" ]; then NODE_BIN="$c"; break; fi
  done
fi
PORT=$("$NODE_BIN" -e 'const fs=require("fs");try{const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(c.port||18765))}catch(e){process.stdout.write("18765")}' "$DIR/config.json" 2>/dev/null || echo 18765)
TOKEN=$("$NODE_BIN" -e 'const fs=require("fs");try{const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(c.token||""))}catch(e){}' "$DIR/config.json" 2>/dev/null || true)
echo "== dsh-bridge 状态 =="
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null; then
  PID=$(cat "$PIDFILE")
  echo "进程: 运行中 (supervise pid=$PID)"
  echo "运行时长: $(ps -o etime= -p "$PID" 2>/dev/null | tr -d ' ')"
else
  echo "进程: 未运行"
fi
echo "端口: $PORT"
echo "token: $TOKEN"
echo "健康检查:"
curl -sS -m 3 "http://127.0.0.1:$PORT/m/health" || echo "  (无法连接)"
echo
echo "最近日志:"
tail -n 8 "$DIR/bridge.log" 2>/dev/null || echo "  (无日志)"
