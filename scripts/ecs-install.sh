#!/usr/bin/env bash
# 兼容入口：旧文档里的 ecs-install.sh 现在转发到通用安装脚本。
# 不再假设 /opt、8787、dnf 或 systemd；用法见 scripts/install.sh --help。
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec bash "$SCRIPT_DIR/install.sh" "$@"
