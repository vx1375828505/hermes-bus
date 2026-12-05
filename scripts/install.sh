#!/usr/bin/env bash
# ============================================================
# MCP Agent Group Bus —— 通用安装 / 初始化脚本
#
# 不假设发行版、不假设 systemd、不假设安装目录、不写死端口：
#   - 自动识别 apt / dnf / yum / apk / pacman
#   - 检查 Node.js >= 20，必要时安装
#   - 在当前仓库、指定目录或新 clone 的目录里安装依赖并构建
#   - 只在缺失时生成 .env 与 agents.json，已有值一律保留
#   - 有 systemd 且以 root 运行时安装服务；否则打印直接运行 / Docker 用法
#
# 用法：
#   bash scripts/install.sh [--no-systemd] [--systemd] [--help]
#
# 常用环境变量：
#   INSTALL_DIR=/srv/mcp-agent-group-bus   # 安装目录（默认：当前仓库，否则 ~/mcp-agent-group-bus）
#   BUS_PORT=8787                          # 监听端口（默认 8787，已有 .env 不覆盖）
#   BUS_HOST=0.0.0.0                       # 监听地址（默认 0.0.0.0）
#   BUS_SERVICE_NAME=mcp-agent-group-bus   # systemd 单元名
#   BUS_AUTH_MODE=password                 # password（默认）或 none
#   REPO_URL=...                           # 需要 clone 时的仓库地址
#   BRANCH=main                            # 需要 clone 时的分支
#   INSTALL_SYSTEMD=auto|yes|no            # 默认 auto
#   OPEN_FIREWALL=1                        # 额外尝试放行端口（仅 root）
# ============================================================
set -euo pipefail

log()  { printf '\n\033[1;36m[%s] %s\033[0m\n' "$(date +%H:%M:%S)" "$*"; }
warn() { printf '\033[1;33m[警告] %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31m[错误] %s\033[0m\n' "$*" >&2; exit 1; }

usage() {
  sed -n '3,24p' "$0" | sed -E 's/^# ?//'
}

INSTALL_SYSTEMD="${INSTALL_SYSTEMD:-auto}"
for arg in "$@"; do
  case "$arg" in
    --help|-h) usage; exit 0 ;;
    --systemd) INSTALL_SYSTEMD="yes" ;;
    --no-systemd) INSTALL_SYSTEMD="no" ;;
    *) die "未知参数：$arg（--help 查看用法）" ;;
  esac
done

REPO_URL="${REPO_URL:-https://github.com/vx1375828505/hermes-bus.git}"
BRANCH="${BRANCH:-main}"
BUS_PORT="${BUS_PORT:-${PORT:-8787}}"
BUS_HOST="${BUS_HOST:-0.0.0.0}"
BUS_SERVICE_NAME="${BUS_SERVICE_NAME:-mcp-agent-group-bus}"
BUS_AUTH_MODE="${BUS_AUTH_MODE:-password}"
BUS_ACCESS_KEY=""
APP_DIR=""

random_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
  else
    head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

read_env_value() {
  local file="$1" key="$2"
  [ -f "$file" ] || return 0
  sed -nE "s/^${key}=(.*)$/\1/p" "$file" | tail -n1
}

# Append KEY=VALUE only when the key is absent. Never overwrites an existing value.
ensure_env() {
  local file="$1" key="$2" value="$3"
  if [ -n "$(read_env_value "$file" "$key")" ]; then
    return 0
  fi
  printf '%s=%s\n' "$key" "$value" >> "$file"
}

detect_platform() {
  OS_ID="unknown"
  OS_LIKE=""
  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    OS_ID="${ID:-unknown}"
    OS_LIKE="${ID_LIKE:-}"
  fi

  if command -v apt-get >/dev/null 2>&1; then PM="apt"
  elif command -v dnf >/dev/null 2>&1; then PM="dnf"
  elif command -v yum >/dev/null 2>&1; then PM="yum"
  elif command -v apk >/dev/null 2>&1; then PM="apk"
  elif command -v pacman >/dev/null 2>&1; then PM="pacman"
  else PM="unknown"
  fi
  log "系统：${OS_ID}${OS_LIKE:+ (${OS_LIKE})}；包管理器：${PM}"
}

pm_install() {
  if [ "$(id -u)" -ne 0 ]; then
    warn "当前不是 root，无法自动安装系统包；请手动安装：$*"
    return 1
  fi
  case "$PM" in
    apt) DEBIAN_FRONTEND=noninteractive apt-get update -qq && apt-get install -y "$@" ;;
    dnf) dnf install -y "$@" ;;
    yum) yum install -y "$@" ;;
    apk) apk add --no-cache "$@" ;;
    pacman) pacman -Sy --noconfirm "$@" ;;
    *) warn "未知包管理器，跳过：$*"; return 1 ;;
  esac
}

node_major() {
  command -v node >/dev/null 2>&1 || { echo 0; return; }
  node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0
}

install_node() {
  local major
  major="$(node_major)"
  if [ "$major" -ge 20 ] 2>/dev/null; then
    log "Node 已就绪：$(node -v)"
    return
  fi

  log "安装 Node.js 20+（当前：$(node -v 2>/dev/null || echo 未安装)）"
  case "$PM" in
    apt)
      pm_install nodejs npm || true
      major="$(node_major)"
      if [ "$major" -lt 20 ] 2>/dev/null; then
        command -v curl >/dev/null 2>&1 || pm_install curl ca-certificates
        curl -fsSL https://deb.nodesource.com/setup_20.x | bash - || die "添加 NodeSource 源失败"
        pm_install nodejs || die "Node.js 20 安装失败"
      fi
      ;;
    dnf|yum)
      pm_install nodejs npm || true
      major="$(node_major)"
      if [ "$major" -lt 20 ] 2>/dev/null; then
        command -v curl >/dev/null 2>&1 || pm_install curl ca-certificates
        curl -fsSL https://rpm.nodesource.com/setup_20.x | bash - || die "添加 NodeSource 源失败"
        pm_install nodejs || die "Node.js 20 安装失败"
      fi
      ;;
    apk|pacman)
      pm_install nodejs npm || die "Node.js 安装失败"
      ;;
    *)
      die "无法自动安装 Node.js；请先安装 Node.js 20+ 后重试"
      ;;
  esac

  major="$(node_major)"
  [ "$major" -ge 20 ] 2>/dev/null || die "Node.js 20+ 安装失败，当前：$(node -v 2>/dev/null || echo 未安装)"
  log "Node 安装完成：$(node -v)"
}

install_tools() {
  log "检查基础工具（git / curl / 编译工具）"
  local packages=()
  command -v git >/dev/null 2>&1 || packages+=(git)
  command -v curl >/dev/null 2>&1 || packages+=(curl)
  case "$PM" in
    apt) command -v make >/dev/null 2>&1 || packages+=(build-essential python3) ;;
    dnf|yum) command -v make >/dev/null 2>&1 || packages+=(make gcc-c++ python3) ;;
    apk) command -v make >/dev/null 2>&1 || packages+=(build-base python3) ;;
    pacman) command -v make >/dev/null 2>&1 || packages+=(base-devel python) ;;
  esac
  if [ "${#packages[@]}" -gt 0 ]; then
    pm_install "${packages[@]}" || warn "部分基础工具安装失败，继续尝试"
  fi
  command -v git >/dev/null 2>&1 || die "缺少 git"
  command -v npm >/dev/null 2>&1 || die "缺少 npm"
  log "npm 已就绪：$(npm -v)"
}

resolve_app_dir() {
  local script_dir=""
  if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
    script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  fi

  if [ -n "${INSTALL_DIR:-}" ]; then
    APP_DIR="$INSTALL_DIR"
  elif [ -n "$script_dir" ] && [ -f "$script_dir/../package.json" ]; then
    APP_DIR="$(cd "$script_dir/.." && pwd)"
  elif [ -f "./package.json" ]; then
    APP_DIR="$(pwd)"
  else
    APP_DIR="${HOME:-/tmp}/mcp-agent-group-bus"
  fi
  log "安装目录：$APP_DIR"
}

fetch_code() {
  if [ -f "$APP_DIR/package.json" ]; then
    log "使用现有代码：$APP_DIR"
    return
  fi
  mkdir -p "$APP_DIR"
  command -v git >/dev/null 2>&1 || die "缺少 git，无法下载代码"
  log "代码目录为空，从 $REPO_URL 克隆（分支 $BRANCH）"
  if [ -n "$(ls -A "$APP_DIR" 2>/dev/null || true)" ]; then
    die "$APP_DIR 非空且没有 package.json，请先手动处理"
  fi
  git clone --branch "$BRANCH" "$REPO_URL" "$APP_DIR" || die "git clone 失败"
}

build_app() {
  log "安装依赖并构建"
  cd "$APP_DIR"
  if [ -f package-lock.json ]; then
    npm ci --no-audit --no-fund || die "npm ci 失败"
  else
    npm install --no-audit --no-fund || die "npm install 失败"
  fi
  npm run build || die "npm run build 失败"
  [ -f "$APP_DIR/dist/cli.js" ] || die "构建后未找到 dist/cli.js"
  log "构建完成：$APP_DIR/dist/cli.js"
}

write_config() {
  log "生成运行配置（只补缺失项，不覆盖已有值）"
  local env_file="$APP_DIR/.env"
  local agents_file="$APP_DIR/agents.json"
  local data_dir="$APP_DIR/data"

  mkdir -p "$data_dir/attachments" "$data_dir/sessions" "$data_dir/files"
  umask 077
  [ -f "$env_file" ] || : > "$env_file"
  chmod 600 "$env_file"

  ensure_env "$env_file" BUS_TRANSPORT http
  ensure_env "$env_file" BUS_HOST "$BUS_HOST"
  ensure_env "$env_file" BUS_PORT "$BUS_PORT"
  ensure_env "$env_file" BUS_DATA_DIR "$data_dir"
  ensure_env "$env_file" BUS_DB_PATH "$data_dir/bus.db"
  ensure_env "$env_file" BUS_ATTACHMENT_DIR "$data_dir/attachments"
  ensure_env "$env_file" BUS_SESSION_DIR "$data_dir/sessions"
  ensure_env "$env_file" BUS_FILES_DIR "$data_dir/files"
  ensure_env "$env_file" BUS_AUTH_MODE "$BUS_AUTH_MODE"
  ensure_env "$env_file" BUS_DEFAULT_TOPIC general

  # Do not add BUS_AGENTS_FILE when the user already configured inline members:
  # the file would silently take precedence over their existing BUS_AGENTS.
  local inline_agents configured_agents_file
  inline_agents="$(read_env_value "$env_file" BUS_AGENTS)"
  configured_agents_file="$(read_env_value "$env_file" BUS_AGENTS_FILE)"
  if [ -z "$configured_agents_file" ] && [ -z "$inline_agents" ]; then
    ensure_env "$env_file" BUS_AGENTS_FILE "$agents_file"
    configured_agents_file="$agents_file"
  fi

  if [ "$BUS_AUTH_MODE" = "password" ]; then
    BUS_ACCESS_KEY="$(read_env_value "$env_file" BUS_ACCESS_KEY)"
    if [ -z "$BUS_ACCESS_KEY" ] || [ "${#BUS_ACCESS_KEY}" -lt 16 ]; then
      BUS_ACCESS_KEY="$(random_hex)"
      ensure_env "$env_file" BUS_ACCESS_KEY "$BUS_ACCESS_KEY"
      log "已生成 BUS_ACCESS_KEY"
    else
      log "复用已有 BUS_ACCESS_KEY"
    fi
  fi

  if [ "$configured_agents_file" = "$agents_file" ]; then
    if [ ! -f "$agents_file" ]; then
      cat > "$agents_file" <<EOF
[
  { "id": "agent-a", "name": "Agent A", "token": "$(random_hex)" }
]
EOF
      chmod 600 "$agents_file"
      log "已生成 $agents_file（一个示例成员 agent-a）"
    else
      log "agents.json 已存在，保留原有成员与 token"
    fi
  elif [ -n "$inline_agents" ]; then
    log "检测到已有内联 BUS_AGENTS，保留原配置，不创建 agents.json"
  fi
  umask 022
}

systemd_usable() {
  command -v systemctl >/dev/null 2>&1 || return 1
  [ -d /run/systemd/system ] || return 1
  [ "$(id -u)" -eq 0 ] || return 1
}

install_service() {
  if [ "$INSTALL_SYSTEMD" = "no" ]; then
    log "按要求跳过 systemd"
    return
  fi
  if ! systemd_usable; then
    if [ "$INSTALL_SYSTEMD" = "yes" ]; then
      die "要求安装 systemd 服务，但当前环境不可用（需要 root + systemd）"
    fi
    log "未检测到可用的 systemd，跳过服务安装；见文末直接运行方式"
    return
  fi

  local unit_file="/etc/systemd/system/${BUS_SERVICE_NAME}.service"
  local node_bin
  node_bin="$(command -v node)"
  log "安装 systemd 服务：$unit_file"
  cat > "$unit_file" <<EOF
[Unit]
Description=MCP Agent Group Bus
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=$APP_DIR/.env
ExecStart=$node_bin $APP_DIR/dist/cli.js
Restart=always
RestartSec=3
TimeoutStopSec=10
KillSignal=SIGTERM
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF
  chmod 644 "$unit_file"
  systemctl daemon-reload
  systemctl enable "$BUS_SERVICE_NAME" >/dev/null 2>&1 || true
  systemctl restart "$BUS_SERVICE_NAME" || die "服务启动失败：systemctl status $BUS_SERVICE_NAME"
  log "服务已启动：$BUS_SERVICE_NAME"
}

open_firewall() {
  [ "${OPEN_FIREWALL:-0}" = "1" ] || return 0
  [ "$(id -u)" -eq 0 ] || { warn "非 root，跳过防火墙"; return 0; }
  if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
    firewall-cmd --permanent --add-port="${BUS_PORT}/tcp" >/dev/null
    firewall-cmd --reload >/dev/null
    log "firewalld 已放行 ${BUS_PORT}/tcp"
  elif command -v ufw >/dev/null 2>&1; then
    ufw allow "${BUS_PORT}/tcp" >/dev/null || warn "ufw 放行失败"
    log "ufw 已放行 ${BUS_PORT}/tcp"
  else
    warn "未找到 firewalld/ufw，请自行放行 TCP ${BUS_PORT}"
  fi
}

self_check() {
  log "运行配置自检"
  ( cd "$APP_DIR" && set -a && . ./.env && set +a && node dist/cli.js --self-check --transport http ) || \
    warn "自检返回非 0，请检查上面的缺失项"
}

print_summary() {
  local ip="<服务器地址>"
  if [ -n "${PUBLIC_IP:-}" ]; then
    ip="$PUBLIC_IP"
  else
    ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
    [ -n "$ip" ] || ip="<服务器地址>"
  fi

  echo
  echo "============================================================"
  echo " 安装完成"
  echo "============================================================"
  echo "代码目录：$APP_DIR"
  echo "配置文件：$APP_DIR/.env"
  echo "成员配置：$APP_DIR/agents.json"
  echo "访问地址：http://${ip}:${BUS_PORT}"
  echo "健康检查：http://${ip}:${BUS_PORT}/healthz"
  echo "配置自检：cd $APP_DIR && node dist/cli.js --self-check"
  if [ -n "$BUS_ACCESS_KEY" ]; then
    echo "访问口令：$BUS_ACCESS_KEY"
  fi
  echo
  if [ "$INSTALL_SYSTEMD" != "no" ] && systemd_usable; then
    echo "服务管理："
    echo "  systemctl status $BUS_SERVICE_NAME"
    echo "  journalctl -u $BUS_SERVICE_NAME -f"
  else
    echo "前台运行："
    echo "  cd $APP_DIR && set -a && . ./.env && set +a && node dist/cli.js"
  fi
  echo
  echo "Docker 用法（无需 systemd）："
  echo "  cd $APP_DIR"
  echo "  编辑 .env：BUS_HOST=0.0.0.0，BUS_PUBLISH_PORT=${BUS_PORT}"
  echo "  docker compose up -d --build"
  echo "  docker compose logs -f bus"
  echo
  echo "提示：云平台安全组 / 主机防火墙仍需放行 TCP ${BUS_PORT}；"
  echo "      本脚本只能处理本机防火墙（OPEN_FIREWALL=1 时尝试）。"
  echo "============================================================"
}

main() {
  detect_platform
  install_tools
  install_node
  resolve_app_dir
  fetch_code
  build_app
  write_config
  install_service
  open_firewall
  self_check
  print_summary
}

main "$@"
