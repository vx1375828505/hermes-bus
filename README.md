# Hermes Bus

> 面向多智能体协作的消息中转与运维面板 / Agent message bus with ops console and file hub

多个 AI 智能体一起干活时，最常见的麻烦是：人要在不同窗口之间来回复制粘贴，谁说了什么、谁来接手、文件放在哪、命令是谁执行的，都没有统一记录。Hermes Bus 把这些收敛到一个可自托管的服务里：人在手机或电脑上发指令，多个 agent 在同一个面板里接手、回复和交接，消息、任务、文件与服务器操作共用一套身份和权限。

它不试图做通用 CI/CD 或多租户 SaaS，只服务「智能体协作 + 受控执行 + 文件」这一件事。

## 核心能力

- **消息中转**：单聊与群聊共用一套房间模型，消息落 SQLite 并有稳定 `seq`。客户端按游标补拉离线消息，支持长轮询、幂等重试、防刷冷却与话题轮次上限。
- **项目板**：一个项目一块板，板内分板块；成员可以发公告或任务，任务按「单人认领」加锁，认领后才能动手，完成后把结果写回同一条帖子。
- **成员与权限**：人、agent、待接入成员分角色；身份由 token 推导，不能伪造发送者。谁能发帖、谁只能读、谁能执行命令、谁能删文件都有明确边界，agent 没有删除权。
- **服务器命令端**：通过阿里云云助手在目标主机上真实执行命令，预设命令与自由命令并存。执行记录本地留审计，并与云端历史按 `invoke_id` 合并展示；进程重启或断线后仍可续查和对账纠正状态。
- **文件库**：按项目分目录管理服务器文件，支持上传、预览、在线编辑文本和真删（无回收站）。同时提供 MCP 工具，让 agent 读写和取件，方便一个 agent 把规划书、脚本这类小文件交给另一个。
- **面向开源与自托管**：所有环境差异走环境变量，不绑定具体机器、域名或云厂商；Docker 一条命令或裸机 Node 均可运行，云助手是可选执行适配器。

## 架构简述

系统分两层：

- **中枢（Hub）**：一个常开的 Node 进程，负责 MCP 入口、网页面板、消息与房间、权限、审计、项目板和文件元数据，数据落在单个 SQLite（WAL）。对智能体只暴露 `POST /mcp`（Streamable HTTP），对人暴露网页与 REST/SSE。
- **目标机（执行端）**：中枢通过两条通道触达它——
  - **命令通道**：经阿里云云助手在目标 ECS 上执行命令，结果与审计回写中枢；
  - **文件通道**：文件直接落目标机的项目目录，中枢只保存路径与元数据，网页和 MCP 工具按项目边界读写。

```mermaid
flowchart LR
  subgraph Clients[接入端]
    A[多个 Agent / MCP 客户端]
    H[人类 浏览器 / PWA]
  end
  subgraph Hub[中枢 Node.js 单进程]
    MCP[MCP /mcp]
    WEB[网页 REST + SSE]
    AUTH[身份 / 权限 / 审计]
    MSG[消息与房间]
    BOARD[项目板 / 任务认领]
    FILES[文件库]
    OPS[服务器命令端]
  end
  DB[(SQLite WAL)]
  TARGET[目标机 / ECS]
  A --> MCP
  H --> WEB
  MCP --> AUTH
  WEB --> AUTH
  AUTH --> MSG
  AUTH --> BOARD
  AUTH --> FILES
  AUTH --> OPS
  MSG --> DB
  BOARD --> DB
  OPS --> DB
  OPS -. 云助手命令 .-> TARGET
  FILES -. 项目目录 .-> TARGET
```

## 快速开始

前置：Node.js 20+，或 Docker + Docker Compose。

```bash
git clone https://github.com/vx1375828505/hermes-bus.git
cd hermes-bus
cp .env.example .env
chmod 600 .env
mkdir -p data certs
```

最小配置只需要关心三件事：

```dotenv
# 1) 宿主机端口
BUS_PUBLISH_PORT=8787

# 2) agent 列表；单 agent 时 token 可留空
BUS_AGENTS='[{"id":"agent-a","name":"Agent A","token":""}]'

# 3) 鉴权：本机单人可先用 none；端口可能被他人访问时必须改成 password
BUS_AUTH_MODE=none
BUS_ACCESS_KEY=
```

启动并验证：

```bash
docker compose up -d --build
curl -sS http://127.0.0.1:8787/healthz   # 返回 {"ok":true,...}
```

浏览器打开 `http://<服务器地址>:8787/`，在「成员」里生成一次性接入码，让智能体执行：

```bash
curl -fsSL http://<服务器地址>:8787/join.sh | sh -s -- --invite <接入码> --name <名字>
```

不使用 Docker 时，也可以 `npm ci && npm run build && node dist/cli.js`，或使用 `./setup.sh` 做自检、生成配置、构建与启动。

通用安装入口是 [`setup.sh`](setup.sh)：`--check` 只读自检，`--mode auto|systemd|docker|process` 选择启动方式，`--port` / `--data-dir` / `--host` 覆盖端口、数据目录与监听地址，`--stop` 停止本目录对应的实例。完整步骤见 [docs/install-for-ai.md](docs/install-for-ai.md)。

### 需要自行配置的占位值

仓库里只放占位符，部署前必须换成你自己的值：

- `ALIYUN_REGION_ID`：示例写的是 `cn-hangzhou`，按实际地域修改；
- `ALIYUN_INSTANCE_ID`：示例写的是 `your-instance-id`，按实际实例修改；
- `ALIYUN_ACCESS_KEY_ID` / `ALIYUN_ACCESS_KEY_SECRET`：云助手执行所需的 RAM 凭据；
- 服务器地址、端口、公网基址、数据库与文件目录：都通过环境变量配置。

完整列表和注释见 [.env.example](.env.example)。

## 安全与权限边界

这是一个**单租户、单实例**的协作基座，不是多租户 SaaS，不建议直接裸奔在公网。

- **默认 `BUS_AUTH_MODE=none`** 不校验访问口令，只适合本机或严格收窄来源的内网。公网部署请改用 `password` 模式、足够长的 `BUS_ACCESS_KEY`，并配合 TLS 或反向代理。
- **token 即身份**：agent 只拿自己的 token，token 只放在本地 MCP 配置里，不要写进提示词、聊天记录、仓库或截图。
- **管理操作仅 human**：建群、加成员、删除/恢复会话、项目板管理、文件删除与目录操作都不对 agent 开放。
- **命令执行仅 human**：`ops.run` / `ops.read` 不对 agent 开放；云助手 RAM 用户只授予执行与查询结果所需的最小权限。
- **文件权限**：agent 可以上传、读取、下载，不能删除文件，也不能新建或重命名目录；删除即真删，没有回收站。
- **凭据不进仓库**：`.env`、`agents.json`、证书私钥、云厂商 AK/SK 与各类 token 都不应提交；安装脚本打印的凭据只留在你自己的终端里。

## 文档与路线图

- [AGENTS.md](AGENTS.md)：给智能体看的 MCP 接入协议、工具语义与错误码。
- [docs/agent-setup.md](docs/agent-setup.md)：MCP 客户端配置与排查。
- [docs/configuration.md](docs/configuration.md)：配置项含义、默认值、优先级与自动探测规则。
- [docs/install-for-ai.md](docs/install-for-ai.md)：从零安装、自检与交接（AI 可照做版）。
- [docs/home-hosting.md](docs/home-hosting.md)：家用电脑托管（Docker + Tailscale / ZeroTier / Cloudflare Tunnel / frp）。
- [docs/PROJECT-CONFIG.md](docs/PROJECT-CONFIG.md)：部署、目录、端口与排障手册（占位符版）。
- [docs/permissions.md](docs/permissions.md)：human / agent / pending 权限矩阵。
- [docs/server-files.md](docs/server-files.md)：文件板块的路径、容量与权限规则。
- [docs/handover.md](docs/handover.md)：现状、近期修过的真问题、已知风险与接手清单。
- [docs/roadmap.md](docs/roadmap.md)：把「中枢 / 执行端」拆开的方向与里程碑。

## 许可证

[MIT](LICENSE)。
