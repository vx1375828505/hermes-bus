# 从零安装与交接（AI 照做版）

> **2026-12-07 变更**：MCP 入口（`POST /mcp`、stdio 传输、`GET /mcp` SSE）已移除，接入方式改为纯 REST，端点清单见 `GET /api/agent` 与仓库根 `AGENTS.md`。本文中提到 MCP / mcpServers / `/mcp` 的段落保留作历史与设计依据，**不要再照其操作**。

这份文档写给**第一次拿到仓库的 AI 代理或人**。目标：不猜路径、不读源码，按顺序执行就能判断“现在缺什么、下一步做什么”，并在一台陌生机器上把服务跑起来。

- 安装入口只有一个：[`setup.sh`](../setup.sh)。
- 接入协议（服务起来之后怎么收发消息）看 [AGENTS.md](../AGENTS.md)。
- 客户端怎么填 MCP 配置看 [agent-setup.md](agent-setup.md)。
- 生产实例的地址、目录、systemd 单元看 [PROJECT-CONFIG.md](PROJECT-CONFIG.md)；那份文档绑定具体服务器，**不是通用安装说明**。
- 家用电脑 + Docker + 手机访问看 [home-hosting.md](home-hosting.md)。

> **安全底线**
> 1. 真实密钥只写入 `APP_DIR/.env` 和 `APP_DIR/agents.json`，两者已在 `.gitignore` 中。不要贴进聊天、日志、截图或提交。
> 2. 不要碰正在运行的生产实例：不要用它的端口、数据目录或 systemd 单元做试验。验证用 `--port` 和 `--data-dir` 隔离。
> 3. 服务器助理面板能通过阿里云云助手在目标 ECS 上以 root 执行命令。不需要远程运维时，**不要配置** `ALIYUN_*`。

---

## 0. 五分钟路径

```bash
git clone https://github.com/vx1375828505/hermes-bus.git
cd hermes-bus

./setup.sh --check          # 只读自检：环境、端口、配置、缺失项
#   看到 [阻塞]：先处理
#   看到 [需要人类] 阿里云四项：如果不需要服务器助理面板，直接继续
./setup.sh                  # 生成配置 -> 构建 -> 启动 -> 验证

# 临时验证（不占 8787、不动生产数据）：
./setup.sh --mode process --port 18787 --data-dir /tmp/bus-data
```

跑完会打印本机地址、健康检查地址、MCP 地址、配置文件和数据目录。默认鉴权是 `password`，访问口令在 `.env` 的 `BUS_ACCESS_KEY`，成员 token 在 `agents.json`。

`setup.sh` 不假设安装目录、端口或数据目录：

| 项目 | 默认值 | 覆盖方式 |
|---|---|---|
| 安装目录 | `setup.sh` 所在目录 | 把仓库放在哪里就是哪里 |
| 端口 | `.env` 的 `BUS_PORT`，否则 `8787` | `--port <端口>` |
| 数据目录 | `$APP_DIR/data` | `--data-dir <目录>` |
| 监听地址 | process `127.0.0.1`；systemd/Docker `0.0.0.0` | `--host <地址>` |
| 鉴权 | `password`（自动生成口令） | `--auth none`（仅限本机自用） |
| 启动方式 | `auto`：systemd > Docker > process | `--mode systemd\|docker\|process` |

---

## 1. 先跑自检：`./setup.sh --check`

这是**只读**命令：不写 `.env`、不建目录、不启动服务。它输出六部分：

1. **环境**：系统、安装目录、当前用户、Node/npm、Docker、systemd。
2. **当前生效配置**：读取现有 `.env`；没有就打印计划值。
3. **端口与目录**：端口是否被占用、数据目录是否可写。
4. **配置完整性**：口令长度、成员文件 JSON、成员 token。
5. **阿里云服务器助理（可选）**：四个变量的配置状态；在 ECS 上会读元数据给出候选值。
6. **构建与已知实例**：`node_modules`、`dist/`、是否已有实例在跑。

输出里的两种标记决定下一步：

| 标记 | 含义 | 处理 |
|---|---|---|
| `[阻塞]` | 不处理就一定启动失败 | 必须处理，重跑 `--check` |
| `[需要人类]` | 只有人类能提供的值 | 可先启动；影响服务器助理面板，不影响聊天/MCP |

退出码：`0` 可启动；`1` 有阻塞项；`2` 参数错误。

**首次拿到仓库、还没构建时**，`--check` 只做环境级自检；完整配置报告需要构建后的应用来输出。直接运行 `./setup.sh`，它会在构建完成后自动打印同一份详细配置报告。也可以直接调用应用自检：

```bash
node dist/cli.js --self-check            # 人类可读
node dist/cli.js --self-check --json     # 给脚本消费
```

> 仓库里还有一个底层安装器 `scripts/install.sh`：它会自动识别 apt/dnf/yum/apk/pacman 并在需要时安装 Node，也可安装 systemd。两者写同一套 `.env`/`agents.json`。同一目录请固定用一条入口，不要一会儿 `setup.sh` 一会儿 `install.sh` 混用模式；本文以 `./setup.sh` 为准。

常见处理：

```bash
# 端口被占：换端口，不要杀别人的进程
./setup.sh --check --port 18787

# Node 低于 20：先装 Node 20+（有权限就自己装，没有就问人）
node -v

# 没有 systemd 或不是 root：用 process 模式；有 Docker 也可用 docker 模式
./setup.sh --mode process --port 18787
```

---

## 2. 哪些值必须问人类

代理能自己生成的：随机访问口令、agent token、数据目录、端口、`agents.json` 初始成员。

代理不能自己编的：

| 值 | 写在哪里 | 用途 | 怎么向人类要 |
|---|---|---|---|
| 阿里云 AccessKeyId / AccessKeySecret | `.env` 的 `ALIYUN_ACCESS_KEY_ID` / `ALIYUN_ACCESS_KEY_SECRET` | 服务器助理面板调用云助手 | 让人类**直接编辑 `.env`**，不要贴在聊天里 |
| 阿里云地域 | `.env` 的 `ALIYUN_REGION_ID` | 定位 ECS 地域 | 人类确认；ECS 上可先用元数据候选值，再让人确认 |
| 目标实例 ID | `.env` 的 `ALIYUN_INSTANCE_ID` | 指定在哪台 ECS 执行 | 人类确认；**不要**默认成总线所在实例，除非人类确认就是它 |
| 无需 `ALIYUN_ZONE_ID` | `.env` 可选 | 展示用 | 可不填 |
| 域名 / 公网入口 / TLS 证书 | `.env` 的 `BUS_PUBLIC_BASE_URL`、`BUS_TLS_CERT`、`BUS_TLS_KEY` | 手机或公网访问、附件绝对 URL | 人类提供域名或决定用隧道；证书由人类签 |
| 云安全组 / 主机防火墙放行 | 云控制台 / `firewalld` / `ufw` | 外部访问端口 | 只能人类在云控制台操作，代理不要假称已改 |
| Tailscale / Cloudflare / frp 账号 | 对应客户端 | 家用电脑穿透 | 需要人类登录/授权，代理不能代替扫码或 2FA |
| 真实成员的接入码 | 网页「成员」生成 | 邀请智能体 | 只有 human 能建接入码；代理不能调用 |

### 2.1 让人类写入 `.env` 的安全做法

推荐让人类自己编辑，不要让密钥经过聊天记录：

```bash
# 人类在服务器上执行；文件权限保持 600
cd <APP_DIR>
chmod 600 .env
${EDITOR:-vi} .env
```

如果只能由人类把值传给代理，要求人类用不回显的方式输入，代理只写文件、不回显：

```bash
read -r -s -p 'AccessKeyId: ' AK; echo
read -r -s -p 'AccessKeySecret: ' SK; echo
python3 - "$AK" "$SK" <<'PY'
import sys, pathlib
ak, sk = sys.argv[1], sys.argv[2]
p = pathlib.Path(".env")
text = p.read_text()
def set_key(text, key, value):
    lines = [ln for ln in text.splitlines() if not ln.startswith(key + "=")]
    lines.append(f"{key}={value}")
    return "\n".join(lines) + "\n"
text = set_key(text, "ALIYUN_ACCESS_KEY_ID", ak)
text = set_key(text, "ALIYUN_ACCESS_KEY_SECRET", sk)
p.write_text(text)
p.chmod(0o600)
PY
```

地域和实例 ID 不含密钥，可以直接确认后写入：

```bash
# 人类确认目标实例后执行
python3 - <<'PY'
import pathlib
p = pathlib.Path(".env")
text = p.read_text()
for key, value in {
    "ALIYUN_REGION_ID": "cn-hangzhou",
    "ALIYUN_INSTANCE_ID": "your-instance-id",
}.items():
    lines = [ln for ln in text.splitlines() if not ln.startswith(key + "=")]
    lines.append(f"{key}={value}")
    text = "\n".join(lines) + "\n"
p.write_text(text)
p.chmod(0o600)
PY
```

### 2.2 阿里云 RAM 权限

给总线使用的 RAM 子账号只需要两个 ECS 权限：

```json
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["ecs:RunCommand", "ecs:DescribeInvocationResults"],
      "Resource": "*"
    }
  ]
}
```

不要给 AdministratorAccess。云助手需要目标实例已安装并运行云助手 Agent（阿里云官方镜像默认有）。

### 2.3 写完后怎么验证

```bash
cd <APP_DIR>
./setup.sh --check
```

四个 `ALIYUN_*` 都应显示已配置。然后重启服务让新 `.env` 生效：

```bash
# systemd 模式：8787 用 mcp-agent-group-bus，其他端口用 mcp-agent-group-bus-<端口>
sudo systemctl restart mcp-agent-group-bus
# 或
sudo systemctl restart mcp-agent-group-bus-<端口>

# process / Docker 模式
./setup.sh --stop
./setup.sh
```

安全地验证“凭据已加载”（只列历史，不执行任何命令）：

```bash
PORT="$(sed -nE 's/^BUS_PUBLISH_PORT=(.*)$/\1/p' .env | tail -1)"
[ -n "$PORT" ] || PORT="$(sed -nE 's/^BUS_PORT=(.*)$/\1/p' .env | tail -1)"
KEY="$(sed -nE 's/^BUS_ACCESS_KEY=(.*)$/\1/p' .env | tail -1)"
curl -sS -o /tmp/ops-runs.json -w 'HTTP %{http_code}\n' \
  -H "X-Bus-Access-Key: $KEY" \
  "http://127.0.0.1:${PORT:-8787}/api/ops/runs?limit=1"
cat /tmp/ops-runs.json
```

- `HTTP 200` 且返回 `{ "runs": [...] }`：凭据已被读取。
- `HTTP 503` 且提示 missing `ALIYUN_*`：`.env` 没生效或没重启。
- `HTTP 401`：访问口令不对。

这只证明**配置已加载**。RAM 权限、地域、实例 ID 是否正确，只有在真正执行命令时才知道；而 `/api/ops/*` 只对 human 开放，代理调用会返回 403。因此最后一步必须由人类在网页「服务器助理」面板点一次「查看状态」，确认返回正常。**代理不能代替这一步。**

---

## 3. 安装与启动

`./setup.sh` 依次做：

1. 跑第 1 节的自检；
2. 没有 `.env` 就生成（权限 600），没有 `agents.json` 就生成一个 `assistant` 成员（权限 600）；
3. 创建数据目录（数据库、附件、会话、文件、日志）；
4. `npm ci`（`node_modules` 不存在时）+ `npm run build`；
5. 用构建后的应用再跑一次详细配置自检；
6. 按模式启动；
7. 轮询 `/healthz`，检查网页、`/api/meta` 和一个真实的 MCP `initialize`。

### 3.1 三种启动方式

```bash
# 自动：root + systemd -> systemd；否则有 Docker -> docker；再否则 process
./setup.sh

# 本机/临时验证：不需要 root，不占 8787
./setup.sh --mode process --port 18787 --data-dir /tmp/bus-data

# 有 systemd 的服务器（root）
sudo ./setup.sh --mode systemd --port 8787

# 有 Docker 的机器
./setup.sh --mode docker --port 8787
```

**systemd 模式**

- 非默认端口自动使用独立服务名 `mcp-agent-group-bus-<端口>`，避免覆盖生产的 `hermes-bus.service`。
- 单元写到 `/etc/systemd/system/<服务名>.service`；如果同名单元已存在且 `WorkingDirectory` 不是当前目录，脚本会拒绝覆盖（除非 `--force`）。
- 常用命令：

```bash
sudo systemctl status mcp-agent-group-bus-18787 --no-pager
sudo journalctl -u mcp-agent-group-bus-18787 -f
sudo systemctl restart mcp-agent-group-bus-18787
```

**Docker 模式**

- 生成 `docker-compose.override.yml`（已 gitignore），容器名 `mcp-bus-<端口>`，Compose 项目名 `mcp-agent-group-bus-<端口>`，避免与已有容器冲突。
- 数据目录挂到容器 `/app/data`，`agents.json` 以**可写**方式挂到 `/app/agents.json`（自助接入需要写回）。
- Docker 模式下 `.env` 里是容器内路径，宿主机不要跑 `--self-check`；启动后脚本会在容器内执行 `node dist/cli.js --self-check`，也可以手动：

  ```bash
  docker exec mcp-bus-<端口> node dist/cli.js --self-check
  ```
- 查看与停止：

```bash
docker ps --filter name=mcp-bus-
docker logs -f mcp-bus-<端口>
./setup.sh --stop --mode docker --port <端口>
```

**process 模式**

- 用于没有 root/systemd、也没有 Docker 的机器，或临时验证。
- 用 `setsid` 脱离当前终端；pid 在数据目录 `bus.pid`，JSON 日志在 `bus.log`，stderr 在 `bus.stderr.log`。
- 只绑定 `127.0.0.1`；要让同机其他设备访问，用 `--host 0.0.0.0`，并用防火墙收窄来源。

### 3.2 停止与清理

```bash
./setup.sh --stop                        # 自动识别本目录的实例
./setup.sh --stop --mode process --port 18787 --data-dir /tmp/bus-data
```

停止不会删除数据。删除临时实例时再手动清理：

```bash
rm -rf /tmp/bus-data
sudo rm -f /etc/systemd/system/mcp-agent-group-bus-18787.service
sudo systemctl daemon-reload
```

---

## 4. 验证清单

安装脚本已经自动跑过一遍；接管时可以再手动复核。

```bash
cd <APP_DIR>
PORT="$(sed -nE 's/^BUS_PUBLISH_PORT=(.*)$/\1/p' .env | tail -1)"
[ -n "$PORT" ] || PORT="$(sed -nE 's/^BUS_PORT=(.*)$/\1/p' .env | tail -1)"
PORT="${PORT:-8787}"
KEY="$(sed -nE 's/^BUS_ACCESS_KEY=(.*)$/\1/p' .env | tail -1)"

# 1) 进程健康：返回 {"ok":true,...}
curl -fsS "http://127.0.0.1:$PORT/healthz"; echo

# 2) 鉴权模式与自助接入是否启用
curl -fsS "http://127.0.0.1:$PORT/api/meta"; echo

# 3) 网页首页必须 200
curl -sS -o /dev/null -w 'web=%{http_code}\n' "http://127.0.0.1:$PORT/"

# 4) MCP initialize：用 agents.json 里第一个有 token 的成员
TOKEN="$(node -e 'const a=require("./agents.json");const x=a.find(v=>v.token&&v.token.length>=16);process.stdout.write(x?x.token:"")')"
curl -sS -X POST "http://127.0.0.1:$PORT/mcp" \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Bus-Access-Key: $KEY" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"manual-check","version":"0"}}}'
```

`/api/meta` 里 `enrollment.enabled` 应为 `true`；否则网页「成员」无法生成接入码，通常是 `BUS_AGENTS_FILE` 没配或不可写。

口令模式下，MCP 请求必须**同时**带 `Authorization` 和 `X-Bus-Access-Key`，并且 `Accept` 同时包含 `application/json` 和 `text/event-stream`。缺一个会 401/406。

### 4.1 网页与接入码

- 网页地址：`http://<主机>:<端口>/`；输入 `.env` 里的 `BUS_ACCESS_KEY`。
- 人类在网页「成员」里生成一次性接入码，再把 `join.sh` 命令发给智能体。
- 代理不能生成接入码；这一步必须人类做。

### 4.2 重启后数据是否还在

```bash
# 取实际数据目录：自定义 --data-dir 或 Docker 时不要假设 ./data
DATA_DIR="$(sed -nE 's/^BUS_HOST_DATA_DIR=(.*)$/\1/p' .env | tail -1)"
[ -n "$DATA_DIR" ] || DATA_DIR="$(sed -nE 's/^BUS_DATA_DIR=(.*)$/\1/p' .env | tail -1)"
DATA_DIR="${DATA_DIR:-./data}"

ls -l "$DATA_DIR/bus.db" "$DATA_DIR/attachments"
./setup.sh --stop
./setup.sh                       # 同一个 .env / 数据目录
curl -fsS "http://127.0.0.1:${PORT:-8787}/healthz"
```

SQLite 文件仍在、健康检查通过，就算通过。

---

## 5. 端口、TLS 与对外访问

- 本机自用：`BUS_HOST=127.0.0.1`，只在本机访问。
- 局域网/虚拟机/隧道：需要 `BUS_HOST=0.0.0.0`，同时用主机防火墙限制来源。
- 公网：前置 HTTPS 反向代理（Caddy/Nginx）或设置 `BUS_TLS_CERT` / `BUS_TLS_KEY`；然后把 `BUS_PUBLIC_BASE_URL` 改成外部地址，重启。
- 明文 HTTP 会把 token 和访问口令暴露给链路上的任何人；公网不要长期这样跑。
- 云服务器还要在**云安全组**放行端口；`setup.sh` 只能处理本机，不能改云控制台。

---

## 6. 服务器助理面板（阿里云，可选）

启用条件：`ALIYUN_ACCESS_KEY_ID`、`ALIYUN_ACCESS_KEY_SECRET`、`ALIYUN_REGION_ID`、`ALIYUN_INSTANCE_ID` 四项齐全。

- 面板能通过云助手在**目标实例**上执行预设命令和人类输入的自由命令（root）。不要把不需要远程运维的机器配上这组凭据。
- 本地审计落在 SQLite `ops_runs`，网页可回看；`/api/ops/run`、`/api/ops/command`、`/api/ops/runs` 只对 human 开放，agent 调用 403。
- 地域/实例 ID 在阿里云 ECS 上可以从元数据得到候选值；`setup.sh --check` 会显示候选，但**不会自动写入**，因为目标实例可能是另一台机器。
- 验证顺序：`--check` 四项已配置 → 重启 → `/api/ops/runs` 返回 200 → 人类在网页点「查看状态」确认权限和实例正确。

---

## 7. 常见失败

| 现象 | 先查什么 | 处理 |
|---|---|---|
| `Node.js 需要 >=20` | `node -v` | 装 Node 20+；Docker 模式不受主机 Node 限制 |
| `npm ci` 失败 | 网络、镜像、原生依赖 | 仓库 `.npmrc` 已用 npmmirror；确认能访问 npm；`better-sqlite3` 需要预编译包或编译工具链 |
| 端口被占 | `ss -lntp \| grep <端口>` | 换 `--port`，不要杀无关进程 |
| systemd 模式要求 root | `id -u` | 用 `sudo`，或改 `--mode process` |
| Docker 守护进程不可用 | `docker info` | 启动 Docker，或把用户加入 docker 组；或改 process |
| Docker 容器名冲突 | `docker ps -a` | 脚本按端口生成 `mcp-bus-<端口>`；换端口即可 |
| healthz 不通 | 日志 | systemd 用 `journalctl`，Docker 用 `docker logs`，process 看 `data/bus.stderr.log` 和 `data/bus.log` |
| 401 | token | 成员只需 `Authorization: Bearer <token>`；确认 token 属于该成员、`.env` 改后已重启。口令不再参与 `/mcp` 鉴权 |
| 406 | `Accept` | 必须同时包含 `application/json` 和 `text/event-stream` |
| `ENROLL_DISABLED` / 网页不能建接入码 | `BUS_AGENTS_FILE` | 指向可写的 `agents.json`；Docker 不要用 `:ro` |
| `/api/ops` 503 | `ALIYUN_*` | 四项缺任意一项都会 503，错误里会列出缺失变量名 |
| 网页空白 | `web/` 是否随包 | 从仓库运行；Docker 镜像已包含 `web/` |
| 配置读错文件 | 配置文件发现顺序 | 显式设置 `BUS_CONFIG_FILE=/abs/path/.env`，或 `cd` 到 `APP_DIR` |

---

## 8. 家用电脑托管

家用电脑通常没有公网 IP、可能被 CGNAT、会休眠，上行带宽有限。用 Docker 起服务后，推荐：

- **Tailscale / ZeroTier 虚拟内网**：手机和电脑加入同一网络，直接访问电脑的内网地址；不暴露公网，不需要路由器端口映射。
- **Cloudflare Tunnel / ngrok / frp**：由电脑主动向外建隧道，适合“没有公网 IP 也要给手机一个网址”；云隧道需要人类登录，免费临时域名会变。

前置条件、具体步骤、休眠与带宽说明见 [home-hosting.md](home-hosting.md)。不要期待“一条命令自动穿透”——隧道账号、域名、登录授权都必须人类参与。

---

## 9. 代理能独立做什么、必须问人什么

| 步骤 | 代理 | 说明 |
|---|---|---|
| 克隆仓库、读文档、跑 `--check` | 独立 | 只读 |
| 安装 Node/npm、构建、启动 process/systemd/Docker | 独立（有权限时） | 需要 sudo/root 或 docker 组权限 |
| 生成随机口令、agent token、数据目录 | 独立 | 不打印明文 |
| 验证 healthz、网页、`/api/meta`、MCP initialize | 独立 | 用本地 `.env` / `agents.json` |
| 停止自己启动的实例并清理临时数据 | 独立 | 先确认端口和数据目录不是生产 |
| 填写阿里云 AK/SK | **问人** | 密钥只能人类提供；代理由人类直接写 `.env` 或安全录入 |
| 确认地域、目标实例 ID | **问人** | 元数据只能给候选值，目标实例可能不是本机 |
| 云安全组、域名解析、TLS 证书 | **问人** | 云控制台/域名/DNS 操作 |
| 在网页生成接入码、邀请真实成员 | **问人** | 只有 human 能做 |
| 在「服务器助理」面板执行命令验证权限 | **问人** | `/api/ops/*` 只对 human 开放 |
| Tailscale/Cloudflare/frp 登录授权 | **问人** | 扫码、2FA、账号密码 |
| 迁移生产数据、覆盖生产 systemd 单元 | **问人** | 不要由代理自行决定 |

---

## 10. 本次“AI 照做”验证记录

验证日期：2026-12-05。验证机：Debian GNU/Linux 13，Node.js v22.23.4，普通用户 `trae`（uid 1000），**没有 systemd（PID1 是 tini）、没有 Docker**。

验证方式：

1. 把工作树复制到一个干净目录（排除 `node_modules`、`dist`、`.git`、`data`、`.env`、`agents.json`），当成“陌生机器首次安装”；
2. 按本文第 0～4 节逐条执行；
3. 使用独立端口 `18787`、独立数据目录 `/tmp/.../data`，不占 8787，不碰任何现有服务；
4. 验证完停止临时实例并删除临时目录。

实际结果：

| 步骤 | 结果 |
|---|---|
| `./setup.sh --check`（未安装） | 正确报告 Node 22、无 Docker、无 systemd、端口可用、缺 `.env`、缺阿里云四项 |
| `./setup.sh --mode process --port 18787 --data-dir ...` | 生成 `.env`/`agents.json`、`npm ci`、构建、启动、健康检查、网页 200、MCP initialize 全部通过 |
| 再次 `--check` | 正确识别本实例占用端口、成员文件、口令、数据目录 |
| 重复执行安装 | 识别已运行实例并跳过启动，验证仍通过 |
| `./setup.sh --stop` | 进程停止，端口释放，数据保留 |
| 重启持久化 | `--stop` 后重新 `./setup.sh`，`data/bus.db` 仍在，healthz 通过 |
| 应用级自检 | `node dist/cli.js --self-check` 输出完整生效配置、端口、缺失项；`setup.sh` 已直接调用它 |
| Docker 路径 | **未做真实容器验证**（验证机没有 Docker）。用假 `docker` 可执行文件走通了“检测 -> 生成 `.env`/override -> 拼装 `compose up`”并检查了 YAML；健康检查按预期失败，因为没有真实容器 |
| systemd 路径 | **未做运行时验证**（验证机没有 systemd 且非 root）。按脚本模板生成单元后 `systemd-analyze verify` 通过 |

最后又用 `git clone` 克隆**已提交的仓库**到另一个干净目录，在端口 `18790` 重跑 `--check` 和完整安装，结果一致（healthz、网页、`/api/meta`、MCP `initialize` 全部通过），随后停止并删除克隆目录。

本次验证中发现并就地修复的问题：

1. 首次安装时构建前没有 `dist/`，应用配置报告被跳过 → 改为构建后必定输出；
2. 进程模式只用 `nohup` 时，父会话退出后进程在某些环境会被回收 → 改用 `setsid` 新会话启动，并等待 pid 文件落盘；
3. 应用日志同时写文件又重定向 stderr，导致重复 → 分离 `bus.log`（应用 JSON 日志）与 `bus.stderr.log`；
4. Docker 模式的 `.env` 使用容器路径，但自检/宿主机挂载需要宿主机路径 → 新增 `BUS_HOST_DATA_DIR` / `BUS_HOST_AGENTS_FILE`，避免检查 `/app/data` 和挂载错误；
5. 第 4 节验证命令默认写死 `./data`，使用 `--data-dir` 时找不到数据库 → 改为从 `.env` 读取 `BUS_HOST_DATA_DIR` / `BUS_DATA_DIR`；
6. Docker 模式下在宿主机跑 `--self-check` 会误报 `/app/...` 不存在 → 宿主机跳过路径自检，改为启动后在容器内执行 `node dist/cli.js --self-check`。

验证用的端口是 `18787`，没有监听或占用 `8787`；没有创建、修改或重启 `/srv/hermes-bus` 下的 systemd 单元。

结论：**Linux + Node 20+ 的机器上，代理可以独立完成 process 模式安装、启动、验证和停止。** Docker 与 systemd 需要对应运行时和权限；阿里云凭据、目标实例、云安全组、隧道账号必须人类参与。
