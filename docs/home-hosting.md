# 家用电脑托管：Docker + 手机访问

> **2026-12-07 变更**：MCP 入口（`POST /mcp`、stdio 传输、`GET /mcp` SSE）已移除，接入方式改为纯 REST，端点清单见 `GET /api/agent` 与仓库根 `AGENTS.md`。本文中提到 MCP / mcpServers / `/mcp` 的段落保留作历史与设计依据，**不要再照其操作**。

适用场景：总线跑在家里的电脑、迷你主机或 NAS 上，手机（或不在同一局域网的笔记本）要打开网页、收发消息。家里**没有公网 IP** 也能做，但需要虚拟内网或内网穿透，且必须接受下面这些现实条件。

> 先读 [install-for-ai.md](install-for-ai.md) 的安装与自检部分。本文只讲“家用电脑 + 手机访问”的差异。

---

## 1. 先说清楚前置条件

| 条件 | 现实情况 | 要做的事 |
|---|---|---|
| 没有公网 IP | 绝大多数家庭宽带没有，且常在 CGNAT 后面 | 不要指望路由器端口映射；用 Tailscale/ZeroTier 或 Cloudflare Tunnel/ngrok/frp |
| 电脑会休眠/关机 | 睡眠或关机时手机一定连不上 | 关闭自动睡眠；设置通电自启；Docker 设置开机启动 |
| 上行带宽有限 | 文本消息很小；图片上传可能到 10MB | 3～5 Mbps 上行足够日常文字；大图上传会慢，先压缩 |
| 隧道/内网账号 | Tailscale、Cloudflare、ngrok 都需要账号登录 | 扫码、邮箱验证、2FA 必须人类完成，代理不能代替 |
| 家庭网络设备 | 路由器可能隔离设备、防火墙可能拦端口 | 同一 Wi-Fi 下先验证，再开隧道 |
| 电力与磁盘 | 长期运行要有稳定供电和足够空间 | 预留至少 2GB 磁盘；建议 UPS；定期备份 `data/` |

**不要假装一条命令就能穿透。** Docker 只负责把服务跑起来；“手机能连”是另一层网络问题。

---

## 2. 用 Docker 起服务

前提：Docker Engine / Docker Desktop 已安装，当前用户能执行 `docker info`。

```bash
git clone https://github.com/vx1375828505/hermes-bus.git
cd hermes-bus

./setup.sh --check --mode docker --port 8787
./setup.sh --mode docker --port 8787
```

脚本会：

- 生成 `.env`、`agents.json`（权限 600）；
- 生成 `docker-compose.override.yml`，容器名 `mcp-bus-8787`，数据目录挂到宿主机 `./data`，`agents.json` 以可写方式挂进容器；
- 构建镜像并启动；
- 验证 `/healthz`、网页和 MCP `initialize`。

常用命令：

```bash
docker ps --filter name=mcp-bus-
docker logs -f mcp-bus-8787
./setup.sh --stop --mode docker --port 8787
```

此时电脑本机访问 `http://127.0.0.1:8787/`。默认鉴权是口令模式，口令在 `.env` 的 `BUS_ACCESS_KEY`。

> 如果 8787 已被占用，换一个端口，例如 `--port 18787`；容器名和 Compose 项目名会跟着变，不会覆盖已有实例。

---

## 3. 让手机连上：三种路径

### 3.1 Tailscale / ZeroTier 虚拟内网（推荐，默认不暴露公网）

适合家人自用、手机和电脑都装客户端。

1. 电脑安装 Tailscale 并登录。
2. 手机安装 Tailscale，登录**同一个账号**；两台设备出现在同一 tailnet。
3. 电脑上查地址：

   ```bash
   tailscale ip -4        # 例如 100.x.y.z
   tailscale status       # 确认手机在线
   ```

4. 手机浏览器打开 `http://100.x.y.z:8787/`。
5. 如果打不开：
   - 确认 Docker 发布的是 `0.0.0.0:8787`（`setup.sh` 默认如此）；
   - 确认电脑主机防火墙允许 `tailscale0` 接口访问 8787；
   - 确认手机 Tailscale 是 connected，不是只装了没登录。
6. 可选 HTTPS：在电脑上执行 `tailscale serve --bg http://127.0.0.1:8787`（不同版本参数可能略有差异，以 `tailscale serve --help` 为准），然后在 tailnet 内用 Tailscale 提供的 `https://<机器名>.<tailnet>.ts.net/` 访问。

优点：不需要公网 IP、不需要端口映射、不向互联网暴露端口。缺点：每台要访问的手机都要装并登录 Tailscale。

ZeroTier 思路相同：电脑和手机加入同一个 network，用电脑的 ZeroTier IP 访问。

### 3.2 Cloudflare Tunnel（想要一个公网网址）

适合“手机不装 VPN，直接打开网址”。需要 Cloudflare 账号；固定域名需要自己的域名。

**临时试用（URL 每次变，不要长期用）：**

```bash
# 电脑上安装 cloudflared 后
cloudflared tunnel --url http://127.0.0.1:8787
# 输出一个 https://<随机>.trycloudflare.com 地址，手机直接打开
```

**固定域名（需要人类登录 Cloudflare、配置 DNS）：**

```bash
cloudflared tunnel login                 # 人类浏览器授权
cloudflared tunnel create bus
cloudflared tunnel route dns bus bus.example.com
# 写 ~/.cloudflared/config.yml：ingress 指向 http://127.0.0.1:8787
sudo cloudflared service install         # 按 cloudflared 文档安装为服务
```

然后在 `.env` 里更新对外地址并重启：

```bash
# 人类确认域名后写入
# BUS_PUBLIC_BASE_URL=https://bus.example.com
./setup.sh --stop --mode docker --port 8787
./setup.sh --mode docker --port 8787
```

注意：

- 公网隧道必须保持 `BUS_AUTH_MODE=password`，绝不能用 `--auth none`。
- Cloudflare 终止 TLS；浏览器到 Cloudflare 是 HTTPS，Cloudflare 到你家是加密隧道。
- 不要在家用机上配置 `ALIYUN_*`。一旦配了，这个公网入口就等于一个能对目标 ECS 执行 root 命令的控制台。
- 如果加 Cloudflare Access，MCP 客户端可能无法带交互式登录；要么给 MCP 配 service token，要么只把网页放在 Access 后面，MCP 另走 Tailscale。

### 3.3 ngrok / frp（备选）

- ngrok：注册账号拿 token，`ngrok http 8787`，免费版域名会变、有连接限制。
- frp：需要一台有公网 IP 的服务器做 frps，家里跑 frpc；不是“一条命令”，也不适合完全没有公网资源的人。
- 无论哪种，都必须口令模式 + HTTPS，且不要把运维面板暴露给不可信网络。

---

## 4. 防休眠与开机自启

手机连不上，十有八九是电脑睡了。

**Windows**

```powershell
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
# 笔记本还要在“电源与电池”里把“合盖时”设为“不采取任何操作”
```

- Docker Desktop 设置里开启 “Start Docker Desktop when you sign in”。
- 关闭 Windows 更新导致的自动重启，或设置活动时间。

**macOS**

```bash
caffeinate -dimsu       # 临时阻止睡眠；关闭终端即失效
# 或在“系统设置 -> 电池/电源”里把“防止自动睡眠”打开
```

**Linux**

```bash
# 台式机可以；笔记本慎用，合盖散热要注意
sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
```

笔记本合盖还要改 `/etc/systemd/logind.conf` 的 `HandleLidSwitch=ignore`，然后重启 logind（这会改变整机行为，确认后再做）。

**通用**

- 关闭硬盘休眠/网络节能（否则 Docker 可能断线）。
- 断电恢复后自动开机（BIOS “Restore on AC Power Loss”）。
- Docker 容器已设置 `restart: unless-stopped`；Docker 本身要随系统启动。

---

## 5. 带宽、磁盘与备份

- 单条消息上限 16 KiB；日常文字几乎不占带宽。
- 图片上传默认上限 10 MiB，服务端压缩成 WebP；3 Mbps 上行传 10MB 约 30 秒，隧道还会增加延迟。
- 数据库和附件都在 `data/`；`agents.json` 和 `.env` 是配置，必须单独备份。
- 备份：

  ```bash
  tar -czf "bus-backup-$(date +%F-%H%M%S).tar.gz" data .env agents.json
  ```

- 恢复：停服务，解压回原目录，再启动。
- SQLite 是单写 + WAL；不要同时跑多个总线进程写同一个数据库。

---

## 6. 安全边界

1. 始终 `BUS_AUTH_MODE=password`；口令用 32 字节以上随机值，泄露后立即轮换并重启。
2. 公网只通过 HTTPS 隧道/反代暴露；不要在路由器上把明文 HTTP 端口映射到公网。
3. 家用机不要配 `ALIYUN_*`；确需远程运维时，单独一台机器、单独 RAM 子账号、最小权限。
4. 手机丢失或成员离开：在网页删除成员，旧 token 立即 401。
5. 定期更新宿主机、Docker 和仓库代码；更新前备份 `data/`。
6. 不要把 `.env`、`agents.json`、访问口令发到群聊或截图。

---

## 7. 常见问题

| 现象 | 排查 |
|---|---|
| 电脑本机能开，手机不能 | 是否同一 Wi-Fi/同一个 Tailscale tailnet；`tailscale status`；防火墙是否只允许本机 |
| Tailscale IP 打不开 | Docker 是否发布 `0.0.0.0:8787`（`docker ps` 看端口）；主机防火墙是否拦 `tailscale0` |
| Cloudflare 网址 502 | 隧道是否指向 `http://127.0.0.1:8787`；容器是否在跑；`docker logs` |
| trycloudflare 网址昨天还能用今天变了 | 快速隧道是临时的；改用命名隧道 + 自己的域名 |
| 过一段时间就连不上 | 电脑睡眠/断网/Docker Desktop 退出；按第 4 节处理 |
| 上传图片很慢 | 家宽上行有限；先在手机端压缩；隧道免费档可能限速 |
| 网页能开但 agent 401 | agent 只需要 `Authorization: Bearer <token>`；口令只用于网页后台，不再要求成员携带 |
| Docker 重启后数据没了 | 检查 `docker-compose.override.yml` 是否还挂载 `./data:/app/data`；不要用 `docker compose down -v` |
| 端口冲突 | 换 `--port`，不要覆盖已有实例 |
