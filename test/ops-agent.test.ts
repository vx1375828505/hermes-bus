import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatConfigReport, loadConfigDetailed } from "../src/config.js";
import { MessageStore, openDatabase } from "../src/db.js";
import { createBusHttpServer } from "../src/http.js";
import {
  createOpsAgentProvider,
  describeOpsAgentUnavailable,
} from "../src/opsagent.js";
import { MessageService } from "../src/service.js";
import type { BusConfig, OpsAgentConfig } from "../src/types.js";

const ONE_AGENT = JSON.stringify([
  { id: "agent-a", name: "Agent A", token: "token-agent-a-000001" },
]);

function load(env: NodeJS.ProcessEnv) {
  return loadConfigDetailed("http", {
    env: { BUS_AGENTS: ONE_AGENT, ...env },
    skipConfigFile: true,
  });
}

function providerConfig(overrides: Partial<OpsAgentConfig> = {}): OpsAgentConfig {
  return {
    enabled: true,
    provider: "openai",
    capabilities: ["chat"],
    available: true,
    missing: [],
    systemPrompt: "test system prompt",
    timeoutMs: 5_000,
    maxOutputBytes: 1024 * 1024,
    openai: { baseUrl: "http://127.0.0.1:9/v1", model: "test-model" },
    ...overrides,
  };
}

type MockServer = {
  url: string;
  close: () => Promise<void>;
  requests: Array<{ url: string; headers: IncomingMessage["headers"]; body: string }>;
};

async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<MockServer> {
  const requests: MockServer["requests"] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      requests.push({ url: req.url ?? "", headers: req.headers, body });
      handler(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server failed to bind");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

let dir = "";
let busServer: Server | undefined;
let store: MessageStore | undefined;

afterEach(async () => {
  if (busServer) {
    const active = busServer;
    await new Promise<void>((resolve) => {
      active.close(() => resolve());
      active.closeAllConnections();
    });
    busServer = undefined;
  }
  store?.close();
  store = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
  vi.restoreAllMocks();
});

async function startBus(config: BusConfig): Promise<string> {
  store = new MessageStore(openDatabase(":memory:"));
  const service = new MessageService(store, config);
  busServer = createBusHttpServer(config, service);
  await new Promise<void>((resolve) => busServer!.listen(0, "127.0.0.1", resolve));
  const address = busServer.address();
  if (!address || typeof address === "string") throw new Error("bus failed to bind");
  return `http://127.0.0.1:${address.port}`;
}

function integrationConfig(env: NodeJS.ProcessEnv): BusConfig {
  dir = mkdtempSync(join(tmpdir(), "bus-agent-"));
  const config = load({
    ...env,
    BUS_DATA_DIR: dir,
    BUS_DB_PATH: ":memory:",
  }).config;
  config.host = "127.0.0.1";
  config.port = 0;
  return config;
}

describe("运维智能体配置", () => {
  it("默认关闭，未配置时板块隐藏且没有缺失项", () => {
    const result = load({});
    const agent = result.config.opsAgent!;
    expect(agent.enabled).toBe(false);
    expect(agent.available).toBe(false);
    expect(agent.missing).toEqual([]);
    const report = formatConfigReport(result);
    expect(report).toContain("运维智能体: 已关闭");
    expect(report).toContain("BUS_OPS_AGENT_ENABLED=false");
  });

  it("启用但没选通道时列出缺失项而不是崩溃", () => {
    const result = load({ BUS_OPS_AGENT_ENABLED: "true" });
    const agent = result.config.opsAgent!;
    expect(agent.enabled).toBe(true);
    expect(agent.available).toBe(false);
    expect(agent.missing.map((item) => item.key)).toContain("BUS_OPS_AGENT_PROVIDER");
    const report = formatConfigReport(result);
    expect(report).toContain("已启用但配置不完整");
    expect(report).toContain("缺少: BUS_OPS_AGENT_PROVIDER");
  });

  it("OpenAI 兼容通道配置完整时可用，密钥在自检里被打码", () => {
    const secret = "sk-test-secret-0123456789";
    const result = load({
      BUS_OPS_AGENT_ENABLED: "true",
      BUS_OPS_AGENT_PROVIDER: "openai",
      BUS_OPS_AGENT_BASE_URL: "http://127.0.0.1:11434/v1///",
      BUS_OPS_AGENT_MODEL: "qwen2.5",
      BUS_OPS_AGENT_API_KEY: secret,
    });
    const agent = result.config.opsAgent!;
    expect(agent.available).toBe(true);
    expect(agent.provider).toBe("openai");
    expect(agent.capabilities).toEqual(["chat"]);
    expect(agent.openai?.baseUrl).toBe("http://127.0.0.1:11434/v1");
    const report = formatConfigReport(result);
    expect(report).toContain("BUS_OPS_AGENT_API_KEY=********");
    expect(report).not.toContain(secret);
    expect(result.entries.find((entry) => entry.key === "BUS_OPS_AGENT_PROVIDER")?.source).toBe(
      "env",
    );
  });

  it("OpenAI 通道缺少 baseURL / model 时逐个列出", () => {
    const result = load({
      BUS_OPS_AGENT_ENABLED: "true",
      BUS_OPS_AGENT_PROVIDER: "openai",
    });
    const keys = result.config.opsAgent!.missing.map((item) => item.key);
    expect(keys).toContain("BUS_OPS_AGENT_BASE_URL");
    expect(keys).toContain("BUS_OPS_AGENT_MODEL");
    // apiKey 对本地 Ollama / vLLM 可选，不应被报缺失。
    expect(keys).not.toContain("BUS_OPS_AGENT_API_KEY");
  });

  it("命令行通道默认声明可执行命令的能力", () => {
    const result = load({
      BUS_OPS_AGENT_ENABLED: "true",
      BUS_OPS_AGENT_PROVIDER: "command",
      BUS_OPS_AGENT_COMMAND: "my-agent --print {prompt}",
    });
    const agent = result.config.opsAgent!;
    expect(agent.available).toBe(true);
    expect(agent.provider).toBe("command");
    expect(agent.capabilities).toEqual(["chat", "command"]);
    expect(agent.command?.template).toBe("my-agent --print {prompt}");
  });

  it("通道值无效时给出缺失提示而不是抛错", () => {
    const result = load({
      BUS_OPS_AGENT_ENABLED: "true",
      BUS_OPS_AGENT_PROVIDER: "vendor-x",
    });
    const agent = result.config.opsAgent!;
    expect(agent.available).toBe(false);
    expect(agent.missing.map((item) => item.key)).toContain("BUS_OPS_AGENT_PROVIDER");
    expect(formatConfigReport(result)).toContain("必须是 openai 或 command");
  });

  it("环境变量优先于配置文件，自检显示真实来源", () => {
    dir = mkdtempSync(join(tmpdir(), "bus-agent-config-"));
    const path = join(dir, "bus.config.json");
    writeFileSync(
      path,
      JSON.stringify({
        BUS_AGENTS: ONE_AGENT,
        BUS_OPS_AGENT_ENABLED: "true",
        BUS_OPS_AGENT_PROVIDER: "command",
        BUS_OPS_AGENT_COMMAND: "file-agent {prompt}",
        BUS_OPS_AGENT_SYSTEM_PROMPT: "from file",
      }),
      "utf8",
    );
    const result = loadConfigDetailed("http", {
      configFile: path,
      env: {
        BUS_OPS_AGENT_COMMAND: "env-agent {prompt}",
      },
    });
    const command = result.entries.find((entry) => entry.key === "BUS_OPS_AGENT_COMMAND");
    const prompt = result.entries.find((entry) => entry.key === "BUS_OPS_AGENT_SYSTEM_PROMPT");
    expect(command?.source).toBe("env");
    expect(command?.origin).toBe("BUS_OPS_AGENT_COMMAND");
    expect(prompt?.source).toBe("file");
    expect(prompt?.origin).toBe(path);
  });
});

describe("运维智能体提供者", () => {
  it("OpenAI 兼容通道发送提示词与上下文并读取回复", async () => {
    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "  deploy looks healthy  " } }],
        }),
      );
    });
    try {
      const provider = createOpsAgentProvider(
        providerConfig({
          openai: {
            baseUrl: `${upstream.url}/v1/`,
            model: "test-model",
            apiKey: "sk-provider-secret",
          },
        }),
      )!;
      const reply = await provider.complete({
        prompt: "check status",
        context: { room_id: "dm_1", task_id: "task-1" },
        history: [{ role: "user", content: "hi" }],
      });
      expect(reply.content).toBe("deploy looks healthy");
      expect(reply.provider).toBe("openai");
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0].url).toBe("/v1/chat/completions");
      expect(upstream.requests[0].headers.authorization).toBe("Bearer sk-provider-secret");
      const body = JSON.parse(upstream.requests[0].body) as {
        model: string;
        messages: Array<{ role: string; content: string }>;
      };
      expect(body.model).toBe("test-model");
      const joined = body.messages.map((item) => item.content).join("\n");
      expect(joined).toContain("test system prompt");
      expect(joined).toContain("room_id: dm_1");
      expect(joined).toContain("check status");
    } finally {
      await upstream.close();
    }
  });

  it("OpenAI 兼容通道报错时打码密钥", async () => {
    const secret = "sk-leaked-secret-abcdef";
    const upstream = await startMockServer((_req, res) => {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end(`invalid key ${secret}`);
    });
    try {
      const provider = createOpsAgentProvider(
        providerConfig({
          openai: { baseUrl: `${upstream.url}/v1`, model: "m", apiKey: secret },
        }),
      )!;
      await expect(provider.complete({ prompt: "hello" })).rejects.toMatchObject({
        httpStatus: 502,
      });
      await provider.complete({ prompt: "hello" }).catch((error: Error) => {
        expect(error.message).not.toContain(secret);
        expect(error.message).toContain("[redacted]");
      });
    } finally {
      await upstream.close();
    }
  });

  it("命令行通道把提示词代入模板并取标准输出", async () => {
    const provider = createOpsAgentProvider(
      providerConfig({
        provider: "command",
        capabilities: ["chat", "command"],
        openai: undefined,
        command: { template: "printf 'reply:%s' {prompt}" },
      }),
    )!;
    const reply = await provider.complete({ prompt: "hello 'world'" });
    expect(reply.content).toBe("reply:hello 'world'");
    expect(reply.provider).toBe("command");
  });

  it("命令行通道没有占位符时从标准输入喂提示词", async () => {
    const provider = createOpsAgentProvider(
      providerConfig({
        provider: "command",
        openai: undefined,
        command: { template: "cat" },
      }),
    )!;
    const reply = await provider.complete({ prompt: "from-stdin" });
    expect(reply.content).toBe("from-stdin");
  });

  it("命令行通道非零退出时返回错误与 stderr", async () => {
    const provider = createOpsAgentProvider(
      providerConfig({
        provider: "command",
        openai: undefined,
        command: { template: "echo boom >&2; exit 7" },
      }),
    )!;
    await expect(provider.complete({ prompt: "x" })).rejects.toMatchObject({
      httpStatus: 502,
    });
    await provider.complete({ prompt: "x" }).catch((error: Error) => {
      expect(error.message).toContain("7");
      expect(error.message).toContain("boom");
    });
  });

  it("未启用或不完整时不创建提供者，并说明缺什么", () => {
    expect(createOpsAgentProvider(undefined)).toBeUndefined();
    expect(createOpsAgentProvider(providerConfig({ enabled: false }))).toBeUndefined();
    const incomplete = providerConfig({
      enabled: true,
      available: false,
      missing: [{ key: "BUS_OPS_AGENT_BASE_URL", label: "baseURL" }],
    });
    expect(createOpsAgentProvider(incomplete)).toBeUndefined();
    expect(describeOpsAgentUnavailable(incomplete)).toEqual({
      message: "运维智能体配置不完整，缺少：BUS_OPS_AGENT_BASE_URL",
      missing: ["BUS_OPS_AGENT_BASE_URL"],
    });
    expect(describeOpsAgentUnavailable(undefined)).toEqual({
      message: "运维智能体未启用",
      missing: [],
    });
  });
});

describe("运维智能体 HTTP 接口与保密", () => {
  it("未配置时 /api/meta 标记为未启用，聊天接口返回缺失说明", async () => {
    const config = integrationConfig({});
    const baseUrl = await startBus(config);
    const meta = (await fetch(`${baseUrl}/api/meta`).then((response) => response.json())) as {
      ops_agent: { enabled: boolean; available: boolean; missing: string[] };
    };
    expect(meta.ops_agent).toEqual({
      enabled: false,
      available: false,
      provider: null,
      capabilities: [],
      missing: [],
    });
    const response = await fetch(`${baseUrl}/api/ops/agent/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hello" }),
    });
    expect(response.status).toBe(503);
    const payload = (await response.json()) as {
      error: { message: string; details: { missing: string[] } };
    };
    expect(payload.error.message).toContain("未启用");
    expect(payload.error.details.missing).toEqual([]);
  });

  it("启用但缺配置时返回 503 并列出缺失键名", async () => {
    const config = integrationConfig({
      BUS_OPS_AGENT_ENABLED: "true",
      BUS_OPS_AGENT_PROVIDER: "openai",
      BUS_OPS_AGENT_MODEL: "m",
    });
    const baseUrl = await startBus(config);
    const response = await fetch(`${baseUrl}/api/ops/agent/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hello" }),
    });
    expect(response.status).toBe(503);
    const payload = (await response.json()) as {
      error: { message: string; details: { missing: string[] } };
    };
    expect(payload.error.details.missing).toContain("BUS_OPS_AGENT_BASE_URL");
    expect(payload.error.message).toContain("BUS_OPS_AGENT_BASE_URL");
  });

  it("配置完整时对话可用，密钥不出现在响应或日志里", async () => {
    const secret = "sk-http-secret-0123456789";
    const upstream = await startMockServer((req, res) => {
      // 故意把密钥写进上游错误，验证总线会打码。
      if (req.headers.authorization !== `Bearer ${secret}`) {
        res.writeHead(401).end("bad auth");
        return;
      }
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`upstream failed for ${secret}`);
    });
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      const config = integrationConfig({
        BUS_OPS_AGENT_ENABLED: "true",
        BUS_OPS_AGENT_PROVIDER: "openai",
        BUS_OPS_AGENT_BASE_URL: `${upstream.url}/v1`,
        BUS_OPS_AGENT_MODEL: "m",
        BUS_OPS_AGENT_API_KEY: secret,
      });
      const baseUrl = await startBus(config);

      const metaResponse = await fetch(`${baseUrl}/api/meta`);
      const metaText = await metaResponse.text();
      expect(metaText).toContain('"enabled":true');
      expect(metaText).not.toContain(secret);
      expect(metaText).not.toContain("upstream");

      const chat = await fetch(`${baseUrl}/api/ops/agent/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "status?" }),
      });
      expect(chat.status).toBe(502);
      const chatText = await chat.text();
      expect(chatText).not.toContain(secret);
      expect(chatText).toContain("[redacted]");

      const allLogs = writes.join("");
      expect(allLogs).not.toContain(secret);
      expect(allLogs).toContain("ops_agent_failed");
    } finally {
      spy.mockRestore();
      await upstream.close();
    }
  });

  it("成功回复不包含密钥与上游细节", async () => {
    const secret = "sk-success-secret-0123456789";
    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "all good" } }] }));
    });
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      const config = integrationConfig({
        BUS_OPS_AGENT_ENABLED: "true",
        BUS_OPS_AGENT_PROVIDER: "openai",
        BUS_OPS_AGENT_BASE_URL: `${upstream.url}/v1`,
        BUS_OPS_AGENT_MODEL: "m",
        BUS_OPS_AGENT_API_KEY: secret,
      });
      const baseUrl = await startBus(config);
      const response = await fetch(`${baseUrl}/api/ops/agent/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "status?" }),
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain("all good");
      expect(text).not.toContain(secret);
      expect(writes.join("")).not.toContain(secret);
    } finally {
      spy.mockRestore();
      await upstream.close();
    }
  });

  it("网页板块默认隐藏，只有 /api/meta 说启用时才显示", () => {
    const html = readFileSync(join(process.cwd(), "web", "index.html"), "utf8");
    const nav = /<button[^>]*id="navOpsAgent"[^>]*>/.exec(html)?.[0] ?? "";
    expect(nav).toContain("hidden");
    const app = readFileSync(join(process.cwd(), "web", "app.js"), "utf8");
    expect(app).toContain("els.navOpsAgent.hidden = !enabled");
    expect(app).toContain("applyOpsAgentMeta(meta.ops_agent)");
  });
});
