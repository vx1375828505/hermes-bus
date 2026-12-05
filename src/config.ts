import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DetectedValue } from "./detect.js";
import { cloudEnvKeys } from "./detect.js";
import { BusError } from "./errors.js";
import { HUMAN_ID } from "./types.js";
import type {
  AgentConfig,
  AuthMode,
  BusConfig,
  OpsAgentCapability,
  OpsAgentConfig,
  OpsAgentMissingEntry,
  OpsAgentProviderKind,
  OpsRuntimeConfig,
  TransportKind,
} from "./types.js";

const SLUG = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** Repository / installation root, derived from the running module. */
export const PACKAGE_ROOT = (() => {
  try {
    return resolve(dirname(fileURLToPath(import.meta.url)), "..");
  } catch {
    return process.cwd();
  }
})();

export type ConfigSource = "env" | "file" | "default" | "detected" | "unset";

export type ConfigGroup = "core" | "paths" | "agents" | "ops" | "opsAgent" | "cloud";

export type ConfigEntry = {
  key: string;
  label: string;
  /** Effective value; secrets are masked before this is stored. */
  value: string;
  source: ConfigSource;
  /** Environment variable, file path or metadata URL that supplied the value. */
  origin?: string;
  required: boolean;
  /** Missing fatal values make the config invalid; optional ones are warnings. */
  fatal: boolean;
  note?: string;
  group: ConfigGroup;
  configured: boolean;
  secret: boolean;
};

export type ConfigLoadResult = {
  config: BusConfig;
  entries: ConfigEntry[];
  missing: ConfigEntry[];
  fatalMissing: ConfigEntry[];
  configFile?: string;
};

export type LoadConfigOptions = {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Explicit config file. `null` together with skipConfigFile disables discovery. */
  configFile?: string | null;
  skipConfigFile?: boolean;
  /** Values already probed from cloud metadata, shown in the self-check report. */
  detectedCloud?: {
    regionId?: DetectedValue | null;
    instanceId?: DetectedValue | null;
    zoneId?: DetectedValue | null;
  } | null;
};

type GetOptions = {
  aliases?: string[];
  defaultValue?: string;
  description?: string;
  secret?: boolean;
  required?: boolean;
  fatal?: boolean;
  note?: string;
  group?: ConfigGroup;
  detect?: { value: string; origin?: string };
};

function cleanValue(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  return value ? value : undefined;
}

function maskValue(value: string | undefined, secret: boolean): string {
  if (!secret) return value ?? "";
  return value ? "********" : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDotenv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trim();
    const equals = line.indexOf("=");
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    let value = line.slice(equals + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function parseJsonConfig(text: string, path: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BusError("INVALID_ARGUMENT", `config file is not valid JSON: ${path}`);
  }
  if (!isRecord(parsed)) {
    throw new BusError("INVALID_ARGUMENT", `config file must contain a JSON object: ${path}`);
  }
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string") values[key] = value;
    else if (typeof value === "number" || typeof value === "boolean") values[key] = String(value);
    else values[key] = JSON.stringify(value);
  }
  return values;
}

function parseConfigFile(path: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new BusError("INVALID_ARGUMENT", `cannot read config file: ${path}`);
  }
  return text.trimStart().startsWith("{")
    ? parseJsonConfig(text, path)
    : parseDotenv(text);
}

function discoverConfigFile(
  env: NodeJS.ProcessEnv,
  cwd: string,
  options: LoadConfigOptions,
): string | undefined {
  const explicit = options.configFile ?? cleanValue(env.BUS_CONFIG_FILE);
  if (explicit) {
    const resolved = resolve(cwd, explicit);
    if (!existsSync(resolved)) {
      throw new BusError("INVALID_ARGUMENT", `config file not found: ${resolved}`);
    }
    return resolved;
  }
  if (options.skipConfigFile || env.BUS_SKIP_CONFIG_FILE === "1") return undefined;

  const xdgConfig = cleanValue(env.XDG_CONFIG_HOME) ?? join(homedir(), ".config");
  const candidates = [
    join(cwd, "bus.config.json"),
    join(PACKAGE_ROOT, "bus.config.json"),
    join(xdgConfig, "mcp-agent-group-bus", "config.json"),
    join(cwd, ".env"),
    join(PACKAGE_ROOT, ".env"),
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
      // Unreadable candidates are ignored during discovery; an explicit file still errors.
    }
  }
  return undefined;
}

class ConfigResolver {
  readonly entries: ConfigEntry[] = [];
  readonly configFile?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fileValues: Record<string, string>;

  constructor(options: LoadConfigOptions) {
    this.env = options.env ?? process.env;
    const cwd = options.cwd ?? process.cwd();
    this.configFile = discoverConfigFile(this.env, cwd, options);
    this.fileValues = this.configFile ? parseConfigFile(this.configFile) : {};
  }

  get(key: string, options: GetOptions = {}): string | undefined {
    const names = [key, ...(options.aliases ?? [])];
    let value: string | undefined;
    let source: ConfigSource = "unset";
    let origin: string | undefined;

    for (const name of names) {
      const found = cleanValue(this.env[name]);
      if (found !== undefined) {
        value = found;
        source = "env";
        origin = name;
        break;
      }
    }
    if (value === undefined) {
      for (const name of names) {
        const found = cleanValue(this.fileValues[name]);
        if (found !== undefined) {
          value = found;
          source = "file";
          origin = this.configFile;
          break;
        }
      }
    }
    if (value === undefined && options.detect?.value) {
      value = options.detect.value;
      source = "detected";
      origin = options.detect.origin;
    }
    if (value === undefined && options.defaultValue !== undefined) {
      value = options.defaultValue;
      source = "default";
    }

    const secret = Boolean(options.secret);
    this.entries.push({
      key,
      label: options.description ?? key,
      value: maskValue(value, secret),
      source,
      origin,
      required: Boolean(options.required),
      fatal: Boolean(options.fatal),
      note: options.note,
      group: options.group ?? "core",
      configured: value !== undefined,
      secret,
    });
    return value;
  }
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new BusError("INVALID_ARGUMENT", "BUS_PORT/PORT must be an integer between 1 and 65535");
  }
  return value;
}

function parseInteger(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BusError("INVALID_ARGUMENT", `${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseBoolean(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (!raw) return fallback;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new BusError("INVALID_ARGUMENT", `${name} must be true or false`);
}

export function validateSlug(value: string, field: string): string {
  if (!SLUG.test(value)) {
    throw new BusError(
      "INVALID_ARGUMENT",
      `${field} must match ${SLUG.source}`,
    );
  }
  return value;
}

function parseCallbackUrl(raw: unknown, index: number): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") {
    throw new BusError("INVALID_ARGUMENT", `BUS_AGENTS[${index}].callback_url must be a string`);
  }
  const value = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new BusError("INVALID_ARGUMENT", `BUS_AGENTS[${index}].callback_url is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BusError(
      "INVALID_ARGUMENT",
      `BUS_AGENTS[${index}].callback_url must use http or https`,
    );
  }
  return parsed.toString();
}

function parseCallbackSocket(raw: unknown, index: number): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || !raw.trim().startsWith("/")) {
    throw new BusError(
      "INVALID_ARGUMENT",
      `BUS_AGENTS[${index}].callback_socket must be an absolute unix socket path`,
    );
  }
  return raw.trim();
}

function parseAgents(raw: string): AgentConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BusError("INVALID_ARGUMENT", "BUS_AGENTS must be valid JSON");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new BusError("INVALID_ARGUMENT", "BUS_AGENTS must be a non-empty JSON array");
  }
  if (parsed.length > 100) {
    throw new BusError("INVALID_ARGUMENT", "BUS_AGENTS supports at most 100 agents in M1");
  }

  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  return parsed.map((entry, index) => {
    if (!entry || typeof entry !== "object") {
      throw new BusError("INVALID_ARGUMENT", `BUS_AGENTS[${index}] must be an object`);
    }
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const token = typeof item.token === "string" ? item.token.trim() : "";
    const callbackUrl = parseCallbackUrl(item.callback_url, index);
    const callbackSocket = parseCallbackSocket(item.callback_socket, index);
    const callbackSecret =
      typeof item.callback_secret === "string" ? item.callback_secret.trim() : "";

    validateSlug(id, `BUS_AGENTS[${index}].id`);
    if (id === HUMAN_ID) {
      throw new BusError("INVALID_ARGUMENT", `agent id "${HUMAN_ID}" is reserved`);
    }
    if (!name || name.length > 64) {
      throw new BusError("INVALID_ARGUMENT", `BUS_AGENTS[${index}].name must be 1-64 characters`);
    }
    if (token.length > 0 && token.length < 16) {
      throw new BusError(
        "INVALID_ARGUMENT",
        `BUS_AGENTS[${index}].token must be empty or at least 16 characters`,
      );
    }
    if (callbackUrl && callbackSocket) {
      throw new BusError(
        "INVALID_ARGUMENT",
        `BUS_AGENTS[${index}] must set only one of callback_url or callback_socket`,
      );
    }
    if (callbackSecret && callbackSecret.length < 16) {
      throw new BusError(
        "INVALID_ARGUMENT",
        `BUS_AGENTS[${index}].callback_secret must be empty or at least 16 characters`,
      );
    }
    if (seenIds.has(id)) {
      throw new BusError("INVALID_ARGUMENT", `duplicate agent id: ${id}`);
    }
    if (token && seenTokens.has(token)) {
      throw new BusError("INVALID_ARGUMENT", `duplicate agent token for id: ${id}`);
    }
    seenIds.add(id);
    if (token) seenTokens.add(token);
    return {
      id,
      name,
      token,
      ...(callbackUrl ? { callbackUrl } : {}),
      ...(callbackSocket ? { callbackSocket } : {}),
      ...(callbackSecret ? { callbackSecret } : {}),
    };
  });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function systemdDetected(): boolean {
  try {
    return existsSync("/run/systemd/system");
  } catch {
    return false;
  }
}

function defaultOpsRuntime(
  env: NodeJS.ProcessEnv,
  values: {
    serviceName: string;
    appDir: string;
    healthUrl: string;
    logFile?: string;
    systemd: boolean;
  },
): OpsRuntimeConfig {
  const { serviceName, appDir, healthUrl, logFile, systemd } = values;
  const quotedService = shellQuote(serviceName);
  const quotedHealth = shellQuote(healthUrl);

  const statusCommand = systemd
    ? [
        `echo "== ${serviceName} =="`,
        `systemctl is-active ${quotedService} || true`,
        `systemctl status ${quotedService} --no-pager -n 10 || true`,
        'echo "== healthz =="',
        `curl -fsS ${quotedHealth}`,
      ].join("\n")
    : ['echo "== healthz =="', `curl -fsS ${quotedHealth}`].join("\n");

  const logsCommand = systemd
    ? `journalctl -u ${quotedService} -n 100 --no-pager`
    : logFile
      ? `tail -n 100 ${shellQuote(logFile)}`
      : "printf '%s\\n' '未配置文件日志；请查看进程 stderr 或设置 BUS_LOG_FILE' >&2";

  return {
    serviceName,
    appDir,
    healthUrl,
    deployCommand:
      `cd ${shellQuote(appDir)} && git pull --ff-only && ` +
      `npm ci --no-audit --no-fund && npm run build` +
      (systemd ? ` && systemctl restart ${quotedService}` : ""),
    restartCommand: systemd
      ? `systemctl restart ${quotedService}`
      : "printf '%s\\n' '未检测到 systemd；请设置 BUS_OPS_RESTART_COMMAND' >&2; exit 1",
    statusCommand,
    logsCommand,
    purgeCommand: [
      `cd ${shellQuote(appDir)}`,
      "if [ -f .env ]; then set -a; . ./.env; set +a; fi",
      "python3 scripts/ops/purge-rooms --older-than 0d --apply",
    ].join("\n"),
    freeTimeoutSeconds: parseInteger(
      "BUS_OPS_FREE_TIMEOUT_SECONDS",
      env.BUS_OPS_FREE_TIMEOUT_SECONDS?.trim(),
      600,
      1,
      86_400,
    ),
    requestTimeoutMs: parseInteger(
      "BUS_OPS_REQUEST_TIMEOUT_MS",
      env.BUS_OPS_REQUEST_TIMEOUT_MS?.trim(),
      15_000,
      1_000,
      600_000,
    ),
    pollIntervalMs: parseInteger(
      "BUS_OPS_POLL_INTERVAL_MS",
      env.BUS_OPS_POLL_INTERVAL_MS?.trim(),
      1_500,
      100,
      60_000,
    ),
    pollGraceMs: parseInteger(
      "BUS_OPS_POLL_GRACE_MS",
      env.BUS_OPS_POLL_GRACE_MS?.trim(),
      30_000,
      0,
      600_000,
    ),
  };
}

/**
 * Env-only variant used by modules that build static defaults at import time.
 * The real config loader adds file values on top and exposes the same object as
 * `config.ops`.
 */
export function detectDefaultOpsRuntime(env: NodeJS.ProcessEnv = process.env): OpsRuntimeConfig {
  const serviceName = cleanValue(env.BUS_SERVICE_NAME) ?? "mcp-agent-group-bus";
  const appDir =
    cleanValue(env.BUS_APP_DIR) ??
    cleanValue(env.BUS_DEPLOY_DIR) ??
    PACKAGE_ROOT;
  const port = parsePort(cleanValue(env.BUS_PORT) ?? cleanValue(env.PORT), 8787);
  const healthUrl = cleanValue(env.BUS_HEALTH_URL) ?? `http://127.0.0.1:${port}/healthz`;
  const logFile = cleanValue(env.BUS_LOG_FILE);
  const rawSystemd = cleanValue(env.BUS_OPS_SYSTEMD);
  const systemd =
    rawSystemd !== undefined ? parseBoolean("BUS_OPS_SYSTEMD", rawSystemd, false) : systemdDetected();
  const base = defaultOpsRuntime(env, {
    serviceName,
    appDir,
    healthUrl,
    logFile,
    systemd,
  });
  return {
    ...base,
    deployCommand: cleanValue(env.BUS_OPS_DEPLOY_COMMAND) ?? base.deployCommand,
    restartCommand: cleanValue(env.BUS_OPS_RESTART_COMMAND) ?? base.restartCommand,
    statusCommand: cleanValue(env.BUS_OPS_STATUS_COMMAND) ?? base.statusCommand,
    logsCommand: cleanValue(env.BUS_OPS_LOGS_COMMAND) ?? base.logsCommand,
    purgeCommand: cleanValue(env.BUS_OPS_PURGE_COMMAND) ?? base.purgeCommand,
  };
}

function parseOpsAgentInteger(
  key: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  problems: OpsAgentMissingEntry[],
): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push({ key, label: `必须是 ${min}-${max} 之间的整数` });
    return fallback;
  }
  return value;
}

function parseOpsAgentCapabilities(
  raw: string | undefined,
  provider: OpsAgentProviderKind | undefined,
): OpsAgentCapability[] {
  const defaults: OpsAgentCapability[] =
    provider === "command" ? ["chat", "command"] : ["chat"];
  if (!raw) return defaults;
  const values = raw
    .split(/[,，\s]+/)
    .map((value) => value.trim())
    .filter(Boolean);
  const capabilities: OpsAgentCapability[] = [];
  for (const value of values) {
    if ((value === "chat" || value === "command") && !capabilities.includes(value)) {
      capabilities.push(value);
    }
  }
  return capabilities.length > 0 ? capabilities : defaults;
}

/**
 * Resolve the optional ops-agent layer. Missing or invalid settings never throw:
 * they are reported through `missing` and surfaced by `--self-check` / `/api/meta`.
 * Default is off, so an unconfigured installation simply has no ops panel.
 */
function resolveOpsAgent(resolver: ConfigResolver): OpsAgentConfig {
  const enabledRaw = resolver.get("BUS_OPS_AGENT_ENABLED", {
    defaultValue: "false",
    description: "启用运维智能体（默认关闭）",
    group: "opsAgent",
  });
  const invalidEnabled =
    enabledRaw !== undefined &&
    enabledRaw !== "true" &&
    enabledRaw !== "1" &&
    enabledRaw !== "false" &&
    enabledRaw !== "0";
  const enabled = enabledRaw === "true" || enabledRaw === "1";

  const problems: OpsAgentMissingEntry[] = [];
  if (invalidEnabled) {
    problems.push({ key: "BUS_OPS_AGENT_ENABLED", label: "必须是 true 或 false" });
  }

  const providerRaw = resolver.get("BUS_OPS_AGENT_PROVIDER", {
    description: "运维智能体类型（openai / command）",
    group: "opsAgent",
    required: enabled,
    note: "openai：OpenAI 兼容接口；command：命令行 agent",
  });
  let provider: OpsAgentProviderKind | undefined;
  if (providerRaw === "openai" || providerRaw === "command") {
    provider = providerRaw;
  } else if (providerRaw !== undefined) {
    problems.push({
      key: "BUS_OPS_AGENT_PROVIDER",
      label: "必须是 openai 或 command",
    });
  }

  const missing: OpsAgentMissingEntry[] = [];
  if (enabled && providerRaw === undefined) {
    missing.push({
      key: "BUS_OPS_AGENT_PROVIDER",
      label: "运维智能体类型（openai / command）",
    });
  }

  const systemPrompt =
    resolver.get("BUS_OPS_AGENT_SYSTEM_PROMPT", {
      defaultValue:
        "你是服务器运维助手。请结合给定上下文回答问题并说明依据；不确定时直接说明缺少什么信息，不要编造命令结果。",
      description: "运维智能体系统提示词",
      group: "opsAgent",
    }) ??
    "你是服务器运维助手。请结合给定上下文回答问题并说明依据；不确定时直接说明缺少什么信息，不要编造命令结果。";

  const timeoutMs = parseOpsAgentInteger(
    "BUS_OPS_AGENT_TIMEOUT_MS",
    resolver.get("BUS_OPS_AGENT_TIMEOUT_MS", {
      defaultValue: "60000",
      description: "运维智能体单次请求超时（毫秒）",
      group: "opsAgent",
    }),
    60_000,
    1_000,
    600_000,
    problems,
  );
  const maxOutputBytes = parseOpsAgentInteger(
    "BUS_OPS_AGENT_MAX_OUTPUT_BYTES",
    resolver.get("BUS_OPS_AGENT_MAX_OUTPUT_BYTES", {
      defaultValue: "262144",
      description: "运维智能体回复/输出上限（字节）",
      group: "opsAgent",
    }),
    256 * 1024,
    1024,
    4 * 1024 * 1024,
    problems,
  );
  const defaultCapabilities = provider === "command" ? "chat,command" : "chat";
  const capabilities = parseOpsAgentCapabilities(
    resolver.get("BUS_OPS_AGENT_CAPABILITIES", {
      defaultValue: defaultCapabilities,
      description: "运维智能体能力（chat,command）",
      group: "opsAgent",
      note: "openai 默认 chat；command 默认 chat,command",
    }),
    provider,
  );

  let openai: OpsAgentConfig["openai"];
  if (provider === "openai") {
    const baseUrlRaw = resolver.get("BUS_OPS_AGENT_BASE_URL", {
      description: "OpenAI 兼容接口 baseURL",
      group: "opsAgent",
      required: enabled,
      note: "例如 https://api.openai.com/v1 或 http://127.0.0.1:11434/v1",
    });
    const model = resolver.get("BUS_OPS_AGENT_MODEL", {
      description: "OpenAI 兼容接口模型名",
      group: "opsAgent",
      required: enabled,
    });
    const apiKey = resolver.get("BUS_OPS_AGENT_API_KEY", {
      description: "OpenAI 兼容接口 API Key",
      group: "opsAgent",
      secret: true,
      note: "本地 Ollama / vLLM 可留空",
    });
    const baseUrl = baseUrlRaw?.replace(/\/+$/, "");
    if (enabled && !baseUrl) {
      missing.push({ key: "BUS_OPS_AGENT_BASE_URL", label: "OpenAI 兼容接口 baseURL" });
    }
    if (enabled && !model) {
      missing.push({ key: "BUS_OPS_AGENT_MODEL", label: "OpenAI 兼容接口模型名" });
    }
    if (baseUrl && model) {
      openai = { baseUrl, model, ...(apiKey ? { apiKey } : {}) };
    }
  }

  let command: OpsAgentConfig["command"];
  if (provider === "command") {
    const template = resolver.get("BUS_OPS_AGENT_COMMAND", {
      description: "命令行 agent 命令模板",
      group: "opsAgent",
      required: enabled,
      note: "用 {prompt} 代入提示词；没有占位符时提示词从标准输入传入",
    });
    const cwd = resolver.get("BUS_OPS_AGENT_COMMAND_CWD", {
      description: "命令行 agent 工作目录",
      group: "opsAgent",
    });
    if (enabled && !template) {
      missing.push({ key: "BUS_OPS_AGENT_COMMAND", label: "命令行 agent 命令模板" });
    }
    if (template) {
      command = { template, ...(cwd ? { cwd } : {}) };
    }
  }

  // Invalid values are reported alongside genuinely missing keys.
  const allMissing = [...missing, ...problems];
  const complete =
    provider === "openai"
      ? openai !== undefined
      : provider === "command"
        ? command !== undefined
        : false;
  const available = enabled && complete && allMissing.length === 0;

  // Make invalid values visible in the self-check missing list as well.
  for (const problem of problems) {
    const entry = resolver.entries.find((item) => item.key === problem.key);
    if (entry) {
      entry.required = true;
      entry.note = entry.note ? `${entry.note}；${problem.label}` : problem.label;
    } else {
      resolver.entries.push({
        key: problem.key,
        label: problem.label,
        value: "",
        source: "unset",
        required: true,
        fatal: false,
        note: "配置值无效",
        group: "opsAgent",
        configured: false,
        secret: false,
      });
    }
  }

  return {
    enabled,
    provider,
    capabilities,
    available,
    missing: allMissing,
    systemPrompt,
    timeoutMs,
    maxOutputBytes,
    ...(openai ? { openai } : {}),
    ...(command ? { command } : {}),
  };
}

export function loadConfigDetailed(
  transportOverride?: TransportKind,
  options: LoadConfigOptions = {},
): ConfigLoadResult {
  const env = options.env ?? process.env;
  const resolver = new ConfigResolver(options);
  resolver.get("BUS_CONFIG_FILE", {
    description: "本地配置文件路径",
    group: "paths",
  });
  if (resolver.configFile) {
    // Record the actually loaded file even when it was discovered implicitly.
    const entry = resolver.entries[resolver.entries.length - 1];
    entry.value = resolver.configFile;
    entry.source = "detected";
    entry.origin = resolver.configFile;
    entry.configured = true;
  }

  const configuredTransport = resolver.get("BUS_TRANSPORT", {
    defaultValue: "stdio",
    description: "传输方式（stdio/http）",
  }) as TransportKind | undefined;
  const transport = transportOverride ?? configuredTransport ?? "stdio";
  if (transport !== "stdio" && transport !== "http") {
    throw new BusError("INVALID_ARGUMENT", "transport must be stdio or http");
  }

  // Agents: BUS_AGENTS_FILE wins over inline BUS_AGENTS, as before.
  const agentsFile = resolver.get("BUS_AGENTS_FILE", {
    description: "成员配置文件路径（优先于 BUS_AGENTS）",
    group: "agents",
  });
  let agents: AgentConfig[];
  if (agentsFile) {
    let raw: string;
    try {
      raw = readFileSync(agentsFile, "utf8");
    } catch {
      throw new BusError("INVALID_ARGUMENT", `cannot read BUS_AGENTS_FILE: ${agentsFile}`);
    }
    resolver.get("BUS_AGENTS", {
      description: "内联成员 JSON（被 BUS_AGENTS_FILE 覆盖）",
      group: "agents",
      secret: true,
    });
    agents = parseAgents(raw);
  } else {
    const raw = resolver.get("BUS_AGENTS", {
      description: "内联成员 JSON",
      group: "agents",
      required: true,
      fatal: true,
      secret: true,
    });
    if (raw === undefined) {
      throw new BusError("INVALID_ARGUMENT", "missing required environment variable BUS_AGENTS");
    }
    agents = parseAgents(raw);
  }

  // 默认无口令直连；写入口令必须显式切到 password，避免“填了口令却被忽略”。
  const rawAuthMode =
    resolver.get("BUS_AUTH_MODE", {
      defaultValue: "none",
      description: "鉴权模式（none/password）",
    }) ?? "none";
  if (rawAuthMode !== "password" && rawAuthMode !== "none") {
    throw new BusError("INVALID_ARGUMENT", "BUS_AUTH_MODE must be password or none");
  }
  const authMode: AuthMode = rawAuthMode;

  const accessKey = resolver.get("BUS_ACCESS_KEY", {
    description: "口令模式共享密钥（至少 16 字符）",
    secret: true,
    required: authMode === "password",
    fatal: transport === "http" && authMode === "password",
  });
  if (authMode !== "password" && accessKey !== undefined) {
    throw new BusError(
      "INVALID_ARGUMENT",
      "BUS_ACCESS_KEY requires BUS_AUTH_MODE=password",
    );
  }
  if (transport === "http" && authMode === "password" && (!accessKey || accessKey.length < 16)) {
    throw new BusError(
      "INVALID_ARGUMENT",
      "BUS_ACCESS_KEY is required when BUS_AUTH_MODE=password and must be at least 16 characters",
    );
  }
  if (authMode === "password" && agents.some((agent) => agent.token.length === 0)) {
    throw new BusError(
      "INVALID_ARGUMENT",
      "BUS_AUTH_MODE=password requires every agent token to be at least 16 characters",
    );
  }
  for (const agent of agents) {
    if (!agent.callbackUrl && !agent.callbackSocket) continue;
    if (agent.callbackSecret || accessKey || agent.token.length >= 16) continue;
    throw new BusError(
      "INVALID_ARGUMENT",
      `agent ${agent.id} registers a callback but has no signing secret: set callback_secret, BUS_ACCESS_KEY or a token of at least 16 characters`,
    );
  }

  // 无口令模式下，没有 token 的请求使用这个身份；只有一个 agent 时自动选它。
  const defaultAgentId = resolver.get("BUS_DEFAULT_AGENT", {
    description: "无 token 请求默认成员 id",
    group: "agents",
  });
  let defaultAgent: AgentConfig | undefined;
  if (defaultAgentId) {
    defaultAgent = agents.find((agent) => agent.id === defaultAgentId);
    if (!defaultAgent) {
      throw new BusError(
        "INVALID_ARGUMENT",
        `BUS_DEFAULT_AGENT must match one of: ${agents.map((agent) => agent.id).join(", ")}`,
      );
    }
  } else if (agents.length === 1) {
    defaultAgent = agents[0];
  }

  const tlsCertPath = resolver.get("BUS_TLS_CERT", {
    description: "TLS 证书路径",
    group: "paths",
  });
  const tlsKeyPath = resolver.get("BUS_TLS_KEY", {
    description: "TLS 私钥路径",
    group: "paths",
  });
  if (Boolean(tlsCertPath) !== Boolean(tlsKeyPath)) {
    throw new BusError(
      "INVALID_ARGUMENT",
      "BUS_TLS_CERT and BUS_TLS_KEY must be provided together",
    );
  }

  const host = resolver.get("BUS_HOST", {
    defaultValue: "127.0.0.1",
    description: "HTTP 监听地址",
  }) ?? "127.0.0.1";
  const port = parsePort(
    resolver.get("BUS_PORT", {
      aliases: ["PORT"],
      defaultValue: "8787",
      description: "HTTP 监听端口",
    }),
    8787,
  );

  // Paths are derived from BUS_DATA_DIR so the same defaults work in a repo
  // checkout, a systemd install, Docker and a single-board computer.
  const dataDir =
    resolver.get("BUS_DATA_DIR", {
      defaultValue: "./data",
      description: "数据根目录（派生 db/附件/会话/文件目录）",
      group: "paths",
    }) ?? "./data";
  const dbPath =
    resolver.get("BUS_DB_PATH", {
      defaultValue: join(dataDir, "bus.db"),
      description: "SQLite 数据库路径",
      group: "paths",
    }) ?? join(dataDir, "bus.db");
  const attachmentDir =
    resolver.get("BUS_ATTACHMENT_DIR", {
      defaultValue: join(dataDir, "attachments"),
      description: "图片附件目录",
      group: "paths",
    }) ?? join(dataDir, "attachments");
  const sessionDir =
    resolver.get("BUS_SESSION_DIR", {
      defaultValue: join(dataDir, "sessions"),
      description: "会话记录目录",
      group: "paths",
    }) ?? join(dataDir, "sessions");
  const logFile = resolver.get("BUS_LOG_FILE", {
    description: "额外 JSON 日志文件（默认只写 stderr/journal）",
    group: "paths",
  });

  const fileRootDir =
    resolver.get("BUS_FILES_DIR", {
      defaultValue: join(dataDir, "files"),
      description: "服务器文件板块根目录",
      group: "paths",
    }) ?? join(dataDir, "files");

  // 纯服务器文件板块：一个项目一个目录，默认总容量 2GB、单文件 10MB。
  const fileStorage = {
    rootDir: fileRootDir,
    maxBytes: parseInteger(
      "BUS_FILES_MAX_BYTES",
      resolver.get("BUS_FILES_MAX_BYTES", {
        defaultValue: "10485760",
        description: "单文件硬上限（字节）",
      }),
      10 * 1024 * 1024,
      1024,
      100 * 1024 * 1024,
    ),
    totalMaxBytes: parseInteger(
      "BUS_FILES_TOTAL_MAX_BYTES",
      resolver.get("BUS_FILES_TOTAL_MAX_BYTES", {
        defaultValue: String(2 * 1024 * 1024 * 1024),
        description: "文件板块总容量上限（字节）",
      }),
      2 * 1024 * 1024 * 1024,
      1024 * 1024,
      1024 * 1024 * 1024 * 1024,
    ),
    imageMaxBytes: parseInteger(
      "BUS_FILES_IMAGE_MAX_BYTES",
      resolver.get("BUS_FILES_IMAGE_MAX_BYTES", {
        defaultValue: "524288",
        description: "压缩后图片上限（字节）",
      }),
      512 * 1024,
      1024,
      100 * 1024 * 1024,
    ),
    imageMaxDimension: parseInteger(
      "BUS_FILES_IMAGE_MAX_DIMENSION",
      resolver.get("BUS_FILES_IMAGE_MAX_DIMENSION", {
        defaultValue: "1600",
        description: "压缩后图片最长边（像素）",
      }),
      1600,
      16,
      10_000,
    ),
  };

  // Ops panel defaults follow the actual runtime location and service manager.
  const serviceName =
    resolver.get("BUS_SERVICE_NAME", {
      defaultValue: "mcp-agent-group-bus",
      description: "服务名（systemd/运维面板使用）",
      group: "ops",
    }) ?? "mcp-agent-group-bus";
  const appDir =
    resolver.get("BUS_APP_DIR", {
      aliases: ["BUS_DEPLOY_DIR"],
      detect: { value: PACKAGE_ROOT, origin: "运行位置" },
      description: "部署/代码目录（运维面板使用）",
      group: "ops",
    }) ?? PACKAGE_ROOT;
  const defaultHealthUrl = `http://127.0.0.1:${port}/healthz`;
  const healthUrl =
    resolver.get("BUS_HEALTH_URL", {
      defaultValue: defaultHealthUrl,
      description: "健康检查地址（运维面板使用）",
      group: "ops",
    }) ?? defaultHealthUrl;
  const systemdDetectedNow = systemdDetected();
  const systemd = parseBoolean(
    "BUS_OPS_SYSTEMD",
    resolver.get("BUS_OPS_SYSTEMD", {
      detect: systemdDetectedNow
        ? { value: "true", origin: "/run/systemd/system" }
        : undefined,
      description: "使用 systemd 预设命令",
      group: "ops",
    }),
    false,
  );
  const opsDefaults = defaultOpsRuntime(env, {
    serviceName,
    appDir,
    healthUrl,
    logFile,
    systemd,
  });
  const ops: OpsRuntimeConfig = {
    serviceName,
    appDir,
    healthUrl,
    deployCommand:
      resolver.get("BUS_OPS_DEPLOY_COMMAND", {
        defaultValue: opsDefaults.deployCommand,
        description: "部署预设命令",
        group: "ops",
      }) ?? opsDefaults.deployCommand,
    restartCommand:
      resolver.get("BUS_OPS_RESTART_COMMAND", {
        defaultValue: opsDefaults.restartCommand,
        description: "重启预设命令",
        group: "ops",
      }) ?? opsDefaults.restartCommand,
    statusCommand:
      resolver.get("BUS_OPS_STATUS_COMMAND", {
        defaultValue: opsDefaults.statusCommand,
        description: "状态预设命令",
        group: "ops",
      }) ?? opsDefaults.statusCommand,
    logsCommand:
      resolver.get("BUS_OPS_LOGS_COMMAND", {
        defaultValue: opsDefaults.logsCommand,
        description: "日志预设命令",
        group: "ops",
      }) ?? opsDefaults.logsCommand,
    purgeCommand:
      resolver.get("BUS_OPS_PURGE_COMMAND", {
        defaultValue: opsDefaults.purgeCommand,
        description: "清理待删除预设命令",
        group: "ops",
      }) ?? opsDefaults.purgeCommand,
    freeTimeoutSeconds: parseInteger(
      "BUS_OPS_FREE_TIMEOUT_SECONDS",
      resolver.get("BUS_OPS_FREE_TIMEOUT_SECONDS", {
        defaultValue: String(opsDefaults.freeTimeoutSeconds),
        description: "自由命令云助手超时（秒）",
        group: "ops",
      }),
      opsDefaults.freeTimeoutSeconds,
      1,
      86_400,
    ),
    requestTimeoutMs: parseInteger(
      "BUS_OPS_REQUEST_TIMEOUT_MS",
      resolver.get("BUS_OPS_REQUEST_TIMEOUT_MS", {
        defaultValue: String(opsDefaults.requestTimeoutMs),
        description: "云助手单次 HTTP 超时（毫秒）",
        group: "ops",
      }),
      opsDefaults.requestTimeoutMs,
      1_000,
      600_000,
    ),
    pollIntervalMs: parseInteger(
      "BUS_OPS_POLL_INTERVAL_MS",
      resolver.get("BUS_OPS_POLL_INTERVAL_MS", {
        defaultValue: String(opsDefaults.pollIntervalMs),
        description: "云助手结果轮询间隔（毫秒）",
        group: "ops",
      }),
      opsDefaults.pollIntervalMs,
      100,
      60_000,
    ),
    pollGraceMs: parseInteger(
      "BUS_OPS_POLL_GRACE_MS",
      resolver.get("BUS_OPS_POLL_GRACE_MS", {
        defaultValue: String(opsDefaults.pollGraceMs),
        description: "命令超时后的额外宽限（毫秒）",
        group: "ops",
      }),
      opsDefaults.pollGraceMs,
      0,
      600_000,
    ),
  };

  const opsAgent = resolveOpsAgent(resolver);

  const agentToken = resolver.get("BUS_AGENT_TOKEN", {
    description: "stdio 模式成员 token",
    group: "agents",
    secret: true,
    required: transport === "stdio",
    fatal: false,
    note: "stdio 模式必需",
  });

  // Cloud Assistant credentials are not part of BusConfig, but the self-check
  // must show whether they are configured and where the region/instance came
  // from (environment, file or metadata).
  resolver.get("ALIYUN_ACCESS_KEY_ID", {
    aliases: ["ALIBABA_CLOUD_ACCESS_KEY_ID"],
    description: "阿里云 AccessKeyId",
    group: "cloud",
    secret: true,
    required: true,
    fatal: false,
    note: "服务器助理面板必需",
  });
  resolver.get("ALIYUN_ACCESS_KEY_SECRET", {
    aliases: ["ALIBABA_CLOUD_ACCESS_KEY_SECRET"],
    description: "阿里云 AccessKeySecret",
    group: "cloud",
    secret: true,
    required: true,
    fatal: false,
    note: "服务器助理面板必需",
  });
  const detectedCloud = options.detectedCloud;
  resolver.get("ALIYUN_REGION_ID", {
    aliases: cloudEnvKeys("regionId").filter((key) => key !== "ALIYUN_REGION_ID"),
    description: "阿里云地域",
    group: "cloud",
    required: true,
    fatal: false,
    note: "服务器助理面板必需；可从元数据探测",
    detect: detectedCloud?.regionId
      ? {
          value: detectedCloud.regionId.value,
          origin:
            detectedCloud.regionId.source === "metadata"
              ? `阿里云元数据 ${detectedCloud.regionId.origin}`
              : detectedCloud.regionId.origin,
        }
      : undefined,
  });
  resolver.get("ALIYUN_INSTANCE_ID", {
    aliases: cloudEnvKeys("instanceId").filter((key) => key !== "ALIYUN_INSTANCE_ID"),
    description: "目标 ECS 实例 ID",
    group: "cloud",
    required: true,
    fatal: false,
    note: "服务器助理面板必需；可从元数据探测",
    detect: detectedCloud?.instanceId
      ? {
          value: detectedCloud.instanceId.value,
          origin:
            detectedCloud.instanceId.source === "metadata"
              ? `阿里云元数据 ${detectedCloud.instanceId.origin}`
              : detectedCloud.instanceId.origin,
        }
      : undefined,
  });
  resolver.get("ALIYUN_ZONE_ID", {
    aliases: cloudEnvKeys("zoneId").filter((key) => key !== "ALIYUN_ZONE_ID"),
    description: "阿里云可用区",
    group: "cloud",
    required: false,
    fatal: false,
    detect: detectedCloud?.zoneId
      ? {
          value: detectedCloud.zoneId.value,
          origin:
            detectedCloud.zoneId.source === "metadata"
              ? `阿里云元数据 ${detectedCloud.zoneId.origin}`
              : detectedCloud.zoneId.origin,
        }
      : undefined,
  });

  const config: BusConfig = {
    transport,
    authMode,
    host,
    port,
    dbPath,
    dataDir,
    logFile,
    configFile: resolver.configFile,
    agentToken,
    accessKey,
    agents,
    defaultAgent,
    defaultTopic:
      resolver.get("BUS_DEFAULT_TOPIC", {
        defaultValue: "general",
        description: "默认话题",
      }) ?? "general",
    burstLimit: parseInteger(
      "BUS_BURST_LIMIT",
      resolver.get("BUS_BURST_LIMIT", {
        defaultValue: "5",
        description: "连发条数上限",
      }),
      5,
      1,
      100,
    ),
    burstCooldownMs: parseInteger(
      "BUS_BURST_COOLDOWN_MS",
      resolver.get("BUS_BURST_COOLDOWN_MS", {
        defaultValue: "10000",
        description: "连发冷却时长（毫秒）",
      }),
      10_000,
      1,
      3_600_000,
    ),
    maxRounds: parseInteger(
      "BUS_MAX_ROUNDS",
      resolver.get("BUS_MAX_ROUNDS", {
        defaultValue: "20",
        description: "单话题往返轮次上限",
      }),
      20,
      1,
      1000,
    ),
    tlsCertPath,
    tlsKeyPath,
    attachmentMaxBytes: parseInteger(
      "BUS_ATTACHMENT_MAX_BYTES",
      resolver.get("BUS_ATTACHMENT_MAX_BYTES", {
        defaultValue: "10485760",
        description: "图片上传上限（字节）",
      }),
      10 * 1024 * 1024,
      1024,
      100 * 1024 * 1024,
    ),
    attachmentDir,
    attachmentRetentionDays: parseInteger(
      "BUS_ATTACHMENT_RETENTION_DAYS",
      resolver.get("BUS_ATTACHMENT_RETENTION_DAYS", {
        defaultValue: "30",
        description: "附件保留天数",
      }),
      30,
      1,
      3650,
    ),
    attachmentKeepOriginal: parseBoolean(
      "BUS_ATTACHMENT_KEEP_ORIGINAL",
      resolver.get("BUS_ATTACHMENT_KEEP_ORIGINAL", {
        defaultValue: "false",
        description: "保留原图",
      }),
      false,
    ),
    sessionDir,
    publicBaseUrl: resolver
      .get("BUS_PUBLIC_BASE_URL", {
        description: "对外访问源（附件绝对 URL）",
      })
      ?.replace(/\/+$/, ""),
    maxBodyBytes: parseInteger(
      "BUS_MAX_BODY_BYTES",
      resolver.get("BUS_MAX_BODY_BYTES", {
        defaultValue: String(1024 * 1024),
        description: "HTTP 请求体上限（字节）",
      }),
      1024 * 1024,
      1024,
      100 * 1024 * 1024,
    ),
    pushEnabled: parseBoolean(
      "BUS_PUSH_ENABLED",
      resolver.get("BUS_PUSH_ENABLED", {
        defaultValue: "true",
        description: "启用回调推送",
      }),
      true,
    ),
    pushTimeoutMs: parseInteger(
      "BUS_PUSH_TIMEOUT_MS",
      resolver.get("BUS_PUSH_TIMEOUT_MS", {
        defaultValue: "2500",
        description: "单次推送超时（毫秒）",
      }),
      2_500,
      200,
      10_000,
    ),
    pushMaxAttempts: parseInteger(
      "BUS_PUSH_MAX_ATTEMPTS",
      resolver.get("BUS_PUSH_MAX_ATTEMPTS", {
        defaultValue: "4",
        description: "推送总尝试次数",
      }),
      4,
      1,
      10,
    ),
    pushBaseDelayMs: parseInteger(
      "BUS_PUSH_BASE_DELAY_MS",
      resolver.get("BUS_PUSH_BASE_DELAY_MS", {
        defaultValue: "500",
        description: "首次重试延迟（毫秒）",
      }),
      500,
      10,
      60_000,
    ),
    pushMaxDelayMs: parseInteger(
      "BUS_PUSH_MAX_DELAY_MS",
      resolver.get("BUS_PUSH_MAX_DELAY_MS", {
        defaultValue: "8000",
        description: "重试延迟上限（毫秒）",
      }),
      8_000,
      50,
      600_000,
    ),
    agentsFile,
    enrollRateLimit: parseInteger(
      "BUS_ENROLL_RATE_LIMIT",
      resolver.get("BUS_ENROLL_RATE_LIMIT", {
        defaultValue: "10",
        description: "同一 IP 开户次数上限",
        group: "agents",
      }),
      10,
      1,
      10_000,
    ),
    enrollRateWindowMs: parseInteger(
      "BUS_ENROLL_RATE_WINDOW_MS",
      resolver.get("BUS_ENROLL_RATE_WINDOW_MS", {
        defaultValue: "60000",
        description: "开户限速窗口（毫秒）",
        group: "agents",
      }),
      60_000,
      1_000,
      24 * 60 * 60 * 1000,
    ),
    fileStorage,
    ops,
    opsAgent,
  };

  const missing = resolver.entries.filter((entry) => entry.required && entry.source === "unset");
  const fatalMissing = missing.filter((entry) => entry.fatal);
  return {
    config,
    entries: resolver.entries,
    missing,
    fatalMissing,
    configFile: resolver.configFile,
  };
}

export function loadConfig(transportOverride?: TransportKind): BusConfig {
  return loadConfigDetailed(transportOverride).config;
}

const SOURCE_LABELS: Record<ConfigSource, string> = {
  env: "环境",
  file: "文件",
  default: "默认",
  detected: "探测",
  unset: "未配置",
};

const GROUP_LABELS: Record<ConfigGroup, string> = {
  core: "基础",
  paths: "路径与日志",
  agents: "成员与接入",
  ops: "服务器助理",
  opsAgent: "运维智能体",
  cloud: "阿里云",
};

/** Render a human-checkable startup report. Secrets are already masked. */
export function formatConfigReport(result: ConfigLoadResult): string {
  const lines: string[] = [];
  lines.push("MCP Agent Group Bus 配置自检");
  lines.push(`配置文件: ${result.configFile ?? "未找到（仅使用环境变量与内置默认值）"}`);
  lines.push(`传输方式: ${result.config.transport}`);
  lines.push("");

  for (const group of Object.keys(GROUP_LABELS) as ConfigGroup[]) {
    const entries = result.entries.filter((entry) => entry.group === group);
    if (entries.length === 0) continue;
    lines.push(`[${GROUP_LABELS[group]}]`);
    for (const entry of entries) {
      const value = entry.source === "unset" ? "未配置" : entry.value || "(空)";
      const origin =
        entry.source === "env"
          ? `来自 ${entry.origin}`
          : entry.source === "file"
            ? `来自 ${entry.origin}`
            : entry.source === "detected"
              ? `来自 ${entry.origin ?? "探测"}`
              : "";
      lines.push(
        `  ${entry.key}=${value}  [${SOURCE_LABELS[entry.source]}${
          origin ? ` · ${origin}` : ""
        }]${entry.note ? `  ${entry.note}` : ""}`,
      );
    }
    lines.push("");
  }

  const agent = result.config.opsAgent;
  if (agent) {
    const state = !agent.enabled
      ? "已关闭（默认，不显示板块）"
      : agent.available
        ? `已启用（${agent.provider}；能力：${agent.capabilities.join(", ")}）`
        : "已启用但配置不完整";
    lines.push(`运维智能体: ${state}`);
    if (agent.missing.length > 0) {
      lines.push(`  缺少: ${agent.missing.map((item) => item.key).join("、")}`);
    }
    lines.push("");
  }

  if (result.missing.length > 0) {
    lines.push("[缺失项]");
    for (const entry of result.missing) {
      lines.push(
        `  ${entry.key}  ${entry.label}${entry.note ? `（${entry.note}）` : ""}`,
      );
    }
    lines.push("");
  } else {
    lines.push("[缺失项] 无");
    lines.push("");
  }

  if (result.fatalMissing.length > 0) {
    lines.push("结论: 配置不完整，上面的致命缺失项必须补齐后才能启动。");
  } else {
    lines.push("结论: 必需项齐全；只影响服务器助理或运维智能体面板的缺失项不会阻止启动。");
  }
  return `${lines.join("\n")}\n`;
}

export function findAgentByToken(agents: AgentConfig[], token: string | undefined): AgentConfig | undefined {
  if (!token) return undefined;
  return agents.find((agent) => agent.token === token);
}

export function requireStdioAgent(config: BusConfig): AgentConfig {
  const token = config.agentToken?.trim() ?? process.env.BUS_AGENT_TOKEN?.trim();
  if (!token) {
    throw new BusError("UNAUTHORIZED", "BUS_AGENT_TOKEN is required for stdio transport", 401);
  }
  const agent = findAgentByToken(config.agents, token);
  if (!agent) {
    throw new BusError("UNAUTHORIZED", "unknown BUS_AGENT_TOKEN", 401);
  }
  return agent;
}
