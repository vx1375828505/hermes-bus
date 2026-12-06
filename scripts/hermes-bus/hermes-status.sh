#!/bin/bash
# Hermes 只读体检：版本 / 服务 / 健康 / 资源 / 最近错误。
# 只输出事实，不含任何凭据；不接受参数（sudoers 里按空参数放行）。
set -u

BUS_DIR=/opt/mcp-agent-group-bus

echo "== 版本 =="
git -C "$BUS_DIR" log -1 --oneline 2>/dev/null || echo "(读不到 git 信息)"

echo "== 服务 =="
for unit in mcp-agent-group-bus hermes-bus-agent trae-bus-receive hermes-bus-patrol.timer; do
    printf '%-26s %s\n' "$unit" "$(systemctl is-active "$unit" 2>/dev/null)"
done

echo "== 健康 =="
curl -s --max-time 5 http://127.0.0.1:8787/healthz || echo "(healthz 无响应)"
echo

echo "== 磁盘 =="
df -h / | tail -1

echo "== 内存 =="
free -m | head -2

echo "== 负载 =="
uptime

echo "== 最近 24h 错误（最多 10 行）=="
journalctl --since "24 hours ago" \
    -u mcp-agent-group-bus -u hermes-bus-agent -u trae-bus-receive \
    -p err --no-pager 2>/dev/null | tail -10