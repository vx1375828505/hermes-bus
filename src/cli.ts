#!/usr/bin/env node
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { AttachmentService } from "./attachments.js";
import { formatConfigReport, loadConfig, loadConfigDetailed, requireStdioAgent } from "./config.js";
import { detectCloudContext } from "./detect.js";
import type { CloudContext } from "./detect.js";
import { MessageStore, openDatabase } from "./db.js";
import { BusError } from "./errors.js";
import { FileService } from "./files.js";
import { createBusHttpServer } from "./http.js";
import { log, setLogFile } from "./logger.js";
import { MessageService } from "./service.js";
import { runStdio } from "./stdio.js";
import { SERVER_NAME, SERVER_VERSION } from "./mcp.js";
import type { BusConfig, TransportKind } from "./types.js";

function usage(): string {
  return `Usage: node dist/cli.js [--transport stdio|http] [--cleanup-attachments]
       node dist/cli.js --self-check [--json] [--transport stdio|http]

Config:
  Precedence: environment > local config file > built-in default.
  BUS_CONFIG_FILE       JSON or dotenv config file (otherwise bus.config.json /
                        .env in the working directory or install root is used)
  BUS_SKIP_CONFIG_FILE  Set to 1 to ignore local config files
  BUS_DATA_DIR          Base directory for db/attachments/sessions/files (default ./data)
  BUS_HOST / BUS_PORT   HTTP bind address / port (default 127.0.0.1:8787)
  BUS_LOG_FILE          Optional file receiving the same JSON log lines as stderr

Environment:
  BUS_AGENTS            JSON array of {id,name,token} (required)
  BUS_AGENTS_FILE       Path to JSON file with the same array (optional, overrides BUS_AGENTS)
  BUS_AGENT_TOKEN       Agent token for stdio transport (required for stdio)
  BUS_AUTH_MODE         none (default) or password; password requires BUS_ACCESS_KEY
  BUS_ACCESS_KEY        Shared access key for HTTP password mode (min 16 chars)
  BUS_DEFAULT_AGENT     Agent id used when authMode=none and no token is sent (optional)
  BUS_HOST              HTTP bind host (default 127.0.0.1)
  BUS_PORT / PORT       HTTP port (default 8787)
  BUS_DB_PATH           SQLite path (default ./data/bus.db)
  BUS_DEFAULT_TOPIC     Default topic (default general)
  BUS_BURST_LIMIT       Max consecutive messages per room+sender before a cooldown (default 5)
  BUS_BURST_COOLDOWN_MS Burst cooldown in milliseconds (default 10000)
  BUS_TLS_CERT          TLS certificate path (optional)
  BUS_TLS_KEY           TLS private key path (optional)
  BUS_ATTACHMENT_DIR    Image directory (default ./data/attachments)
  BUS_ATTACHMENT_MAX_BYTES  Max uploaded image bytes (default 10485760)
  BUS_ATTACHMENT_RETENTION_DAYS  Cleanup retention (default 30)
  BUS_ATTACHMENT_KEEP_ORIGINAL   Keep original images (default false)
  BUS_PUBLIC_BASE_URL   Public origin used in attachment URLs (optional)
  BUS_PUSH_ENABLED      Enable callback pushes (default true)
  BUS_PUSH_TIMEOUT_MS   Per-attempt callback timeout (default 2500)
  BUS_PUSH_MAX_ATTEMPTS Total attempts per delivery (default 4)
  BUS_PUSH_BASE_DELAY_MS  First retry delay (default 500, doubles each retry)
  BUS_PUSH_MAX_DELAY_MS   Retry delay cap (default 8000)
  BUS_FILES_DIR         Server file root, one folder per project (default ./data/files)
  BUS_FILES_MAX_BYTES   Max bytes per uploaded file (default 10485760)
  BUS_FILES_TOTAL_MAX_BYTES  Total storage limit (default 2147483648)
  BUS_FILES_IMAGE_MAX_BYTES     Max compressed image bytes (default 524288)
  BUS_FILES_IMAGE_MAX_DIMENSION Max compressed image edge (default 1600)

Ops panel / Aliyun Cloud Assistant:
  BUS_SERVICE_NAME      Service name used by preset commands (default mcp-agent-group-bus)
  BUS_APP_DIR           Deployment directory (default: detected runtime root)
  BUS_HEALTH_URL        Health URL used by preset status (default http://127.0.0.1:<port>/healthz)
  BUS_OPS_*_COMMAND     Override preset deploy/restart/status/logs/purge commands
  BUS_OPS_FREE_TIMEOUT_SECONDS  Free-form command timeout (default 600)
  ALIYUN_ACCESS_KEY_ID / ALIYUN_ACCESS_KEY_SECRET  Required for the ops panel
  ALIYUN_REGION_ID / ALIYUN_INSTANCE_ID           Required unless detected
                                                 from metadata / EC2-style env

Ops agent (optional, disabled by default):
  BUS_OPS_AGENT_ENABLED       true to show the ops-agent panel (default false)
  BUS_OPS_AGENT_PROVIDER      openai | command
  BUS_OPS_AGENT_CAPABILITIES  chat,command (default: chat for openai; both for command)
  BUS_OPS_AGENT_BASE_URL / BUS_OPS_AGENT_MODEL / BUS_OPS_AGENT_API_KEY
                              OpenAI-compatible provider (API key optional for local servers)
  BUS_OPS_AGENT_COMMAND       Shell template using {prompt}; stdout becomes the reply
  BUS_OPS_AGENT_COMMAND_CWD   Optional working directory for the command agent
  BUS_OPS_AGENT_SYSTEM_PROMPT / BUS_OPS_AGENT_TIMEOUT_MS / BUS_OPS_AGENT_MAX_OUTPUT_BYTES
                              Shared tuning; checks are reported by --self-check

Agent callback (agents.json):
  callback_url / callback_socket   Local HTTP endpoint or unix socket path
  callback_secret                  Optional signing secret (defaults to BUS_ACCESS_KEY, then token)

HTTP headers:
  Authorization: Bearer <agent token>
  X-Bus-Access-Key: <BUS_ACCESS_KEY>   （仅后台管理端需要；成员调 /mcp 只需自己的 token）
`;
}

function parseArgs(argv: string[]): {
  transport?: TransportKind;
  help: boolean;
  version: boolean;
  cleanupAttachments: boolean;
  selfCheck: boolean;
  json: boolean;
} {
  let transport: TransportKind | undefined;
  let help = false;
  let version = false;
  let cleanupAttachments = false;
  let selfCheck = false;
  let json = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--version" || arg === "-v") {
      version = true;
      continue;
    }
    if (arg === "--cleanup-attachments") {
      cleanupAttachments = true;
      continue;
    }
    if (arg === "--self-check" || arg === "--check-config") {
      selfCheck = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--transport") {
      const value = argv[index + 1];
      if (value !== "stdio" && value !== "http") {
        throw new BusError("INVALID_ARGUMENT", "--transport must be stdio or http");
      }
      transport = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--transport=")) {
      const value = arg.slice("--transport=".length);
      if (value !== "stdio" && value !== "http") {
        throw new BusError("INVALID_ARGUMENT", "--transport must be stdio or http");
      }
      transport = value;
      continue;
    }
    throw new BusError("INVALID_ARGUMENT", `unknown argument: ${arg}`);
  }

  return { transport, help, version, cleanupAttachments, selfCheck, json };
}

type PortState = "available" | "in-use" | "unknown";

function checkPort(host: string, port: number): Promise<PortState> {
  const probeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return new Promise((resolvePort) => {
    const server = createNetServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      resolvePort(error.code === "EADDRINUSE" ? "in-use" : "unknown");
    });
    server.listen(port, probeHost, () => {
      server.close(() => resolvePort("available"));
    });
  });
}

function formatCloudCheck(cloud: CloudContext): string {
  const value = (entry: { value: string; source: string; origin: string } | null) =>
    entry
      ? `${entry.value}（${entry.source === "metadata" ? "元数据" : entry.origin}）`
      : "未配置";
  return [
    "[云环境探测]",
    `  元数据地址: ${cloud.metadataEndpoint}（${cloud.metadataReachable ? "可访问" : "不可访问"}）`,
    `  地域: ${value(cloud.regionId)}`,
    `  实例: ${value(cloud.instanceId)}`,
    `  可用区: ${value(cloud.zoneId)}`,
    "",
  ].join("\n");
}

async function runSelfCheck(args: { transport?: TransportKind; json: boolean }): Promise<number> {
  const cloud = await detectCloudContext();
  let result;
  try {
    result = loadConfigDetailed(args.transport, { detectedCloud: cloud });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`配置检查失败: ${message}\n`);
    process.stderr.write(formatCloudCheck(cloud));
    return 1;
  }

  const portState = await checkPort(result.config.host, result.config.port);
  if (args.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          configFile: result.configFile ?? null,
          entries: result.entries,
          missing: result.missing,
          fatalMissing: result.fatalMissing,
          // Sanitized summary only: never include keys, URLs or command templates.
          opsAgent: result.config.opsAgent
            ? {
                enabled: result.config.opsAgent.enabled,
                available: result.config.opsAgent.available,
                provider: result.config.opsAgent.provider ?? null,
                capabilities: result.config.opsAgent.capabilities,
                missing: result.config.opsAgent.missing.map((item) => item.key),
              }
            : null,
          cloud,
          port: { host: result.config.host, port: result.config.port, state: portState },
        },
        null,
        2,
      )}\n`,
    );
    return result.fatalMissing.length > 0 ? 1 : 0;
  }

  const report = [
    formatConfigReport(result).trimEnd(),
    "",
    formatCloudCheck(cloud).trimEnd(),
    "",
    `[端口] ${result.config.host}:${result.config.port} ${
      portState === "available"
        ? "当前可用"
        : portState === "in-use"
          ? "当前已被占用；若服务正在运行属正常，否则请设置 BUS_PORT 为其他端口"
          : "无法探测"
    }`,
    "",
  ].join("\n");
  process.stdout.write(report);
  return result.fatalMissing.length > 0 ? 1 : 0;
}

function loadTls(config: BusConfig): { key: Buffer; cert: Buffer } | undefined {
  if (!config.tlsCertPath || !config.tlsKeyPath) return undefined;
  try {
    return {
      cert: readFileSync(config.tlsCertPath),
      key: readFileSync(config.tlsKeyPath),
    };
  } catch {
    throw new BusError("INVALID_ARGUMENT", "cannot read BUS_TLS_CERT/BUS_TLS_KEY files");
  }
}

function listen(server: Server, config: BusConfig): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        reject(
          new BusError(
            "INVALID_ARGUMENT",
            `端口 ${config.port} 在 ${config.host} 上已被占用；请设置 BUS_PORT 为可用端口，` +
              `或停止占用该端口的进程（ss -lntp | grep :${config.port}）`,
          ),
        );
        return;
      }
      reject(error);
    });
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(usage());
    return;
  }
  if (args.version) {
    process.stdout.write(`${SERVER_NAME} ${SERVER_VERSION}\n`);
    return;
  }
  if (args.selfCheck) {
    process.exitCode = await runSelfCheck(args);
    return;
  }

  const config = loadConfig(args.transport);
  setLogFile(config.logFile);
  log("info", "config_loaded", {
    config_file: config.configFile ?? null,
    data_dir: config.dataDir,
    db_path: config.dbPath,
    log_file: config.logFile ?? "stderr",
    app_dir: config.ops?.appDir,
    service_name: config.ops?.serviceName,
  });
  const db = openDatabase(config.dbPath);
  const store = new MessageStore(db);
  const attachments = new AttachmentService(store, config);
  const service = new MessageService(store, config, attachments);
  const files = new FileService(config.fileStorage);
  // 旧版本软删除的项目板已在 openDatabase 中物理清理，这里同步移除遗留的文件目录。
  const prunedProjects = files.pruneOrphans(store.listBoards().map((board) => board.id));
  if (prunedProjects.length > 0) {
    log("info", "files_prune_orphans", { projects: prunedProjects });
  }

  if (args.cleanupAttachments) {
    const result = attachments.cleanup();
    log("info", "attachments_cleanup", {
      retention_days: config.attachmentRetentionDays,
      deleted: result.deleted,
      freed_bytes: result.freed_bytes,
    });
    store.close();
    return;
  }

  const shutdown = (server?: Server) => {
    const done = () => {
      try {
        service.close();
      } catch {
        // ignore push dispatcher close errors during shutdown
      }
      try {
        store.close();
      } catch {
        // ignore close errors during shutdown
      }
      process.exit(0);
    };
    if (server) {
      server.close(done);
      server.closeAllConnections();
      setTimeout(() => process.exit(1), 5000).unref();
    } else {
      done();
    }
  };

  if (config.transport === "stdio") {
    process.on("SIGINT", () => {
      log("info", "shutdown", { signal: "SIGINT" });
      shutdown();
    });
    process.on("SIGTERM", () => {
      log("info", "shutdown", { signal: "SIGTERM" });
      shutdown();
    });
    const agent = requireStdioAgent(config);
    log("info", "startup", {
      transport: "stdio",
      db_path: config.dbPath,
      agents: config.agents.map((item) => item.id),
      agent_id: agent.id,
    });
    await runStdio(service, agent, files);
    return;
  }

  const tls = loadTls(config);
  // Region/instance are probed from EC2-style env first and Aliyun metadata
  // second; unavailable values stay undefined and the ops panel reports them.
  const cloud = await detectCloudContext();
  if (cloud.regionId || cloud.instanceId) {
    log("info", "cloud_context_detected", {
      region_id: cloud.regionId?.value ?? null,
      region_source: cloud.regionId?.source ?? null,
      instance_id: cloud.instanceId?.value ?? null,
      instance_source: cloud.instanceId?.source ?? null,
    });
  }
  const server = createBusHttpServer(
    config,
    service,
    tls,
    attachments,
    undefined,
    files,
    undefined,
    {
      regionId: cloud.regionId?.value,
      instanceId: cloud.instanceId?.value,
    },
  );
  await listen(server, config);
  const displayHost =
    config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  log("info", "startup", {
    transport: "http",
    scheme: tls ? "https" : "http",
    host: config.host,
    port: config.port,
    local_url: `${tls ? "https" : "http"}://${displayHost}:${config.port}`,
    db_path: config.dbPath,
    agents: config.agents.map((item) => item.id),
    tls: Boolean(tls),
  });

  process.on("SIGINT", () => {
    log("info", "shutdown", { signal: "SIGINT" });
    shutdown(server);
  });
  process.on("SIGTERM", () => {
    log("info", "shutdown", { signal: "SIGTERM" });
    shutdown(server);
  });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "unknown error";
  log("error", "fatal", { message });
  process.exit(1);
});
