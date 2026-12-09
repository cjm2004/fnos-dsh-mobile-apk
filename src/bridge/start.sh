#!/bin/bash
# dsh-bridge 启动脚本：nohup 后台 + 自动重启循环 + pid 文件
# 用法: ./start.sh          后台启动（已在运行则直接报告）
#       ./start.sh --supervise   内部使用，前台守护循环
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
PIDFILE="$DIR/.bridge.pid"
LOGFILE="$DIR/bridge.log"

# --- 选一个 Node 24 —— cron 里 PATH 很短，必须显式找 ---
NODE_BIN="${NODE_BIN:-}"
if [ -z "$NODE_BIN" ]; then
  for c in /var/apps/nodejs_v24/target/bin/node /usr/local/bin/node "$(command -v node 2>/dev/null)" /usr/bin/node; do
    if [ -n "$c" ] && [ -x "$c" ]; then NODE_BIN="$c"; break; fi
  done
fi
if [ -z "$NODE_BIN" ]; then echo "错误：找不到 node，请设置 NODE_BIN=/path/to/node"; exit 1; fi

port_from_config() {
  "$NODE_BIN" -e 'const fs=require("fs");try{const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(c.port||18765))}catch(e){process.stdout.write("18765")}' "$DIR/config.json" 2>/dev/null || echo 18765
}

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null; then
  echo "dsh-bridge 已在运行 (pid $(cat "$PIDFILE"))"
  exit 0
fi

if [ "${1:-}" = "--supervise" ]; then
  echo $$ > "$PIDFILE"
  CHILD=""
  cleanup() {
    echo "[supervise] $(date '+%F %T') 收到退出信号，停止子进程" >> "$LOGFILE"
    if [ -n "$CHILD" ]; then kill "$CHILD" 2>/dev/null; fi
    rm -f "$PIDFILE"
    exit 0
  }
  trap cleanup TERM INT
  while :; do
    echo "[supervise] $(date '+%F %T') 启动 $NODE_BIN server.mjs" >> "$LOGFILE"
    "$NODE_BIN" "$DIR/server.mjs" >> "$LOGFILE" 2>&1 &
    CHILD=$!
    wait "$CHILD"
    CODE=$?
    echo "[supervise] $(date '+%F %T') server 退出 code=$CODE，3 秒后重启" >> "$LOGFILE"
    sleep 3
  done
fi

mkdir -p "$DIR"
touch "$LOGFILE"
nohup setsid bash "$DIR/start.sh" --supervise >>"$LOGFILE" 2>&1 &
disown 2>/dev/null || true

for _ in $(seq 1 60); do [ -f "$PIDFILE" ] && break; sleep 0.2; done
PID=$(cat "$PIDFILE" 2>/dev/null || echo '?')
PORT=$(port_from_config)
for _ in $(seq 1 60); do
  if curl -fsS -m 2 "http://127.0.0.1:$PORT/m/health" >/dev/null 2>&1; then break; fi
  sleep 0.25
done
echo "dsh-bridge 已启动: pid=$PID port=$PORT log=$LOGFILE"
curl -sS -m 3 "http://127.0.0.1:$PORT/m/health" || true
echo
