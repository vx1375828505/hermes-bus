#!/usr/bin/env bash
# ============================================================
# mcp-agent-group-bus 通用安装入口
#
# 面向“第一次拿到仓库的 AI 或人”：
#   ./setup.sh --check                 只读自检：当前生效配置、缺失项、下一步
#   ./setup.sh                         自检 -> 生成配置 -> 构建 -> 启动 -> 验证
#   ./setup.sh --mode process --port 18787 --data-dir /tmp/bus-data
#   ./setup.sh --stop                  停止本目录启动的实例
#
# 脚本不假设安装目录、端口或数据目录：
#   - 安装目录 = 本脚本所在目录（APP_DIR）
#   - 端口     = --port / BUS_PORT / .env 中的 BUS_PORT，默认 8787
#   - 数据目录 = --data-dir / .env 中的 BUS_DATA_DIR，默认 $APP_DIR/data
#
# 启动方式：
#   systemd  需要 root 与 systemd；非默认端口使用独立服务名，避免碰到生产单元
#   docker   需要 docker 与 compose；生成 docker-compose.override.yml 隔离容器名和端口
#   process  无 systemd / Docker 权限时的兜底；pid 与日志都在数据目录
#
# 所有真实密钥只写入本目录的 .env / agents.json（均已被 .gitignore 忽略）。
# ============================================================
set -euo pipefail

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)"
APP_DIR="$SCRIPT_DIR"
ENV_FILE="$APP_DIR/.env"
AGENTS_FILE="$APP_DIR/agents.json"
DOC_FILE="docs/install-for-ai.md"

CHECK_ONLY=0
STOP_ONLY=0
FORCE=0
MODE="auto"
PORT_ARG=""
HOST_ARG=""
PUBLISH_HOST_ARG=""
DATA_DIR_ARG=""
PUBLIC_URL_ARG=""
AUTH_ARG=""
SERVICE_NAME_ARG=""

BLOCKING=0
NEEDS_HUMAN=0

usage() {
  cat <<'EOF'
用法: ./setup.sh [选项]

  --check, --doctor       只读自检，不写文件、不启动服务
  --stop                  停止本目录对应的实例（process/Docker/systemd）
  --mode auto|systemd|docker|process
                          启动方式；默认 auto（systemd > docker > process）
  --port <1-65535>        HTTP 端口，默认取 .env 的 BUS_PORT，再默认 8787
  --host <地址>           监听地址；process 默认 127.0.0.1，systemd 默认 0.0.0.0
  --publish-host <地址>   docker 发布端口绑定地址，默认 0.0.0.0
  --data-dir <目录>       数据目录，默认 $APP_DIR/data
  --public-url <url>      对外访问源，写入 BUS_PUBLIC_BASE_URL（手机/隧道路径用）
  --auth password|none    鉴权模式，默认 password（会生成 BUS_ACCESS_KEY）
  --service-name <名字>   systemd 服务名，默认 mcp-agent-group-bus（非 8787 端口自动加后缀）
  --force                 允许覆盖指向其他目录的 systemd 单元
  -h, --help              显示本帮助

退出码: 0 可用；1 有阻塞项或启动失败；2 参数错误。
文档: docs/install-for-ai.md
EOF
}

log() { printf '%s\n' "$*"; }
section() { printf '\n== %s ==\n' "$*"; }
warn() { printf '[警告] %s\n' "$*" >&2; }
block() { printf '  [阻塞] %s\n' "$*"; BLOCKING=1; }
human() { printf '  [需要人类] %s\n' "$*"; NEEDS_HUMAN=1; }
die() { printf '[错误] %s\n' "$*" >&2; exit 1; }
need_arg() { [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 需要一个参数"; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --check|--doctor|check) CHECK_ONLY=1 ;;
    --stop) STOP_ONLY=1 ;;
    --force) FORCE=1 ;;
    --mode) need_arg "$1" "${2:-}"; MODE="$2"; shift ;;
    --mode=*) MODE="${1#*=}" ;;
    --port) need_arg "$1" "${2:-}"; PORT_ARG="$2"; shift ;;
    --port=*) PORT_ARG="${1#*=}" ;;
    --host) need_arg "$1" "${2:-}"; HOST_ARG="$2"; shift ;;
    --host=*) HOST_ARG="${1#*=}" ;;
    --publish-host) need_arg "$1" "${2:-}"; PUBLISH_HOST_ARG="$2"; shift ;;
    --publish-host=*) PUBLISH_HOST_ARG="${1#*=}" ;;
    --data-dir) need_arg "$1" "${2:-}"; DATA_DIR_ARG="$2"; shift ;;
    --data-dir=*) DATA_DIR_ARG="${1#*=}" ;;
    --public-url) need_arg "$1" "${2:-}"; PUBLIC_URL_ARG="$2"; shift ;;
    --public-url=*) PUBLIC_URL_ARG="${1#*=}" ;;
    --auth) need_arg "$1" "${2:-}"; AUTH_ARG="$2"; shift ;;
    --auth=*) AUTH_ARG="${1#*=}" ;;
    --service-name) need_arg "$1" "${2:-}"; SERVICE_NAME_ARG="$2"; shift ;;
    --service-name=*) SERVICE_NAME_ARG="${1#*=}" ;;
    -h|--help) usage; exit 0 ;;
    *) printf '[错误] 未知参数: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

case "$MODE" in auto|systemd|docker|process) ;; *) die "--mode 只能是 auto/systemd/docker/process" ;; esac
[ -z "$AUTH_ARG" ] || case "$AUTH_ARG" in password|none) ;; *) die "--auth 只能是 password/none" ;; esac

abs_path() {
  local p="$1"
  case "$p" in
    /*) ;;
    *) p="$APP_DIR/$p" ;;
  esac
  if command -v realpath >/dev/null 2>&1; then
    realpath -m -- "$p" 2>/dev/null || printf '%s' "$p"
  else
    printf '%s' "$p"
  fi
}

env_get() {
  local file="$1" key="$2"
  [ -f "$file" ] || return 0
  sed -nE "s/^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*=[[:space:]]*(.*)$/\2/p" "$file" \
    | tail -n1 \
    | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

mask() {
  local v="$1"
  if [ -n "$v" ]; then printf '已设置（%s 字符）' "${#v}"; else printf '未设置'; fi
}

random_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
  elif command -v node >/dev/null 2>&1; then
    node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))'
  else
    head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

systemd_available() {
  [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1
}

docker_available() {
  command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1
}

compose_available() {
  docker compose version >/dev/null 2>&1 || command -v docker-compose >/dev/null 2>&1
}

compose_cmd() {
  if docker compose version >/dev/null 2>&1; then
    COMPOSE=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE=(docker-compose)
  else
    return 1
  fi
}

port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -lnt 2>/dev/null | awk -v p=":$port" 'NR>1 && $4 ~ (p "$") {found=1} END {exit found ? 0 : 1}'
    return $?
  fi
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
    return $?
  fi
  if command -v node >/dev/null 2>&1; then
    node -e '
      const net = require("net");
      const s = net.connect(Number(process.argv[1]), "127.0.0.1");
      s.on("connect", () => { s.destroy(); process.exit(0); });
      s.on("error", () => process.exit(1));
      setTimeout(() => { s.destroy(); process.exit(1); }, 500);
    ' "$port"
    return $?
  fi
  return 1
}

metadata_value() {
  local path="$1"
  local base="${BUS_CLOUD_METADATA_URL:-http://100.100.100.200/latest/meta-data}"
  local value
  [ -n "${CURL_BIN:-}" ] || return 0
  value="$("$CURL_BIN" -fsS --max-time 1 "$base/$path" 2>/dev/null | tr -d '\r\n' | head -c 128 || true)"
  case "$value" in
    ""|*"<"*|*">"*|*" "*) return 0 ;;
  esac
  printf '%s' "$value"
}

# ---- 读取已有配置与运行状态 ----

ENV_EXISTS=0
[ -f "$ENV_FILE" ] && ENV_EXISTS=1
ENV_PORT=""
ENV_PUBLISH_PORT=""
ENV_HOST=""
ENV_AUTH=""
ENV_ACCESS_KEY=""
ENV_AGENTS_FILE=""
ENV_AGENTS_INLINE=""
ENV_HOST_AGENTS_FILE=""
ENV_DATA_DIR=""
ENV_HOST_DATA_DIR=""
ENV_SERVICE_NAME=""
ENV_TLS_CERT=""
if [ "$ENV_EXISTS" -eq 1 ]; then
  ENV_PORT="$(env_get "$ENV_FILE" BUS_PORT)"
  ENV_PUBLISH_PORT="$(env_get "$ENV_FILE" BUS_PUBLISH_PORT)"
  ENV_HOST="$(env_get "$ENV_FILE" BUS_HOST)"
  ENV_DATA_DIR="$(env_get "$ENV_FILE" BUS_DATA_DIR)"
  ENV_HOST_DATA_DIR="$(env_get "$ENV_FILE" BUS_HOST_DATA_DIR)"
  ENV_AUTH="$(env_get "$ENV_FILE" BUS_AUTH_MODE)"
  ENV_ACCESS_KEY="$(env_get "$ENV_FILE" BUS_ACCESS_KEY)"
  ENV_AGENTS_FILE="$(env_get "$ENV_FILE" BUS_AGENTS_FILE)"
  ENV_AGENTS_INLINE="$(env_get "$ENV_FILE" BUS_AGENTS)"
  ENV_HOST_AGENTS_FILE="$(env_get "$ENV_FILE" BUS_HOST_AGENTS_FILE)"
  ENV_SERVICE_NAME="$(env_get "$ENV_FILE" BUS_SERVICE_NAME)"
  ENV_TLS_CERT="$(env_get "$ENV_FILE" BUS_TLS_CERT)"
fi

PORT="${PORT_ARG:-${ENV_PUBLISH_PORT:-${ENV_PORT:-${BUS_PORT:-8787}}}}"
case "$PORT" in
  ''|*[!0-9]*) die "--port 必须是 1-65535 的整数" ;;
esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "--port 必须在 1-65535 之间"

if [ -n "$DATA_DIR_ARG" ]; then
  DATA_DIR="$(abs_path "$DATA_DIR_ARG")"
elif [ -n "$ENV_HOST_DATA_DIR" ]; then
  DATA_DIR="$(abs_path "$ENV_HOST_DATA_DIR")"
elif [ -n "$ENV_DATA_DIR" ]; then
  DATA_DIR="$(abs_path "$ENV_DATA_DIR")"
else
  DATA_DIR="$APP_DIR/data"
fi

AGENTS_PATH="$AGENTS_FILE"
if [ -n "$ENV_HOST_AGENTS_FILE" ]; then
  AGENTS_PATH="$(abs_path "$ENV_HOST_AGENTS_FILE")"
elif [ -n "$ENV_AGENTS_FILE" ]; then
  AGENTS_PATH="$(abs_path "$ENV_AGENTS_FILE")"
fi

SERVICE_NAME="${SERVICE_NAME_ARG:-${ENV_SERVICE_NAME:-mcp-agent-group-bus}}"
if [ -z "$SERVICE_NAME_ARG" ] && [ -z "$ENV_SERVICE_NAME" ] && [ "$PORT" != "8787" ]; then
  SERVICE_NAME="mcp-agent-group-bus-$PORT"
fi

if [ "$ENV_EXISTS" -eq 1 ]; then
  EFFECTIVE_ENV_PORT="${ENV_PUBLISH_PORT:-$ENV_PORT}"
  EFFECTIVE_ENV_DATA="${ENV_HOST_DATA_DIR:-$ENV_DATA_DIR}"
  if [ -n "$PORT_ARG" ] && [ -n "$EFFECTIVE_ENV_PORT" ] && [ "$PORT_ARG" != "$EFFECTIVE_ENV_PORT" ]; then
    die ".env 已存在且端口是 $EFFECTIVE_ENV_PORT，与 --port $PORT_ARG 不一致；请编辑 .env，或用新的 --data-dir 重新生成"
  fi
  if [ -n "$DATA_DIR_ARG" ] && [ -n "$EFFECTIVE_ENV_DATA" ] && [ "$(abs_path "$DATA_DIR_ARG")" != "$(abs_path "$EFFECTIVE_ENV_DATA")" ]; then
    die ".env 已存在且数据目录是 $EFFECTIVE_ENV_DATA，与 --data-dir 不一致；请编辑 .env"
  fi
fi
detect_running_mode() {
  if systemd_available && systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
    printf 'systemd'; return 0
  fi
  if docker_available && docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "mcp-bus-$PORT"; then
    printf 'docker'; return 0
  fi
  if [ -f "$DATA_DIR/bus.pid" ]; then
    local pid
    pid="$(cat "$DATA_DIR/bus.pid" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      printf 'process'; return 0
    fi
  fi
  return 1
}

recommend_mode() {
  if systemd_available && [ "$(id -u)" -eq 0 ]; then
    printf 'systemd'
  elif docker_available; then
    printf 'docker'
  else
    printf 'process'
  fi
}

resolve_mode() {
  if [ "$MODE" != auto ]; then
    printf '%s' "$MODE"; return
  fi
  local running
  if running="$(detect_running_mode)"; then
    printf '%s' "$running"; return
  fi
  recommend_mode
}

MODE="$(resolve_mode)"
case "$MODE" in systemd|docker|process) ;; *) die "无法解析启动方式: $MODE" ;; esac

if [ -z "$HOST_ARG" ]; then
  if [ -n "$ENV_HOST" ]; then
    HOST="$ENV_HOST"
  elif [ "$MODE" = docker ] || [ "$MODE" = systemd ]; then
    HOST="0.0.0.0"
  else
    HOST="127.0.0.1"
  fi
else
  HOST="$HOST_ARG"
fi
PUBLISH_HOST="${PUBLISH_HOST_ARG:-0.0.0.0}"

CHECK_HOST="$HOST"
case "$CHECK_HOST" in 0.0.0.0|::|"[::]") CHECK_HOST="127.0.0.1" ;; esac

NODE_BIN="$(command -v node 2>/dev/null || true)"
NPM_BIN="$(command -v npm 2>/dev/null || true)"
CURL_BIN="$(command -v curl 2>/dev/null || true)"
NODE_VER=""
NODE_MAJOR=0
if [ -n "$NODE_BIN" ]; then
  NODE_VER="$("$NODE_BIN" -v 2>/dev/null || true)"
  NODE_MAJOR="${NODE_VER#v}"
  NODE_MAJOR="${NODE_MAJOR%%.*}"
  case "$NODE_MAJOR" in ''|*[!0-9]*) NODE_MAJOR=0 ;; esac
fi

health_url() {
  local scheme="http"
  if [ -n "${ENV_TLS_CERT:-}" ] || [ -n "${BUS_TLS_CERT:-}" ]; then
    scheme="https"
  fi
  printf '%s://%s:%s/healthz' "$scheme" "$CHECK_HOST" "$PORT"
}

curl_health() {
  local url
  url="$(health_url)"
  if [ "${url#https:}" != "$url" ]; then
    "$CURL_BIN" -kfsS --max-time 3 "$url"
  else
    "$CURL_BIN" -fsS --max-time 3 "$url"
  fi
}

run_config_report() {
  [ -n "$NODE_BIN" ] && [ -f "$APP_DIR/dist/cli.js" ] || return 1
  ( cd "$APP_DIR" && "$NODE_BIN" dist/cli.js --self-check --transport http )
}

# ---- 自检（只读） ----

print_effective_config() {
  section "当前生效配置"
  if [ "$ENV_EXISTS" -eq 1 ]; then
    log "配置文件     $ENV_FILE"
    if [ -n "$ENV_PUBLISH_PORT" ] && [ "$ENV_PUBLISH_PORT" != "$ENV_PORT" ]; then
      log "传输/监听    容器内 ${ENV_PORT:-8787}，宿主发布 ${ENV_PUBLISH_PORT}，host=${ENV_HOST:-0.0.0.0}"
    else
      log "传输/监听    ${ENV_PORT:-8787} 端口，host=${ENV_HOST:-127.0.0.1}"
    fi
    log "数据目录     $DATA_DIR"
    log "成员文件     $AGENTS_PATH"
    log "鉴权模式     ${ENV_AUTH:-none}"
    log "访问口令     $(mask "$ENV_ACCESS_KEY")"
  else
    log "配置文件     尚未生成（$ENV_FILE）"
    log "计划监听     $HOST:$PORT"
    log "计划数据目录 $DATA_DIR"
    log "计划成员文件 $AGENTS_FILE"
    log "计划鉴权     ${AUTH_ARG:-password}（会生成 48 位十六进制口令）"
  fi
}

check_environment() {
  BLOCKING=0
  NEEDS_HUMAN=0

  section "环境"
  local os_name="unknown"
  if [ -f /etc/os-release ]; then
    os_name="$(. /etc/os-release 2>/dev/null; printf '%s' "${PRETTY_NAME:-${NAME:-unknown}}")"
  fi
  log "系统         $(uname -srm) / $os_name"
  log "安装目录     $APP_DIR"
  log "当前用户     $(id -un) (uid=$(id -u))"

  if [ -n "$NODE_BIN" ]; then
    log "Node.js      $NODE_VER ($NODE_BIN)"
    if [ "$NODE_MAJOR" -lt 20 ]; then
      if [ "$MODE" = docker ]; then
        warn "Node $NODE_VER 低于 20；Docker 模式在镜像内构建，不受影响"
      else
        block "Node.js 需要 >=20，当前 $NODE_VER"
      fi
    fi
  else
    if [ "$MODE" = docker ]; then
      warn "未找到 node；Docker 模式在镜像内构建，不受影响"
    else
      block "未找到 node（需要 Node.js >=20）"
    fi
  fi
  [ -n "$NPM_BIN" ] || { [ "$MODE" = docker ] || block "未找到 npm"; }
  [ -n "$CURL_BIN" ] || warn "未找到 curl；自检和文档里的验证命令需要它"
  command -v openssl >/dev/null 2>&1 || warn "未找到 openssl；会用 node 生成随机密钥"

  log "启动方式     $MODE（auto 建议：$(recommend_mode)）"
  if command -v docker >/dev/null 2>&1; then
    if docker_available; then
      log "Docker       可用（$(docker --version 2>/dev/null)）"
      compose_available && log "Compose      可用" || warn "Docker 可用但没有 compose 插件"
    else
      log "Docker       已安装但守护进程不可用（无权限或未启动）"
    fi
  else
    log "Docker       未安装"
  fi
  if systemd_available; then
    log "systemd      可用"
  else
    log "systemd      不可用（PID1 不是 systemd，或 systemctl 不存在）"
  fi

  if [ "$MODE" = systemd ]; then
    [ "$(id -u)" -eq 0 ] || block "systemd 模式需要 root（当前 uid=$(id -u)）"
    systemd_available || block "systemd 模式需要可用的 systemd"
  elif [ "$MODE" = docker ]; then
    docker_available || block "docker 模式需要可用的 Docker 守护进程"
    compose_available || block "docker 模式需要 docker compose 或 docker-compose"
  fi

  print_effective_config

  section "端口与目录"
  local pid=""
  [ -f "$DATA_DIR/bus.pid" ] && pid="$(cat "$DATA_DIR/bus.pid" 2>/dev/null || true)"
  if port_in_use "$PORT"; then
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      log "端口 $PORT     已被本实例 pid=$pid 占用"
    else
      block "端口 $PORT 已被其他进程占用；换端口：./setup.sh --port <另一个端口>"
    fi
  else
    log "端口 $PORT     可用"
  fi

  if [ -d "$DATA_DIR" ]; then
    [ -w "$DATA_DIR" ] && log "数据目录     $DATA_DIR（可写）" || block "数据目录不可写：$DATA_DIR"
  else
    local parent
    parent="$(dirname "$DATA_DIR")"
    [ -w "$parent" ] && log "数据目录     尚不存在，将创建 $DATA_DIR" || block "无法创建数据目录：$parent 不可写"
  fi
  [ -w "$APP_DIR" ] || block "安装目录不可写：$APP_DIR"

  if [ -f "$ENV_FILE" ]; then
    [ -r "$ENV_FILE" ] || block ".env 存在但不可读：$ENV_FILE"
    local mode_bits
    mode_bits="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || true)"
    [ "$mode_bits" = "600" ] || warn ".env 权限是 ${mode_bits:-未知}，建议 chmod 600"
  fi

  section "配置完整性"
  if [ "$ENV_EXISTS" -eq 0 ]; then
    log "尚未生成 .env；运行 ./setup.sh 会生成并写入本地密钥。"
  else
    if [ "${ENV_AUTH:-none}" = password ]; then
      if [ "${#ENV_ACCESS_KEY}" -lt 16 ]; then
        block "BUS_AUTH_MODE=password 但 BUS_ACCESS_KEY 缺失或不足 16 字符"
      else
        log "访问口令     已配置"
      fi
    fi
    if [ -z "$ENV_AGENTS_FILE" ] && [ -n "$ENV_AGENTS_INLINE" ]; then
      if [ -n "$NODE_BIN" ]; then
        if "$NODE_BIN" -e 'const list=JSON.parse(process.argv[1]);if(!Array.isArray(list)||!list.length)throw new Error("empty");console.log(`成员 ${list.length} 个（内联 BUS_AGENTS；自助接入不可用）`)' "$ENV_AGENTS_INLINE"; then
          true
        else
          block "BUS_AGENTS 不是合法的非空 JSON 数组"
        fi
      else
        warn "使用内联 BUS_AGENTS；没有 node，跳过 JSON 校验"
      fi
    elif [ ! -f "$AGENTS_PATH" ]; then
      block "BUS_AGENTS_FILE 指向的成员文件不存在：$AGENTS_PATH"
    else
      if [ -n "$NODE_BIN" ]; then
        if "$NODE_BIN" -e '
          const fs = require("fs");
          const list = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          if (!Array.isArray(list) || list.length === 0) throw new Error("empty");
          const ids = list.map((a) => a.id);
          const bad = list.filter((a) => !a.id || !a.name || (a.token && String(a.token).length < 16));
          console.log(`成员 ${list.length} 个：${ids.join(", ")}${bad.length ? "；有成员 id/name/token 不合法" : ""}`);
        ' "$AGENTS_PATH"; then
          true
        else
          block "成员文件不是合法的非空 JSON 数组：$AGENTS_PATH"
        fi
      else
        warn "没有 node，跳过成员文件 JSON 校验"
      fi
    fi
  fi

  section "阿里云服务器助理（可选）"
  local ak sk region instance zone v
  ak="${ALIYUN_ACCESS_KEY_ID:-$(env_get "$ENV_FILE" ALIYUN_ACCESS_KEY_ID)}"
  sk="${ALIYUN_ACCESS_KEY_SECRET:-$(env_get "$ENV_FILE" ALIYUN_ACCESS_KEY_SECRET)}"
  region="${ALIYUN_REGION_ID:-$(env_get "$ENV_FILE" ALIYUN_REGION_ID)}"
  instance="${ALIYUN_INSTANCE_ID:-$(env_get "$ENV_FILE" ALIYUN_INSTANCE_ID)}"
  zone="${ALIYUN_ZONE_ID:-$(env_get "$ENV_FILE" ALIYUN_ZONE_ID)}"
  log "ALIYUN_ACCESS_KEY_ID      $(mask "$ak")"
  log "ALIYUN_ACCESS_KEY_SECRET  $(mask "$sk")"
  log "ALIYUN_REGION_ID          ${region:-未配置}"
  log "ALIYUN_INSTANCE_ID        ${instance:-未配置}"
  log "ALIYUN_ZONE_ID            ${zone:-未配置（可选）}"

  if [ -z "$region" ] || [ -z "$instance" ]; then
    local meta_region="" meta_instance=""
    meta_region="$(metadata_value region-id)"
    meta_instance="$(metadata_value instance-id)"
    if [ -n "$meta_region" ] || [ -n "$meta_instance" ]; then
      log "ECS 元数据探测  region-id=${meta_region:-不可读} instance-id=${meta_instance:-不可读}"
      log "                 以上只是候选值；目标实例必须由人类确认，脚本不会自动写入。"
    fi
  fi

  if [ -z "$ak" ] || [ -z "$sk" ] || [ -z "$region" ] || [ -z "$instance" ]; then
    human "服务器助理面板需要阿里云 AK/SK、地域、目标实例 ID；缺失只影响运维面板，不影响聊天/MCP"
    log "                 取值与权限要求见 $DOC_FILE 第 6 节"
  else
    log "服务器助理      四项凭据齐全"
  fi
  log "注意：家用电脑或不需要远程运维时，不要配置 ALIYUN_*；该面板能对该实例执行 root 命令。"

  section "构建与已知实例"
  [ -d "$APP_DIR/node_modules" ] && log "node_modules 已存在" || log "node_modules 不存在，setup 会执行 npm ci"
  [ -f "$APP_DIR/dist/cli.js" ] && log "dist/cli.js  已存在" || log "dist/cli.js  不存在，setup 会构建"
  local running
  if running="$(detect_running_mode)"; then
    log "已有实例     $running（端口 $PORT）"
  else
    log "已有实例     未检测到"
  fi
  if [ "$MODE" = systemd ] && [ -f "/etc/systemd/system/$SERVICE_NAME.service" ]; then
    local unit_dir
    unit_dir="$(sed -nE 's/^WorkingDirectory=(.*)$/\1/p' "/etc/systemd/system/$SERVICE_NAME.service" | tail -n1)"
    if [ -n "$unit_dir" ] && [ "$unit_dir" != "$APP_DIR" ]; then
      block "已存在 $SERVICE_NAME.service，但 WorkingDirectory=$unit_dir，不是 $APP_DIR；不会覆盖（可用 --force 或换 --port/--service-name）"
    fi
  fi

  section "自检结论"
  if [ "$BLOCKING" -ne 0 ]; then
    log "结论: 有阻塞项，先处理再启动。"
  elif [ "$NEEDS_HUMAN" -ne 0 ]; then
    log "结论: 可以启动；服务器助理面板仍缺人类提供的阿里云凭据。"
  else
    log "结论: 可以直接启动。"
  fi
}

# ---- 生成配置 ----

write_env_file() {
  local auth="$1"
  local access_key="$2"
  local data_dir_value db_path attachment_dir files_dir session_dir log_file agents_value host_value port_value publish_value public_url
  local ak sk region instance zone

  if [ "$MODE" = docker ]; then
    data_dir_value="/app/data"
    db_path="/app/data/bus.db"
    attachment_dir="/app/data/attachments"
    files_dir="/app/data/files"
    session_dir="/app/data/sessions"
    log_file=""
    agents_value="/app/agents.json"
    host_value="0.0.0.0"
    port_value="8787"
    publish_value="$PORT"
  else
    data_dir_value="$DATA_DIR"
    db_path="$DATA_DIR/bus.db"
    attachment_dir="$DATA_DIR/attachments"
    files_dir="$DATA_DIR/files"
    session_dir="$DATA_DIR/sessions"
    log_file=""
    if [ "$MODE" = process ]; then
      log_file="$DATA_DIR/bus.log"
    fi
    agents_value="$AGENTS_FILE"
    host_value="$HOST"
    port_value="$PORT"
    publish_value="$PORT"
  fi

  ak="${ALIYUN_ACCESS_KEY_ID:-}"
  sk="${ALIYUN_ACCESS_KEY_SECRET:-}"
  region="${ALIYUN_REGION_ID:-}"
  instance="${ALIYUN_INSTANCE_ID:-}"
  zone="${ALIYUN_ZONE_ID:-}"

  umask 077
  {
    cat <<EOF
# 由 setup.sh 生成；含本地密钥，已被 .gitignore 忽略，不要提交。
BUS_TRANSPORT=http
BUS_HOST=$host_value
BUS_PORT=$port_value
BUS_PUBLISH_PORT=$publish_value
BUS_DATA_DIR=$data_dir_value
BUS_DB_PATH=$db_path
BUS_ATTACHMENT_DIR=$attachment_dir
BUS_FILES_DIR=$files_dir
BUS_SESSION_DIR=$session_dir
EOF
    [ -n "$log_file" ] && printf 'BUS_LOG_FILE=%s\n' "$log_file"
    cat <<EOF
BUS_DEFAULT_TOPIC=general

BUS_AUTH_MODE=$auth
BUS_ACCESS_KEY=$access_key

BUS_AGENTS_FILE=$agents_value

BUS_PUSH_ENABLED=true
BUS_ATTACHMENT_MAX_BYTES=10485760
BUS_ATTACHMENT_RETENTION_DAYS=30
BUS_FILES_MAX_BYTES=10485760
BUS_FILES_TOTAL_MAX_BYTES=2147483648
EOF
    if [ "$MODE" = docker ]; then
      printf 'BUS_HOST_DATA_DIR=%s\n' "$DATA_DIR"
      printf 'BUS_HOST_AGENTS_FILE=%s\n' "$AGENTS_FILE"
    fi
    if [ "$MODE" = systemd ]; then
      printf 'BUS_SERVICE_NAME=%s\n' "$SERVICE_NAME"
    fi
    if [ -n "$PUBLIC_URL_ARG" ]; then
      printf 'BUS_PUBLIC_BASE_URL=%s\n' "$PUBLIC_URL_ARG"
    fi

    cat <<EOF

# 阿里云服务器助理（可选）。四项齐全才生效；不需要远程运维就不要填。
# 子账号只需 ecs:RunCommand 与 ecs:DescribeInvocationResults。
EOF
    if [ -n "$ak" ]; then printf 'ALIYUN_ACCESS_KEY_ID=%s\n' "$ak"; else printf '# ALIYUN_ACCESS_KEY_ID=\n'; fi
    if [ -n "$sk" ]; then printf 'ALIYUN_ACCESS_KEY_SECRET=%s\n' "$sk"; else printf '# ALIYUN_ACCESS_KEY_SECRET=\n'; fi
    if [ -n "$region" ]; then printf 'ALIYUN_REGION_ID=%s\n' "$region"; else printf '# ALIYUN_REGION_ID=\n'; fi
    if [ -n "$instance" ]; then printf 'ALIYUN_INSTANCE_ID=%s\n' "$instance"; else printf '# ALIYUN_INSTANCE_ID=\n'; fi
    if [ -n "$zone" ]; then printf 'ALIYUN_ZONE_ID=%s\n' "$zone"; else printf '# ALIYUN_ZONE_ID=\n'; fi
  } > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  umask 022
}

write_agents_file() {
  local token="$1"
  if [ -f "$AGENTS_FILE" ]; then
    log "成员文件已存在，保留：$AGENTS_FILE"
    return
  fi
  umask 077
  cat > "$AGENTS_FILE" <<EOF
[
  { "id": "assistant", "name": "Assistant", "token": "$token" }
]
EOF
  chmod 600 "$AGENTS_FILE"
  umask 022
  log "已生成成员文件：$AGENTS_FILE（1 个成员 assistant）"
}

write_docker_override() {
  mkdir -p "$APP_DIR/certs"
  cat > "$APP_DIR/docker-compose.override.yml" <<EOF
# 由 setup.sh 生成；用于隔离容器名、端口和数据目录。已在 .gitignore 中。
services:
  bus:
    container_name: mcp-bus-$PORT
    ports:
      - "$PUBLISH_HOST:$PORT:8787"
    volumes:
      - "$DATA_DIR:/app/data"
      - "$AGENTS_FILE:/app/agents.json"
      - "$APP_DIR/certs:/app/certs:ro"
EOF
  log "已生成 docker-compose.override.yml（容器 mcp-bus-$PORT，端口 $PORT）"
}

generate_config() {
  section "生成配置"
  local auth="${AUTH_ARG:-${ENV_AUTH:-password}}"
  local access_key=""
  if [ "$auth" = password ]; then
    access_key="${BUS_ACCESS_KEY:-$ENV_ACCESS_KEY}"
    if [ "${#access_key}" -lt 16 ]; then
      access_key="$(random_hex)"
      log "已生成 BUS_ACCESS_KEY（48 位十六进制），只写入 .env"
    else
      log "复用已有 BUS_ACCESS_KEY"
    fi
  fi

  local agent_token
  agent_token="$(random_hex)"
  write_agents_file "$agent_token"
  write_env_file "$auth" "$access_key"
  log "已生成 $ENV_FILE（chmod 600）"

  mkdir -p "$DATA_DIR/attachments" "$DATA_DIR/files" "$DATA_DIR/sessions"
  log "已创建数据目录：$DATA_DIR"
  if [ "$MODE" = docker ]; then
    write_docker_override
  fi
}

ensure_dirs() {
  mkdir -p "$DATA_DIR/attachments" "$DATA_DIR/files" "$DATA_DIR/sessions"
}

# ---- 构建 ----

build_app() {
  section "构建"
  [ -n "$NODE_BIN" ] || die "未找到 node，无法构建"
  [ -n "$NPM_BIN" ] || die "未找到 npm，无法构建"
  cd "$APP_DIR"
  if [ ! -d node_modules ]; then
    log "执行 npm ci（首次安装依赖）"
    "$NPM_BIN" ci --no-audit --no-fund
  else
    log "依赖已存在，跳过 npm ci"
  fi
  log "执行 npm run build"
  "$NPM_BIN" run build
  [ -f "$APP_DIR/dist/cli.js" ] || die "构建后没有 dist/cli.js"
  log "构建完成：dist/cli.js"
}

# ---- 启动 ----

start_systemd() {
  section "启动（systemd）"
  [ "$(id -u)" -eq 0 ] || die "systemd 模式需要 root；或改用 --mode process"
  systemd_available || die "当前环境没有可用的 systemd；或改用 --mode process"
  local unit_file="/etc/systemd/system/$SERVICE_NAME.service"
  if [ -f "$unit_file" ]; then
    local existing_dir
    existing_dir="$(sed -nE 's/^WorkingDirectory=(.*)$/\1/p' "$unit_file" | tail -n1)"
    if [ -n "$existing_dir" ] && [ "$existing_dir" != "$APP_DIR" ] && [ "$FORCE" -ne 1 ]; then
      die "$unit_file 指向 $existing_dir，不是 $APP_DIR；拒绝覆盖（需要时加 --force）"
    fi
  fi
  [ -n "$NODE_BIN" ] || die "未找到 node"
  cat > "$unit_file" <<EOF
[Unit]
Description=MCP Agent Group Bus ($PORT)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN $APP_DIR/dist/cli.js --transport http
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
  systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || true
  systemctl restart "$SERVICE_NAME"
  log "服务已启动：$SERVICE_NAME"
}

start_docker() {
  section "启动（Docker）"
  docker_available || die "Docker 守护进程不可用；检查 docker 权限或改用 --mode process"
  compose_cmd || die "缺少 docker compose / docker-compose"
  [ -f "$APP_DIR/docker-compose.override.yml" ] || write_docker_override
  cd "$APP_DIR"
  log "docker compose up -d --build（项目 mcp-agent-group-bus-$PORT）"
  "${COMPOSE[@]}" -p "mcp-agent-group-bus-$PORT" \
    -f docker-compose.yml -f docker-compose.override.yml \
    up -d --build
  log "容器已启动：mcp-bus-$PORT"
}

start_process() {
  section "启动（process）"
  [ -n "$NODE_BIN" ] || die "未找到 node"
  ensure_dirs
  local pidfile="$DATA_DIR/bus.pid" logfile="$DATA_DIR/bus.log"
  if [ -f "$pidfile" ]; then
    local old_pid
    old_pid="$(cat "$pidfile" 2>/dev/null || true)"
    if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
      if curl_health >/dev/null 2>&1; then
        log "实例已在运行 pid=$old_pid；跳过启动"
        return
      fi
      warn "pid=$old_pid 还在但健康检查不通，重启它"
      kill "$old_pid" 2>/dev/null || true
      sleep 1
      kill -9 "$old_pid" 2>/dev/null || true
    fi
    rm -f "$pidfile"
  fi
  if port_in_use "$PORT"; then
    die "端口 $PORT 已被其他进程占用；换端口：--port <另一个端口>"
  fi
  local stderr_log="$DATA_DIR/bus.stderr.log"
  (
    cd "$APP_DIR"
    set -a
    # shellcheck disable=SC1090
    . "$ENV_FILE"
    set +a
    if command -v setsid >/dev/null 2>&1; then
      # 新会话启动，关闭终端或父进程退出后仍然存活；内层 shell 先写 pid 再 exec。
      setsid bash -c 'echo $$ > "$1"; exec "$2" "$3" --transport http' \
        _ "$pidfile" "$NODE_BIN" "$APP_DIR/dist/cli.js" \
        >>"$stderr_log" 2>&1 < /dev/null &
    else
      nohup "$NODE_BIN" "$APP_DIR/dist/cli.js" --transport http \
        >>"$stderr_log" 2>&1 < /dev/null &
      echo $! >"$pidfile"
    fi
  )
  local i
  for i in $(seq 1 10); do
    [ -s "$pidfile" ] && break
    sleep 0.2
  done
  [ -s "$pidfile" ] || die "启动后没有生成 pid 文件：$pidfile"
  log "进程已启动：pid=$(cat "$pidfile")，日志 $logfile，stderr $stderr_log"
}

wait_for_health() {
  [ -n "$CURL_BIN" ] || return 0
  local i
  for i in $(seq 1 30); do
    if curl_health >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

verify_instance() {
  section "验证"
  if ! wait_for_health; then
    warn "健康检查未通过：$(health_url)"
    if [ "$MODE" = process ]; then
      log "最近日志："
      [ -f "$DATA_DIR/bus.stderr.log" ] && tail -n 40 "$DATA_DIR/bus.stderr.log" || true
      [ -f "$DATA_DIR/bus.log" ] && tail -n 40 "$DATA_DIR/bus.log" || true
    elif [ "$MODE" = systemd ]; then
      journalctl -u "$SERVICE_NAME" -n 40 --no-pager || true
    elif [ "$MODE" = docker ]; then
      docker logs --tail 40 "mcp-bus-$PORT" 2>&1 || true
    fi
    die "实例没有通过 /healthz"
  fi
  log "healthz      $(curl_health)"

  if [ "$MODE" = docker ]; then
    if docker exec "mcp-bus-$PORT" node dist/cli.js --self-check --transport http >/dev/null 2>&1; then
      log "容器内自检   通过"
    else
      warn "容器内配置自检未通过；执行 docker exec mcp-bus-$PORT node dist/cli.js --self-check 查看"
    fi
  fi

  local base_scheme="http" base
  if [ -n "${ENV_TLS_CERT:-}" ]; then base_scheme="https"; fi
  base="$base_scheme://$CHECK_HOST:$PORT"

  if [ -n "$CURL_BIN" ]; then
    local meta web_code
    meta="$("$CURL_BIN" -fsS --max-time 3 "$base/api/meta" 2>/dev/null || true)"
    if [ -n "$meta" ] && [ -n "$NODE_BIN" ]; then
      printf '%s' "$meta" | "$NODE_BIN" -e '
        let raw = "";
        process.stdin.on("data", (c) => (raw += c));
        process.stdin.on("end", () => {
          try {
            const m = JSON.parse(raw);
            console.log(`鉴权模式     ${m.auth_mode}`);
            console.log(`自助接入     ${m.enrollment?.enabled ? "已启用" : "未启用"}`);
            console.log(`默认话题     ${m.default_topic}`);
          } catch { console.log("api/meta     返回非 JSON"); }
        });
      '
    else
      warn "/api/meta 不可读"
    fi
    web_code="$("$CURL_BIN" -sS -o /dev/null -w '%{http_code}' --max-time 3 "$base/" 2>/dev/null || true)"
    log "网页首页     HTTP ${web_code:-未知}（$base/）"

    local token access auth
    token=""
    if [ -n "$NODE_BIN" ] && [ -f "$AGENTS_PATH" ]; then
      token="$("$NODE_BIN" -e '
        const fs = require("fs");
        const list = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const a = list.find((x) => typeof x.token === "string" && x.token.length >= 16);
        process.stdout.write(a ? a.token : "");
      ' "$AGENTS_PATH" 2>/dev/null || true)"
    fi
    auth="$(env_get "$ENV_FILE" BUS_AUTH_MODE)"
    access="$(env_get "$ENV_FILE" BUS_ACCESS_KEY)"
    if [ -n "$token" ]; then
      local init_body init_out
      init_body='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"setup-verify","version":"0"}}}'
      if [ "$auth" = password ]; then
        init_out="$("$CURL_BIN" -ksS --max-time 5 -X POST "$base/mcp" \
          -H "Authorization: Bearer $token" \
          -H "X-Bus-Access-Key: $access" \
          -H 'Content-Type: application/json' \
          -H 'Accept: application/json, text/event-stream' \
          -d "$init_body" 2>/dev/null || true)"
      else
        init_out="$("$CURL_BIN" -ksS --max-time 5 -X POST "$base/mcp" \
          -H "Authorization: Bearer $token" \
          -H 'Content-Type: application/json' \
          -H 'Accept: application/json, text/event-stream' \
          -d "$init_body" 2>/dev/null || true)"
      fi
      case "$init_out" in
        *'"result"'*) log "MCP initialize 通过（成员 token 可用）" ;;
        *) warn "MCP initialize 未返回 result：$(printf '%s' "$init_out" | head -c 300)" ;;
      esac
    else
      warn "成员文件里没有可用 token，跳过 MCP initialize"
    fi
  fi
}

stop_instance() {
  section "停止"
  local running
  if ! running="$(detect_running_mode)"; then
    log "没有检测到本目录启动的实例（端口 $PORT）"
    return
  fi
  case "$running" in
    process)
      local pid
      pid="$(cat "$DATA_DIR/bus.pid" 2>/dev/null || true)"
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null || true
        local i
        for i in $(seq 1 10); do
          kill -0 "$pid" 2>/dev/null || break
          sleep 1
        done
        kill -9 "$pid" 2>/dev/null || true
      fi
      rm -f "$DATA_DIR/bus.pid"
      log "进程已停止"
      ;;
    docker)
      compose_cmd || die "缺少 docker compose"
      cd "$APP_DIR"
      "${COMPOSE[@]}" -p "mcp-agent-group-bus-$PORT" \
        -f docker-compose.yml -f docker-compose.override.yml down
      log "容器已停止（数据目录保留）"
      ;;
    systemd)
      [ "$(id -u)" -eq 0 ] || die "停止 systemd 服务需要 root"
      systemctl stop "$SERVICE_NAME"
      log "服务已停止：$SERVICE_NAME"
      ;;
  esac
}

# ---- 主流程 ----

if [ "$STOP_ONLY" -eq 1 ]; then
  stop_instance
  exit 0
fi

if [ "$CHECK_ONLY" -eq 1 ]; then
  check_environment
  if [ "$MODE" = docker ] && [ "$ENV_EXISTS" -eq 1 ]; then
    log ""
    log "Docker 模式的业务路径是容器内路径（/app/...），宿主机上的 --self-check 不适用。"
    log "容器运行后可用：docker exec mcp-bus-$PORT node dist/cli.js --self-check"
  elif [ -f "$APP_DIR/dist/cli.js" ] && [ -f "$ENV_FILE" ]; then
    section "应用配置自检"
    run_config_report || { warn "应用配置自检未通过（见上方）；先处理缺失项"; BLOCKING=1; }
  else
    log ""
    log "提示：完整配置自检需要先生成 .env 并构建；运行 ./setup.sh 后会自动输出。"
  fi
  if [ "$BLOCKING" -ne 0 ]; then
    log ""
    log "下一步：处理上面的 [阻塞] 项后重跑 ./setup.sh --check"
    exit 1
  fi
  log ""
  log "下一步：./setup.sh --mode $MODE --port $PORT"
  exit 0
fi

check_environment
if [ "$BLOCKING" -ne 0 ]; then
  log ""
  log "存在阻塞项，已停止。处理后再运行 ./setup.sh。"
  exit 1
fi

[ -f "$ENV_FILE" ] || generate_config
ensure_dirs

build_app

if [ "$MODE" = docker ]; then
  section "应用配置自检"
  log "Docker 模式：跳过宿主机路径自检（配置里的 /app/... 只在容器内有效）；启动后在容器内验证。"
else
  section "应用配置自检"
  run_config_report || die "应用配置自检未通过；修正 .env 后重跑"
fi

section "启动"
case "$MODE" in
  systemd) start_systemd ;;
  docker) start_docker ;;
  process) start_process ;;
esac

verify_instance

section "完成"
BASE_URL="http://$CHECK_HOST:$PORT"
if [ -n "${ENV_TLS_CERT:-}" ]; then BASE_URL="https://$CHECK_HOST:$PORT"; fi
log "模式         $MODE"
log "本机地址     $BASE_URL/"
log "健康检查     $BASE_URL/healthz"
log "MCP 地址     $BASE_URL/mcp"
log "配置文件     $ENV_FILE（600，含访问口令与成员 token）"
log "成员文件     $AGENTS_PATH"
log "数据目录     $DATA_DIR"
if [ "$MODE" = process ]; then
  log "日志         $DATA_DIR/bus.log"
  log "停止         ./setup.sh --stop"
elif [ "$MODE" = systemd ]; then
  log "日志         journalctl -u $SERVICE_NAME -f"
  log "停止         ./setup.sh --stop"
else
  log "日志         docker logs -f mcp-bus-$PORT"
  log "停止         ./setup.sh --stop"
fi
if [ "$NEEDS_HUMAN" -ne 0 ]; then
  log ""
  log "服务器助理面板仍缺阿里云凭据（不影响聊天）；按 $DOC_FILE 第 6 节让人类提供。"
fi
log ""
log "交付说明：$APP_DIR/$DOC_FILE"
