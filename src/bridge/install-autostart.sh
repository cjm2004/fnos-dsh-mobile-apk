#!/bin/bash
# 尝试注册开机自启（crontab @reboot）；失败则打印手动说明
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
ENTRY="@reboot /bin/bash $DIR/start.sh >> $DIR/bridge.log 2>&1"
MARK="# dsh-bridge-autostart"
echo "== 尝试 crontab @reboot 自启 =="
if command -v crontab >/dev/null 2>&1; then
  CUR=$(crontab -l 2>/dev/null || true)
  if echo "$CUR" | grep -q "$MARK"; then
    echo "已存在自启条目，跳过。当前条目："
    echo "$CUR" | grep "$MARK"
    exit 0
  fi
  if ( { echo "$CUR"; echo "$ENTRY $MARK"; } | crontab - ) 2>/dev/null; then
    echo "已写入 crontab："
    crontab -l 2>/dev/null | grep "$MARK"
    echo
    echo "注意：fnOS 上 cron 守护进程可能未启用。若无 cron，请在应用中心/控制面板的计划任务里添加："
    echo "  任务类型: 开机执行  命令: /bin/bash $DIR/start.sh"
    exit 0
  fi
  echo "写入 crontab 失败。"
else
  echo "系统没有 crontab 命令。"
fi
echo
echo "== 手动配置开机自启 =="
echo "方式 1（推荐，fnOS 控制面板）"
echo "  控制面板 → 计划任务 → 新增 → 触发方式选「开机」"
echo "  执行命令: /bin/bash $DIR/start.sh"
echo "方式 2（有 root 时用 systemd）"
echo "  /etc/systemd/system/dsh-bridge.service:"
echo "    [Unit]"
echo "    Description=DSH Mobile Bridge"
echo "    After=network.target"
echo "    [Service]"
echo "    Type=forking"
echo "    ExecStart=/bin/bash $DIR/start.sh"
echo "    ExecStop=/bin/bash $DIR/stop.sh"
echo "    Restart=always"
echo "    User=$USER"
echo "    [Install]"
echo "    WantedBy=multi-user.target"
echo "  然后: systemctl daemon-reload && systemctl enable --now dsh-bridge"
echo "方式 3（最简单，登录后手动）"
echo "  /bin/bash $DIR/start.sh"
