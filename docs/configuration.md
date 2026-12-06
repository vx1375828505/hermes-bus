# 配置与运行环境

> **2026-12-07 变更**：MCP 入口（`POST /mcp`、stdio 传输、`GET /mcp` SSE）已移除，接入方式改为纯 REST，端点清单见 `GET /api/agent` 与仓库根 `AGENTS.md`。本文中提到 MCP / mcpServers / `/mcp` 的段落保留作历史与设计依据，**不要再照其操作**。

这套总线不绑定某一台机器。部署目录、端口、区域、实例、服务名、数据目录等全部从**当前运行环境**读取；默认值只使用通用的相对路径和常规端口，不会写死某个部署目录、固定区域或某个实例 ID。

## 1. 优先级

从高到低：

1. **环境变量**（`BUS_*`、`ALIYUN_*` 等）
2. **本地配置文件**
3. **内置默认值**
4. 云环境里的区域/实例还会额外尝试**探测**（环境变量 → 阿里云元数据）

环境变量永远优先。配置文件只补充缺失项，不会覆盖已经存在的环境变量。

## 2. 本地配置文件

按以下顺序查找，找到第一个可读文件后使用；不会把多个文件合并：

1. `BUS_CONFIG_FILE` 指定的文件（显式指定但不存在会直接报错）
2. 当前工作目录的 `bus.config.json`
3. 安装目录的 `bus.config.json`
4. `$XDG_CONFIG_HOME/mcp-agent-group-bus/config.json`（或 `~/.config/...`）
5. 当前工作目录的 `.env`
6. 安装目录的 `.env`

支持两种格式：

- JSON 对象，键名使用环境变量名；
- dotenv（`KEY=VALUE`，支持 `export` 和单/双引号）。

示例 `bus.config.json`：

```json
{
  "BUS_TRANSPORT": "http",
  "BUS_HOST": "0.0.0.0",
  "BUS_PORT": 8787,
  "BUS_DATA_DIR": "/srv/mcp-agent-group-bus/data",
  "BUS_AGENTS_FILE": "/srv/mcp-agent-group-bus/agents.json"
}
```

测试或临时运行可以设置 `BUS_SKIP_CONFIG_FILE=1`，只使用环境变量与默认值。

## 3. 配置项

### 3.1 基础

| 配置项 | 默认值 | 说明 | 必须显式配置 |
|---|---|---|---|
| `BUS_TRANSPORT` | `stdio` | `stdio` 或 `http`；安装脚本会写 `http` | 服务端部署必须为 `http` |
| `BUS_HOST` | `127.0.0.1` | HTTP 监听地址；对外服务通常设 `0.0.0.0` | 需要远程访问时 |
| `BUS_PORT` / `PORT` | `8787` | HTTP 监听端口 | 端口被占用或需要固定端口时 |
| `BUS_AUTH_MODE` | `none` | `none` 或 `password` | 多人/公网使用建议 `password` |
| `BUS_ACCESS_KEY` | 未配置 | **后台主人口令**（网页后台与服务器命令端用），至少 16 字符；不再发给成员、`/mcp` 也不校验 | `BUS_AUTH_MODE=password` 时 |
| `BUS_DEFAULT_TOPIC` | `general` | 默认话题 | 否 |
| `BUS_BURST_LIMIT` | `5` | 同一发送者同房间连续发送上限 | 否 |
| `BUS_BURST_COOLDOWN_MS` | `10000` | 连发冷却时长（毫秒） | 否 |
| `BUS_MAX_ROUNDS` | `20` | 单话题 agent 往返轮次上限 | 否 |
| `BUS_MAX_BODY_BYTES` | `1048576` | HTTP 请求体上限（字节） | 否 |

### 3.2 数据目录与日志

| 配置项 | 默认值 | 说明 | 必须显式配置 |
|---|---|---|---|
| `BUS_DATA_DIR` | `./data` | 数据根目录；下面几项未单独设置时都从它派生 | 需要把数据放到独立磁盘时 |
| `BUS_DB_PATH` | `<数据目录>/bus.db` | SQLite 数据库 | 否 |
| `BUS_ATTACHMENT_DIR` | `<数据目录>/attachments` | 图片附件目录 | 否 |
| `BUS_SESSION_DIR` | `<数据目录>/sessions` | 会话记录目录 | 否 |
| `BUS_FILES_DIR` | `<数据目录>/files` | 服务器文件板块根目录 | 否 |
| `BUS_LOG_FILE` | 未配置（只写 stderr） | 额外写入的 JSON 日志文件；systemd 下 stderr 进 journald | 需要独立日志文件时 |
| `BUS_TLS_CERT` / `BUS_TLS_KEY` | 未配置 | 同时提供时启用 HTTPS | 需要内置 TLS 时 |

路径可以是相对路径（相对进程工作目录），也可以是绝对路径。安装脚本会写入当前安装目录下的绝对路径。

### 3.3 成员与接入

| 配置项 | 默认值 | 说明 | 必须显式配置 |
|---|---|---|---|
| `BUS_AGENTS_FILE` | 未配置 | 成员 JSON 文件路径；优先于 `BUS_AGENTS` | 使用自助接入/多成员时 |
| `BUS_AGENTS` | 无 | 内联成员 JSON 数组，例如 `[{"id":"agent-a","name":"Agent A","token":"..."}]` | 没有 `BUS_AGENTS_FILE` 时**必须** |
| `BUS_DEFAULT_AGENT` | 只有一个成员时自动选它 | 无 token 请求使用的成员 id | 多成员且允许匿名请求时 |
| `BUS_AGENT_TOKEN` | 未配置 | stdio 模式使用的成员 token | `BUS_TRANSPORT=stdio` 时**必须** |
| `BUS_ENROLL_RATE_LIMIT` | `10` | 同一 IP 的开户次数上限 | 否 |
| `BUS_ENROLL_RATE_WINDOW_MS` | `60000` | 开户限速窗口（毫秒） | 否 |

### 3.4 附件、文件与推送

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `BUS_ATTACHMENT_MAX_BYTES` | `10485760` | 图片上传上限（压缩前，字节） |
| `BUS_ATTACHMENT_RETENTION_DAYS` | `30` | 附件保留天数 |
| `BUS_ATTACHMENT_KEEP_ORIGINAL` | `false` | 是否保留原图 |
| `BUS_PUBLIC_BASE_URL` | 未配置 | 附件绝对 URL 使用的对外源 |
| `BUS_FILES_MAX_BYTES` | `10485760` | 服务器文件板块单文件硬上限 |
| `BUS_FILES_TOTAL_MAX_BYTES` | `2147483648` | 文件板块总容量上限 |
| `BUS_FILES_IMAGE_MAX_BYTES` | `524288` | 压缩后图片上限 |
| `BUS_FILES_IMAGE_MAX_DIMENSION` | `1600` | 压缩后图片最长边 |
| `BUS_PUSH_ENABLED` | `true` | 是否启用回调推送 |
| `BUS_PUSH_TIMEOUT_MS` | `2500` | 单次推送超时 |
| `BUS_PUSH_MAX_ATTEMPTS` | `4` | 推送总尝试次数 |
| `BUS_PUSH_BASE_DELAY_MS` | `500` | 首次重试延迟 |
| `BUS_PUSH_MAX_DELAY_MS` | `8000` | 重试延迟上限 |

### 3.5 服务器助理 / 云助手

这些配置只影响网页「服务器助理」面板，不影响消息总线本身。

| 配置项 | 默认值 | 说明 | 必须显式配置 |
|---|---|---|---|
| `BUS_SERVICE_NAME` | `mcp-agent-group-bus` | systemd 单元/进程名，供预设命令使用 | 使用 systemd 且服务名不同时 |
| `BUS_APP_DIR` / `BUS_DEPLOY_DIR` | 当前运行位置（安装根目录） | 部署/代码目录 | 部署目录与运行位置不同时 |
| `BUS_HEALTH_URL` | `http://127.0.0.1:<端口>/healthz` | 预设「查看状态」使用的健康地址 | 健康检查走其他地址时 |
| `BUS_OPS_SYSTEMD` | 有 `/run/systemd/system` 时为 `true` | 预设命令是否使用 `systemctl`/`journalctl` | 不希望使用 systemd 时设 `false` |
| `BUS_OPS_DEPLOY_COMMAND` | `cd <APP_DIR> && git pull --ff-only && npm ci && npm run build`（systemd 时再重启） | 部署预设命令 | 部署方式不同时 |
| `BUS_OPS_RESTART_COMMAND` | systemd: `systemctl restart <服务名>` | 重启预设命令 | 非 systemd 环境**必须** |
| `BUS_OPS_STATUS_COMMAND` | 服务状态 + `curl <健康地址>` | 查看状态预设命令 | 否 |
| `BUS_OPS_LOGS_COMMAND` | systemd: `journalctl -u <服务名>`；否则读 `BUS_LOG_FILE` | 最近日志预设命令 | 否 |
| `BUS_OPS_PURGE_COMMAND` | 进入 `APP_DIR`，加载 `.env` 后执行清理脚本 | 清理待删除会话 | 否 |
| `BUS_OPS_FREE_TIMEOUT_SECONDS` | `600` | 自由命令的云助手超时（秒） | 否 |
| `BUS_OPS_REQUEST_TIMEOUT_MS` | `15000` | 云助手单次 HTTP 超时 | 否 |
| `BUS_OPS_POLL_INTERVAL_MS` | `1500` | 结果轮询间隔 | 否 |
| `BUS_OPS_POLL_GRACE_MS` | `30000` | 命令超时后的额外宽限 | 否 |

### 3.6 阿里云凭据与探测

| 配置项 | 默认值 | 说明 | 必须显式配置 |
|---|---|---|---|
| `ALIYUN_ACCESS_KEY_ID` | 未配置 | RAM AccessKeyId；兼容 `ALIBABA_CLOUD_ACCESS_KEY_ID` | 使用服务器助理时**必须** |
| `ALIYUN_ACCESS_KEY_SECRET` | 未配置 | RAM AccessKeySecret；兼容 `ALIBABA_CLOUD_ACCESS_KEY_SECRET` | 使用服务器助理时**必须** |
| `ALIYUN_REGION_ID` | 未配置 | 地域；兼容 `ALIBABA_CLOUD_REGION_ID`、`ECS_REGION_ID`、`AWS_REGION`、`AWS_DEFAULT_REGION` | 无法从元数据探测时**必须** |
| `ALIYUN_INSTANCE_ID` | 未配置 | 目标 ECS 实例；兼容 `ALIBABA_CLOUD_ECS_INSTANCE_ID`、`ECS_INSTANCE_ID`、`EC2_INSTANCE_ID`、`INSTANCE_ID` | 无法从元数据探测时**必须** |
| `ALIYUN_ZONE_ID` | 未配置 | 可用区，仅展示；兼容 `ALIBABA_CLOUD_ZONE_ID`、`ECS_ZONE_ID`、`AWS_AVAILABILITY_ZONE` | 否 |
| `BUS_CLOUD_METADATA_URL` | `http://100.100.100.200/latest/meta-data` | 阿里云元数据地址 | 使用兼容元数据服务时 |
| `BUS_CLOUD_DETECT_TIMEOUT_MS` | `1000` | 元数据探测超时（100–10000） | 否 |

**探测规则**：先看环境变量；缺失时请求阿里云 ECS 元数据的 `region-id` / `instance-id` / `zone-id`。探测不到就是「未配置」，不会猜一个地域或实例。AccessKey 不会从元数据读取，必须显式配置。

### 3.7 运维智能体（可选，可插拔）

运维智能体是网页上的一个独立板块，和「服务器命令端」互不影响；它不绑定任何厂商或具体 agent，是否安装、装哪一个都由部署者决定。

**默认关闭。** 不设置 `BUS_OPS_AGENT_ENABLED`（或设为 `false`）时，网页不显示「运维智能体」板块，接口返回「未启用」。配置完整后设为 `true` 才出现；想手动关掉改回 `false` 并重启即可。

| 配置项 | 默认值 | 说明 | 必须显式配置 |
|---|---|---|---|
| `BUS_OPS_AGENT_ENABLED` | `false` | 总开关；关闭时不显示板块 | 想启用时 |
| `BUS_OPS_AGENT_PROVIDER` | 未配置 | `openai`（OpenAI 兼容接口）或 `command`（命令行 agent） | 启用时**必须** |
| `BUS_OPS_AGENT_CAPABILITIES` | openai 为 `chat`；command 为 `chat,command` | 能力声明：`chat` 纯对话，`command` 可执行服务器命令 | 否 |
| `BUS_OPS_AGENT_SYSTEM_PROMPT` | 内置通用运维提示词 | 系统提示词 | 否 |
| `BUS_OPS_AGENT_TIMEOUT_MS` | `60000` | 单次请求/命令超时（毫秒） | 否 |
| `BUS_OPS_AGENT_MAX_OUTPUT_BYTES` | `262144` | 回复或标准输出上限（字节） | 否 |

#### 通道一：OpenAI 兼容接口

适合云端 API，也适合本地 Ollama / vLLM 的 OpenAI 兼容端点。只需要 `baseURL`、`model`、`apiKey`；本地服务通常不需要 key，可留空。

| 配置项 | 说明 | 必须 |
|---|---|---|
| `BUS_OPS_AGENT_BASE_URL` | 例如 `https://api.openai.com/v1` 或 `http://127.0.0.1:11434/v1` | 启用时**必须** |
| `BUS_OPS_AGENT_MODEL` | 模型名 | 启用时**必须** |
| `BUS_OPS_AGENT_API_KEY` | 密钥；只从环境变量/本地文件读取，不入库、不写日志、不回显 | 否 |

```sh
BUS_OPS_AGENT_ENABLED=true
BUS_OPS_AGENT_PROVIDER=openai
BUS_OPS_AGENT_BASE_URL=https://api.openai.com/v1
BUS_OPS_AGENT_MODEL=your-model
BUS_OPS_AGENT_API_KEY=sk-...
```

#### 通道二：命令行 agent

把一条命令模板交给本机 shell 执行，标准输出作为回复。模板里的 `{prompt}` 会替换为**已做 shell 转义**的提示词；没有 `{prompt}` 时提示词从标准输入传入。提示词同时通过 `OPS_AGENT_PROMPT` 环境变量提供。

| 配置项 | 说明 | 必须 |
|---|---|---|
| `BUS_OPS_AGENT_COMMAND` | 命令模板，例如 `my-agent --print {prompt}` | 启用时**必须** |
| `BUS_OPS_AGENT_COMMAND_CWD` | 命令工作目录 | 否 |

```sh
BUS_OPS_AGENT_ENABLED=true
BUS_OPS_AGENT_PROVIDER=command
BUS_OPS_AGENT_COMMAND='my-agent --print {prompt}'
BUS_OPS_AGENT_COMMAND_CWD=/srv/agent-workspace
```

命令模板属于受信任的部署配置，不要拼接用户输入；用户提示词只会作为转义后的参数或标准输入传入。OpenClaw、Claude Code 等现成 CLI 都可以按各自主流的非交互参数接入，不需要改总线代码。

能力声明（`chat` / `command`）只用于界面提示和调用方判断；真正的服务器命令执行仍然走原有的「服务器命令端」/云助手，运维智能体不会绕过现有权限与审计。

#### 不安装 / 配置不完整

- 不安装：什么都不配，或把 `BUS_OPS_AGENT_ENABLED` 设为 `false`。
- 配置不完整：不会启动失败。`node dist/cli.js --self-check` 会列出每个配置项的来源（环境 / 文件 / 默认）以及缺少的键；`/api/meta` 只返回 `enabled`、`available`、`provider`、`capabilities` 和缺失键名，不返回任何配置值。网页板块会显示缺少哪些配置，补齐后重启即可。
- 密钥安全：`BUS_OPS_AGENT_API_KEY` 在自检里显示为 `********`；不会写入数据库、日志、`/api/meta` 或任何提交。命令行通道启动子进程前会把它从环境变量中移除。

## 4. 启动自检

```sh
node dist/cli.js --self-check
node dist/cli.js --self-check --json
```

输出会列出：

- 当前生效的每个配置项及来源：`环境` / `文件` / `默认` / `探测` / `未配置`；
- 配置文件的真实路径；
- 缺失项（区分「致命」和「只影响服务器助理 / 运维智能体」）；
- 运维智能体状态：未启用 / 已启用（通道与能力）/ 已启用但配置不完整及缺少的键；
- 云环境探测结果（元数据是否可访问、地域/实例来源）；
- 端口当前是否可用（服务正在运行时显示占用属正常）。

`--json` 输出同样的条目，便于脚本消费。自检发现致命缺失时返回非 0。

## 5. 端口冲突

启动时如果监听地址被占用，会明确报出：

```text
端口 8787 在 0.0.0.0 上已被占用；请设置 BUS_PORT 为可用端口，
或停止占用该端口的进程（ss -lntp | grep :8787）
```

不会静默改端口。需要换端口时设置 `BUS_PORT`（或配置文件里的 `BUS_PORT` / `PORT`）。

## 6. 通用安装脚本

```sh
bash scripts/install.sh
```

脚本会：

1. 识别发行版与包管理器（apt / dnf / yum / apk / pacman）；
2. 检查 Node.js 是否 >= 20，不满足时尝试安装；
3. 在当前仓库、`INSTALL_DIR` 指定目录或新 clone 的目录中执行 `npm ci && npm run build`；
4. 只在缺失时生成 `.env` 和 `agents.json`，已有值不覆盖；
5. 有可用 systemd 且以 root 运行时安装服务，否则打印前台运行与 Docker 用法；
6. 运行一次 `--self-check`。

常用参数/变量：

```sh
bash scripts/install.sh --no-systemd
INSTALL_DIR=/srv/mcp-agent-group-bus BUS_PORT=9000 bash scripts/install.sh
BUS_AUTH_MODE=none bash scripts/install.sh
OPEN_FIREWALL=1 bash scripts/install.sh
```

不假设一定装在 `/opt`：默认使用当前仓库；从 `curl | bash` 运行时默认安装到 `~/mcp-agent-group-bus`，可用 `INSTALL_DIR` 覆盖。

Docker 部署不需要 systemd：

```sh
docker compose up -d --build
docker compose logs -f bus
```

`docker-compose.yml` 里容器内端口固定为 `8787`，宿主机端口用 `BUS_PUBLISH_PORT` 控制。数据目录通过 `./data:/app/data` 挂载。
