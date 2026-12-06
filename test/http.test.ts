import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MessageStore, openDatabase } from "../src/db.js";
import { createBusHttpServer } from "../src/http.js";
import { EnrollmentService } from "../src/enroll.js";
import { MessageService } from "../src/service.js";
import type { AgentConfig, BusConfig } from "../src/types.js";

/**
 * 鉴权面（MCP 移除后，REST 是唯一入口）。
 *
 * 用例锁住四件事：
 * 1. 成员只靠自己的 token 就能用；口令值对成员路径毫无影响。
 * 2. 不带 token 的请求仍按主人处理，因此在 password 模式下必须先过口令——
 *    「谁在操作」这件事在 REST 上只有两种答案：成员（有 token）或主人（有口令）。
 * 3. 带着无效 token 想混主人身份，一律 401。
 * 4. 旧的 /mcp 不再工作，但要给明确回执，别让人以为地址写错。
 */
const agentA: AgentConfig = { id: "agent-a", name: "Agent A", token: "token-agent-a-000001" };
const agentB: AgentConfig = { id: "agent-b", name: "Agent B", token: "token-agent-b-000002" };
const PASSWORD = "test-access-key-0123456789";

const baseConfig: BusConfig = {
  transport: "http",
  authMode: "none",
  host: "127.0.0.1",
  port: 0,
  dbPath: ":memory:",
  accessKey: undefined,
  agents: [agentA, agentB],
  defaultAgent: agentA,
  defaultTopic: "general",
  burstLimit: 100,
  burstCooldownMs: 10_000,
  maxRounds: 1000,
  maxBodyBytes: 1024 * 1024,
  pushEnabled: true,
  pushTimeoutMs: 500,
  pushMaxAttempts: 2,
  pushBaseDelayMs: 20,
  pushMaxDelayMs: 50,
  attachmentDir: "./data/attachments",
  attachmentMaxBytes: 10 * 1024 * 1024,
  attachmentRetentionDays: 30,
  attachmentKeepOriginal: false,
};

const tokenA = { authorization: `Bearer ${agentA.token}` };
const tokenB = { authorization: `Bearer ${agentB.token}` };

let dir = "";
let store: MessageStore | undefined;
let server: Server | undefined;
let baseUrl = "";

async function start(overrides: Partial<BusConfig> = {}): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), "http-auth-"));
  const cfg: BusConfig = { ...baseConfig, ...overrides, dbPath: join(dir, "bus.db") };
  store = new MessageStore(openDatabase(cfg.dbPath));
  const service = new MessageService(store, cfg);
  server = createBusHttpServer(cfg, service, undefined, undefined, new EnrollmentService(cfg));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("bind failed");
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function stop(): Promise<void> {
  if (server) {
    const active = server;
    await new Promise<void>((resolve) => {
      active.close(() => resolve());
      active.closeAllConnections();
    });
    server = undefined;
  }
  store?.close();
  store = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
}

function get(path: string, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}${path}`, { headers });
}

function seed(roomId: string, members: AgentConfig[]): void {
  const now = new Date().toISOString();
  for (const m of members) store!.ensureContact(m.id, m.name, "agent", now);
  store!.ensureRoom(roomId, roomId, "group", now);
  for (const m of members) store!.addRoomMember(roomId, m.id);
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function identity(headers: Record<string, string> = {}) {
  const res = await get("/api/agent", headers);
  expect(res.status).toBe(200);
  return (await res.json()) as { identity: { id: string } };
}

describe("REST auth modes", () => {
  afterEach(stop);

  it("none mode: a tokenless request is the owner, a token is that member", async () => {
    await start();
    expect((await identity()).identity.id).toBe("human");
    expect((await identity(tokenA)).identity.id).toBe("agent-a");
    expect((await identity(tokenB)).identity.id).toBe("agent-b");
  });

  it("none mode: an unknown token is rejected", async () => {
    await start();
    const res = await get("/api/agent", { authorization: "Bearer nope-not-a-token" });
    expect(res.status).toBe(401);
  });

  it("password mode: a member token is enough on its own", async () => {
    await start({ authMode: "password", accessKey: PASSWORD });
    expect((await identity(tokenA)).identity.id).toBe("agent-a");
    // 口令值带不带、对不对，都不影响成员路径
    const stale = await identity({ ...tokenA, "x-bus-access-key": "wrong-access-key-000000" });
    expect(stale.identity.id).toBe("agent-a");
  });

  it("password mode: the admin key alone is the owner, not a member", async () => {
    await start({ authMode: "password", accessKey: PASSWORD });
    expect((await identity({ "x-bus-access-key": PASSWORD })).identity.id).toBe("human");
    const none = await get("/api/agent");
    expect(none.status).toBe(401);
  });

  it("password mode: an invalid token cannot borrow the admin key", async () => {
    await start({ authMode: "password", accessKey: PASSWORD });
    const smuggle = await get("/api/agent", {
      authorization: "Bearer nope-not-a-token",
      "x-bus-access-key": PASSWORD,
    });
    expect(smuggle.status).toBe(401);
  });


});

describe("MCP entry is gone", () => {
  afterEach(stop);

  it("POST /mcp answers 410 pointing at REST", async () => {
    await start();
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...tokenA,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(410);
    const payload = (await res.json()) as { error: { code: string; message: string } };
    expect(payload.error.code).toBe("GONE");
    expect(payload.error.message).toContain("/api/agent");
    expect(payload.error.message).not.toContain("Bearer realm");
  });

  it("GET /mcp answers 410 too, no SSE left", async () => {
    await start();
    const res = await get("/mcp", { ...tokenA, accept: "text/event-stream" });
    expect(res.status).toBe(410);
  });

  it("unknown paths still 404 instead of hanging", async () => {
    await start();
    const res = await get("/api/nope");
    expect(res.status).toBe(404);
  });

  it("healthz still reports the service", async () => {
    await start();
    const res = await get("/healthz");
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { ok: boolean; service: string };
    expect(payload.ok).toBe(true);
  });
});


describe("REST room isolation and limits (ported from the old MCP suite)", () => {
  afterEach(stop);

  it("keeps /healthz public", async () => {
    await start({ authMode: "password", accessKey: PASSWORD });
    const res = await get("/healthz");
    expect(res.status).toBe(200);
  });

  it("ignores a sender_id in the body: identity comes from the token only", async () => {
    await start();
    seed("main", [agentA]);
    const res = await post("/api/rooms/main/messages", {
      content: "冒充测试",
      sender_id: "agent-b",
    }, tokenA);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { message: { sender: { id: string } } };
    expect(body.message.sender.id).toBe("agent-a");
  });

  it("lists room members over GET, including peer agents", async () => {
    await start();
    seed("main", [agentA, agentB]);
    const res = await get("/api/rooms/main/members", tokenA);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { members: Array<{ id: string }> };
    expect(body.members.map((m) => m.id).sort()).toEqual(["agent-a", "agent-b"]);
  });

  it("deduplicates a retried send by client_msg_id", async () => {
    await start();
    seed("main", [agentA]);
    const first = await post("/api/rooms/main/messages", {
      content: "重试语义",
      client_msg_id: "dup-1",
    }, tokenA);
    expect(first.status).toBe(201);
    const again = await post("/api/rooms/main/messages", {
      content: "重试语义",
      client_msg_id: "dup-1",
    }, tokenA);
    expect(again.status).toBe(200);
    expect((await again.json()).deduplicated).toBe(true);
    const page = (await (await get("/api/rooms/main/messages?after_seq=0", tokenA)).json()) as {
      messages: unknown[];
    };
    expect(page.messages).toHaveLength(1);
  });

  it("denies a non-member with the same 404 as a missing room and leaks no content", async () => {
    await start();
    seed("secret-room", [agentA]);
    const hidden = await get("/api/rooms/secret-room/messages?after_seq=0", tokenB);
    const missing = await get("/api/rooms/no-such-room/messages?after_seq=0", tokenB);
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    const hiddenBody = await hidden.text();
    expect(hiddenBody).not.toContain("hello");
    expect(JSON.parse(hiddenBody).error.code).toBe(JSON.parse(await missing.text()).error.code);
  });

  it("refuses member-management and room creation for members", async () => {
    await start();
    seed("main", [agentA]);
    const addSelf = await post("/api/rooms/main/members", { member_ids: ["agent-b"] }, tokenB);
    expect(addSelf.status).toBe(403);
    const createRoom = await post("/api/rooms", { name: "自建群", member_ids: ["agent-a"] }, tokenA);
    expect(createRoom.status).toBe(403);
  });

  it("returns the same RATE_LIMITED shape over REST", async () => {
    await start({ burstLimit: 2, burstCooldownMs: 60_000 });
    seed("main", [agentA]);
    const codes: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await post("/api/rooms/main/messages", { content: `第 ${i} 条` }, tokenA);
      codes.push(res.status);
      if (codes.length === 3) {
        const body = (await res.json()) as { error?: { code?: string; details?: unknown } };
        expect(body.error?.code).toBe("RATE_LIMITED");
        expect(body.error).toHaveProperty("details");
      }
    }
    expect(codes.slice(0, 2)).toEqual([201, 201]);
    expect(codes[2]).toBe(429);
  });
});
