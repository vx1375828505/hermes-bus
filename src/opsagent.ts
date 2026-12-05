import { spawn } from "node:child_process";
import { BusError } from "./errors.js";
import type {
  OpsAgentCapability,
  OpsAgentConfig,
  OpsAgentProviderKind,
} from "./types.js";

/**
 * Pluggable ops-agent layer.
 *
 * The bus itself never hard-codes a vendor or a specific agent. A provider is
 * selected purely from configuration and implements this small interface:
 * given a prompt (plus optional session/task context) it returns a reply.
 *
 * `capabilities` tells callers whether the provider can also execute server
 * commands ("command") or is conversation-only ("chat"). Nothing in this file
 * knows about OpenAI, OpenClaw, Claude Code or any other brand; those are just
 * values of the generic OpenAI-compatible / command channels.
 */

export type OpsAgentMessage = {
  role: "user" | "assistant";
  content: string;
};

export type OpsAgentRequest = {
  prompt: string;
  /** Session/task context such as room_id, topic_id, task_id, ... */
  context?: Record<string, unknown>;
  /** Optional prior turns. Only the last 20 are used. */
  history?: OpsAgentMessage[];
};

export type OpsAgentReply = {
  content: string;
  provider: OpsAgentProviderKind;
  model?: string;
};

export type OpsAgentCompleteOptions = {
  signal?: AbortSignal;
};

export interface OpsAgentProvider {
  readonly provider: OpsAgentProviderKind;
  readonly capabilities: readonly OpsAgentCapability[];
  complete(
    request: OpsAgentRequest,
    options?: OpsAgentCompleteOptions,
  ): Promise<OpsAgentReply>;
}

const MAX_HISTORY_MESSAGES = 20;
const MAX_ERROR_DETAIL = 500;
const MAX_STDERR_BYTES = 4096;

export function redactOpsAgentSecrets(
  text: string,
  secrets: Array<string | undefined>,
): string {
  let result = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      result = result.split(secret).join("[redacted]");
    }
  }
  return result;
}

function normalizeRequest(request: OpsAgentRequest): {
  prompt: string;
  contextText: string;
  history: OpsAgentMessage[];
} {
  const prompt = typeof request.prompt === "string" ? request.prompt.trim() : "";
  if (!prompt) {
    throw new BusError("INVALID_ARGUMENT", "prompt must be a non-empty string");
  }
  const contextText = formatContext(request.context);
  const history: OpsAgentMessage[] = [];
  if (Array.isArray(request.history)) {
    for (const item of request.history.slice(-MAX_HISTORY_MESSAGES)) {
      if (!item || typeof item.content !== "string") continue;
      if (item.role !== "user" && item.role !== "assistant") continue;
      history.push({ role: item.role, content: item.content });
    }
  }
  return { prompt, contextText, history };
}

function formatContext(context: Record<string, unknown> | undefined): string {
  if (!context) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(context)) {
    if (value === undefined || value === null || value === "") continue;
    parts.push(`${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  }
  return parts.join("\n");
}

function truncateBytes(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return value;
  return buffer.subarray(0, maxBytes).toString("utf8");
}

/**
 * OpenAI-compatible provider. Works with hosted APIs as well as local
 * Ollama / vLLM OpenAI endpoints because only `{baseUrl}/chat/completions` is
 * assumed. The API key is optional for local servers and is never logged.
 */
class OpenAICompatibleProvider implements OpsAgentProvider {
  readonly provider = "openai" as const;
  readonly capabilities: readonly OpsAgentCapability[];
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly systemPrompt: string;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;

  constructor(config: OpsAgentConfig) {
    if (!config.openai) {
      throw new BusError("INTERNAL", "openai provider is missing its settings", 500);
    }
    this.baseUrl = config.openai.baseUrl.replace(/\/+$/, "");
    this.model = config.openai.model;
    this.apiKey = config.openai.apiKey;
    this.systemPrompt = config.systemPrompt;
    this.timeoutMs = config.timeoutMs;
    this.maxOutputBytes = config.maxOutputBytes;
    this.capabilities = config.capabilities;
  }

  async complete(
    request: OpsAgentRequest,
    options: OpsAgentCompleteOptions = {},
  ): Promise<OpsAgentReply> {
    const { prompt, contextText, history } = normalizeRequest(request);
    const messages: Array<{ role: string; content: string }> = [];
    if (this.systemPrompt) {
      messages.push({ role: "system", content: this.systemPrompt });
    }
    if (contextText) {
      messages.push({ role: "system", content: `任务上下文：\n${contextText}` });
    }
    for (const item of history) messages.push(item);
    messages.push({ role: "user", content: prompt });

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const onAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let response: Response | undefined;
    let raw = "";
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: this.model, messages, stream: false }),
        signal: controller.signal,
      });
      // Keep the timeout active while reading the body too.
      raw = await response.text();
    } catch (error) {
      if (timedOut) {
        throw new BusError(
          "INTERNAL",
          `运维智能体请求超时（${Math.round(this.timeoutMs / 1000)} 秒）`,
          504,
        );
      }
      throw new BusError(
        "INTERNAL",
        this.sanitize(
          `无法连接运维智能体接口：${error instanceof Error ? error.message : "unknown error"}`,
        ),
        502,
      );
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }

    if (!response) {
      throw new BusError("INTERNAL", "运维智能体接口没有返回响应", 502);
    }
    if (!response.ok) {
      throw new BusError(
        "INTERNAL",
        this.sanitize(
          `运维智能体接口返回 HTTP ${response.status}：${truncateBytes(raw, MAX_ERROR_DETAIL)}`,
        ),
        502,
        { status: response.status },
      );
    }

    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new BusError(
        "INTERNAL",
        this.sanitize("运维智能体接口返回的不是 JSON"),
        502,
      );
    }

    const content = extractOpenAIContent(payload);
    if (typeof content !== "string") {
      throw new BusError(
        "INTERNAL",
        this.sanitize("运维智能体接口没有返回 choices[0].message.content"),
        502,
      );
    }
    return {
      content: truncateBytes(content.trim(), this.maxOutputBytes),
      provider: this.provider,
      model: this.model,
    };
  }

  private sanitize(text: string): string {
    return redactOpsAgentSecrets(text, [this.apiKey]);
  }
}

function extractOpenAIContent(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const message = (choices[0] as { message?: unknown })?.message;
  if (!message || typeof message !== "object") return undefined;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  // Some OpenAI-compatible servers return content as an array of parts.
  if (Array.isArray(content)) {
    const text = content
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("");
    return text || undefined;
  }
  return undefined;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Command-line provider: a trusted command template receives the prompt and
 * its stdout becomes the reply. `{prompt}` is substituted with a shell-quoted
 * value; without the placeholder the prompt is written to stdin. The prompt is
 * also exported as OPS_AGENT_PROMPT for CLIs that read environment variables.
 */
class CommandAgentProvider implements OpsAgentProvider {
  readonly provider = "command" as const;
  readonly capabilities: readonly OpsAgentCapability[];
  private readonly template: string;
  private readonly cwd?: string;
  private readonly systemPrompt: string;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;

  constructor(config: OpsAgentConfig) {
    if (!config.command) {
      throw new BusError("INTERNAL", "command provider is missing its template", 500);
    }
    this.template = config.command.template;
    this.cwd = config.command.cwd;
    this.systemPrompt = config.systemPrompt;
    this.timeoutMs = config.timeoutMs;
    this.maxOutputBytes = config.maxOutputBytes;
    this.capabilities = config.capabilities;
  }

  complete(
    request: OpsAgentRequest,
    options: OpsAgentCompleteOptions = {},
  ): Promise<OpsAgentReply> {
    const { prompt, contextText } = normalizeRequest(request);
    const usesPlaceholder = this.template.includes("{prompt}");
    const commandLine = usesPlaceholder
      ? this.template.replaceAll("{prompt}", shellQuote(prompt))
      : this.template;

    return new Promise<OpsAgentReply>((resolve, reject) => {
      // Never pass our own API key to a child process; a CLI agent may dump env.
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.BUS_OPS_AGENT_API_KEY;
      env.OPS_AGENT_PROMPT = prompt;
      env.OPS_AGENT_SYSTEM_PROMPT = this.systemPrompt;
      if (contextText) env.OPS_AGENT_CONTEXT = contextText;

      const child = spawn(commandLine, {
        shell: true,
        cwd: this.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const stdout: Buffer[] = [];
      let stdoutBytes = 0;
      let stderr = "";
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, this.timeoutMs);
      const onAbort = () => child.kill("SIGKILL");
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else {
          const content = Buffer.concat(stdout).toString("utf8").trim();
          if (!content) {
            reject(new BusError("INTERNAL", "运维智能体命令执行成功但没有输出", 502));
            return;
          }
          resolve({ content, provider: this.provider });
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBytes >= this.maxOutputBytes) return;
        const take = chunk.subarray(0, this.maxOutputBytes - stdoutBytes);
        stdout.push(take);
        stdoutBytes += take.length;
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length >= MAX_STDERR_BYTES) return;
        stderr += chunk.toString("utf8").slice(0, MAX_STDERR_BYTES - stderr.length);
      });

      child.on("error", (error) => {
        finish(
          new BusError(
            "INTERNAL",
            `无法启动运维智能体命令：${error.message}`,
            502,
          ),
        );
      });
      child.on("close", (code) => {
        if (timedOut) {
          finish(
            new BusError(
              "INTERNAL",
              `运维智能体命令超时（${Math.round(this.timeoutMs / 1000)} 秒）`,
              504,
            ),
          );
          return;
        }
        if (code !== 0) {
          const detail = stderr.trim()
            ? `：${truncateBytes(stderr.trim(), MAX_ERROR_DETAIL)}`
            : "";
          finish(
            new BusError(
              "INTERNAL",
              `运维智能体命令退出码 ${code ?? "unknown"}${detail}`,
              502,
            ),
          );
          return;
        }
        finish();
      });

      if (child.stdin) {
        child.stdin.on("error", () => undefined);
        child.stdin.end(usesPlaceholder ? "" : prompt);
      }
    });
  }
}

/** Build a provider only when the config is enabled and complete. */
export function createOpsAgentProvider(
  config: OpsAgentConfig | undefined,
): OpsAgentProvider | undefined {
  if (!config || !config.enabled || !config.available) return undefined;
  if (config.provider === "openai") return new OpenAICompatibleProvider(config);
  if (config.provider === "command") return new CommandAgentProvider(config);
  return undefined;
}

/** Human-readable reason used by the API when the provider is unavailable. */
export function describeOpsAgentUnavailable(
  config: OpsAgentConfig | undefined,
): { message: string; missing: string[] } {
  if (!config || !config.enabled) {
    return { message: "运维智能体未启用", missing: [] };
  }
  const missing = config.missing.map((item) => item.key);
  if (missing.length === 0) {
    return { message: "运维智能体配置不完整", missing };
  }
  return {
    message: `运维智能体配置不完整，缺少：${missing.join("、")}`,
    missing,
  };
}
