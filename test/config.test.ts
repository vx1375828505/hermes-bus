import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAliyunCredentials } from "../src/cloudassist.js";
import { formatConfigReport, loadConfig, loadConfigDetailed } from "../src/config.js";
import { detectCloudContext } from "../src/detect.js";
import { BusError } from "../src/errors.js";

const ONE_AGENT = JSON.stringify([
  { id: "agent-a", name: "Agent A", token: "token-agent-a-000001" },
]);

const TWO_AGENTS = JSON.stringify([
  { id: "agent-a", name: "Agent A", token: "token-agent-a-000001" },
  { id: "agent-b", name: "Agent B", token: "token-agent-b-000002" },
]);

const EMPTY_TOKEN_AGENT = JSON.stringify([
  { id: "agent-a", name: "Agent A", token: "" },
]);

beforeEach(() => {
  vi.stubEnv("BUS_AGENTS", ONE_AGENT);
  vi.stubEnv("BUS_AUTH_MODE", "");
  vi.stubEnv("BUS_ACCESS_KEY", "");
  vi.stubEnv("BUS_DEFAULT_AGENT", "");
  vi.stubEnv("BUS_TLS_CERT", "");
  vi.stubEnv("BUS_TLS_KEY", "");
  vi.stubEnv("BUS_ATTACHMENT_DIR", "");
  vi.stubEnv("BUS_ATTACHMENT_MAX_BYTES", "");
  vi.stubEnv("BUS_ATTACHMENT_RETENTION_DAYS", "");
  vi.stubEnv("BUS_ATTACHMENT_KEEP_ORIGINAL", "");
  vi.stubEnv("BUS_PUBLIC_BASE_URL", "");
  vi.stubEnv("BUS_BURST_LIMIT", "");
  vi.stubEnv("BUS_BURST_COOLDOWN_MS", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("auth mode configuration", () => {
  it("defaults to none mode and selects the only agent as the tokenless identity", () => {
    const config = loadConfig("http");
    expect(config.authMode).toBe("none");
    expect(config.accessKey).toBeUndefined();
    expect(config.defaultAgent?.id).toBe("agent-a");
  });

  it("loads password mode with a valid access key", () => {
    vi.stubEnv("BUS_AUTH_MODE", "password");
    vi.stubEnv("BUS_ACCESS_KEY", "test-access-key-0123456789");
    const config = loadConfig("http");
    expect(config.authMode).toBe("password");
    expect(config.accessKey).toBe("test-access-key-0123456789");
  });

  it("rejects password mode without an access key", () => {
    vi.stubEnv("BUS_AUTH_MODE", "password");
    expect(() => loadConfig("http")).toThrow(BusError);
  });

  it("rejects an access key when password mode is not explicitly enabled", () => {
    vi.stubEnv("BUS_ACCESS_KEY", "test-access-key-0123456789");
    expect(() => loadConfig("http")).toThrow(BusError);
  });

  it("rejects an access key in explicit none mode", () => {
    vi.stubEnv("BUS_AUTH_MODE", "none");
    vi.stubEnv("BUS_ACCESS_KEY", "test-access-key-0123456789");
    expect(() => loadConfig("http")).toThrow(BusError);
  });

  it("rejects an unknown auth mode", () => {
    vi.stubEnv("BUS_AUTH_MODE", "off");
    expect(() => loadConfig("http")).toThrow(BusError);
  });

  it("leaves no tokenless identity when multiple agents are configured", () => {
    vi.stubEnv("BUS_AGENTS", TWO_AGENTS);
    expect(loadConfig("http").defaultAgent).toBeUndefined();
  });

  it("resolves an explicit default agent for tokenless requests", () => {
    vi.stubEnv("BUS_AGENTS", TWO_AGENTS);
    vi.stubEnv("BUS_DEFAULT_AGENT", "agent-b");
    expect(loadConfig("http").defaultAgent?.id).toBe("agent-b");
  });

  it("rejects an unknown default agent", () => {
    vi.stubEnv("BUS_AGENTS", TWO_AGENTS);
    vi.stubEnv("BUS_DEFAULT_AGENT", "agent-c");
    expect(() => loadConfig("http")).toThrow(BusError);
  });

  it("allows an empty agent token in none mode", () => {
    vi.stubEnv("BUS_AGENTS", EMPTY_TOKEN_AGENT);
    const config = loadConfig("http");
    expect(config.authMode).toBe("none");
    expect(config.defaultAgent?.id).toBe("agent-a");
  });

  it("rejects an empty agent token in password mode", () => {
    vi.stubEnv("BUS_AGENTS", EMPTY_TOKEN_AGENT);
    vi.stubEnv("BUS_AUTH_MODE", "password");
    vi.stubEnv("BUS_ACCESS_KEY", "test-access-key-0123456789");
    expect(() => loadConfig("http")).toThrow(BusError);
  });
});

describe("burst rate limit configuration", () => {
  it("defaults to 5 consecutive messages and a 10s cooldown", () => {
    const config = loadConfig("http");
    expect(config.burstLimit).toBe(5);
    expect(config.burstCooldownMs).toBe(10_000);
  });

  it("reads the threshold and cooldown from environment variables", () => {
    vi.stubEnv("BUS_BURST_LIMIT", "3");
    vi.stubEnv("BUS_BURST_COOLDOWN_MS", "2500");
    const config = loadConfig("http");
    expect(config.burstLimit).toBe(3);
    expect(config.burstCooldownMs).toBe(2500);
  });

  it("rejects a non-positive cooldown", () => {
    vi.stubEnv("BUS_BURST_COOLDOWN_MS", "0");
    expect(() => loadConfig("http")).toThrow(BusError);
  });
});

describe("push callback configuration", () => {
  it("parses a callback URL and keeps it on the agent", () => {
    vi.stubEnv(
      "BUS_AGENTS",
      JSON.stringify([
        {
          id: "agent-a",
          name: "Agent A",
          token: "token-agent-a-000001",
          callback_url: "http://127.0.0.1:8788/push",
        },
      ]),
    );
    const config = loadConfig("http");
    expect(config.agents[0].callbackUrl).toBe("http://127.0.0.1:8788/push");
    expect(config.pushEnabled).toBe(true);
    expect(config.pushTimeoutMs).toBe(2500);
    expect(config.pushMaxAttempts).toBe(4);
  });

  it("parses a unix socket callback and a per-agent secret", () => {
    vi.stubEnv(
      "BUS_AGENTS",
      JSON.stringify([
        {
          id: "agent-a",
          name: "Agent A",
          token: "token-agent-a-000001",
          callback_socket: "/run/agent-a/push.sock",
          callback_secret: "agent-secret-0123456789",
        },
      ]),
    );
    const config = loadConfig("http");
    expect(config.agents[0].callbackSocket).toBe("/run/agent-a/push.sock");
    expect(config.agents[0].callbackSecret).toBe("agent-secret-0123456789");
  });

  it("rejects both callback_url and callback_socket on the same agent", () => {
    vi.stubEnv(
      "BUS_AGENTS",
      JSON.stringify([
        {
          id: "agent-a",
          name: "Agent A",
          token: "token-agent-a-000001",
          callback_url: "http://127.0.0.1:8788/push",
          callback_socket: "/run/agent-a/push.sock",
        },
      ]),
    );
    expect(() => loadConfig("http")).toThrow(BusError);
  });

  it("rejects a callback that has no usable signing secret", () => {
    vi.stubEnv(
      "BUS_AGENTS",
      JSON.stringify([
        {
          id: "agent-a",
          name: "Agent A",
          token: "",
          callback_url: "http://127.0.0.1:8788/push",
        },
      ]),
    );
    expect(() => loadConfig("http")).toThrow(BusError);
  });

  it("reads push retry tuning from environment variables", () => {
    vi.stubEnv("BUS_PUSH_ENABLED", "false");
    vi.stubEnv("BUS_PUSH_TIMEOUT_MS", "1500");
    vi.stubEnv("BUS_PUSH_MAX_ATTEMPTS", "3");
    vi.stubEnv("BUS_PUSH_BASE_DELAY_MS", "100");
    vi.stubEnv("BUS_PUSH_MAX_DELAY_MS", "1000");
    const config = loadConfig("http");
    expect(config.pushEnabled).toBe(false);
    expect(config.pushTimeoutMs).toBe(1500);
    expect(config.pushMaxAttempts).toBe(3);
    expect(config.pushBaseDelayMs).toBe(100);
    expect(config.pushMaxDelayMs).toBe(1000);
  });
});

describe("configuration priority", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bus-config-"));
  });

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(values: Record<string, unknown>): string {
    const path = join(dir, "bus.config.json");
    writeFileSync(path, JSON.stringify(values), "utf8");
    return path;
  }

  it("uses the local config file when an environment variable is absent", () => {
    const path = writeConfig({
      BUS_AGENTS: ONE_AGENT,
      BUS_PORT: 9010,
      BUS_HOST: "0.0.0.0",
      BUS_DATA_DIR: join(dir, "data"),
    });
    const result = loadConfigDetailed("http", { configFile: path, env: {} });
    expect(result.config.port).toBe(9010);
    expect(result.config.host).toBe("0.0.0.0");
    expect(result.config.dbPath).toBe(join(dir, "data", "bus.db"));
    expect(result.config.attachmentDir).toBe(join(dir, "data", "attachments"));
    expect(result.config.sessionDir).toBe(join(dir, "data", "sessions"));
    expect(result.config.fileStorage.rootDir).toBe(join(dir, "data", "files"));
    expect(result.config.configFile).toBe(path);
    const port = result.entries.find((entry) => entry.key === "BUS_PORT");
    expect(port?.source).toBe("file");
    expect(port?.origin).toBe(path);
  });

  it("lets environment variables win over the local config file", () => {
    const path = writeConfig({
      BUS_AGENTS: ONE_AGENT,
      BUS_PORT: 9010,
      BUS_HOST: "0.0.0.0",
    });
    const result = loadConfigDetailed("http", {
      configFile: path,
      env: { BUS_PORT: "9020" },
    });
    expect(result.config.port).toBe(9020);
    expect(result.config.host).toBe("0.0.0.0");
    expect(
      result.entries.find((entry) => entry.key === "BUS_PORT")?.source,
    ).toBe("env");
    expect(
      result.entries.find((entry) => entry.key === "BUS_HOST")?.source,
    ).toBe("file");
  });

  it("falls back to generic defaults that are not tied to one machine", () => {
    const result = loadConfigDetailed("http", {
      env: { BUS_AGENTS: ONE_AGENT },
      skipConfigFile: true,
    });
    expect(result.config.host).toBe("127.0.0.1");
    expect(result.config.port).toBe(8787);
    expect(result.config.dataDir).toBe("./data");
    expect(result.config.dbPath).toBe(join("./data", "bus.db"));
    expect(result.config.attachmentDir).toBe(join("./data", "attachments"));
    expect(result.config.sessionDir).toBe(join("./data", "sessions"));
    expect(result.config.fileStorage.rootDir).toBe(join("./data", "files"));
    expect(JSON.stringify(result.config)).not.toContain("/opt/");
    expect(
      result.entries.find((entry) => entry.key === "BUS_PORT")?.source,
    ).toBe("default");
    expect(formatConfigReport(result)).toContain("BUS_PORT=8787");
  });

  it("rejects an explicitly configured file that cannot be read", () => {
    expect(() =>
      loadConfigDetailed("http", {
        configFile: join(dir, "missing.json"),
        env: { BUS_AGENTS: ONE_AGENT },
      }),
    ).toThrow(BusError);
  });

  it("supports dotenv files when explicitly selected", () => {
    const path = join(dir, ".env");
    writeFileSync(
      path,
      `BUS_AGENTS='${ONE_AGENT}'\nBUS_PORT=9030\nBUS_HOST="0.0.0.0"\n`,
      "utf8",
    );
    const result = loadConfigDetailed("http", { configFile: path, env: {} });
    expect(result.config.port).toBe(9030);
    expect(result.config.host).toBe("0.0.0.0");
    expect(result.config.agents[0].id).toBe("agent-a");
  });
});

describe("cloud value detection", () => {
  it("prefers EC2-style environment variables over metadata", async () => {
    const cloud = await detectCloudContext({
      env: { ECS_REGION_ID: "cn-env", EC2_INSTANCE_ID: "i-env" },
      fetch: async () => {
        throw new Error("metadata unavailable");
      },
    });
    expect(cloud.regionId).toMatchObject({ value: "cn-env", source: "env", origin: "ECS_REGION_ID" });
    expect(cloud.instanceId).toMatchObject({ value: "i-env", source: "env", origin: "EC2_INSTANCE_ID" });
    expect(cloud.metadataReachable).toBe(false);
  });

  it("falls back to Aliyun metadata when environment variables are absent", async () => {
    const cloud = await detectCloudContext({
      env: {},
      fetch: async (url) => ({
        ok: true,
        status: 200,
        text: async () =>
          url.endsWith("/region-id")
            ? "cn-meta"
            : url.endsWith("/instance-id")
              ? "i-meta"
              : "cn-meta-a",
      }),
    });
    expect(cloud.regionId).toMatchObject({ value: "cn-meta", source: "metadata" });
    expect(cloud.instanceId).toMatchObject({ value: "i-meta", source: "metadata" });
    expect(cloud.zoneId).toMatchObject({ value: "cn-meta-a", source: "metadata" });
    expect(cloud.metadataReachable).toBe(true);
  });

  it("reports unconfigured instead of guessing when metadata is unavailable", async () => {
    const cloud = await detectCloudContext({
      env: {},
      fetch: async () => ({ ok: false, status: 404, text: async () => "" }),
    });
    expect(cloud.regionId).toBeNull();
    expect(cloud.instanceId).toBeNull();
    expect(cloud.metadataReachable).toBe(false);
  });

  it("feeds detected region/instance into Aliyun credentials", () => {
    const credentials = readAliyunCredentials(
      {
        ALIYUN_ACCESS_KEY_ID: "id",
        ALIYUN_ACCESS_KEY_SECRET: "secret",
      } as NodeJS.ProcessEnv,
      { regionId: "cn-meta", instanceId: "i-meta" },
    );
    expect(credentials.regionId).toBe("cn-meta");
    expect(credentials.instanceId).toBe("i-meta");
  });
});
