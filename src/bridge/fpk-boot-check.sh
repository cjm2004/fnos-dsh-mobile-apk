#!/bin/bash
# 兜底：开机后若 18765 没起来，用应用中心把 DSH 手机端拉起来（正常情况飞牛会自动启动，这里只是保险）
set -u
PORT=18765
for i in $(seq 1 30); do
    if curl -fsS -m 2 "http://127.0.0.1:${PORT}/m/health" >/dev/null 2>&1; then exit 0; fi
    sleep 5
done
echo "$(date '+%F %T') 服务未就绪，尝试 appcenter-cli start dshmobile" >> /vol1/@appshare/Harness/dshapk/bridge/boot-check.log
sudo -n /usr/local/bin/appcenter-cli start dshmobile >> /vol1/@appshare/Harness/dshapk/bridge/boot-check.log 2>&1
