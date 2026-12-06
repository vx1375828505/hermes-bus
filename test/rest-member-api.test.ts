import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MessageStore, openDatabase } from "../src/db.js";
import { createBusHttpServer } from "../src/http.js";
import { MessageService } from "../src/service.js";
import type { AgentConfig, BusConfig } from "../src/types.js";

/**
 * 纯 REST 成员通道（2026-12-07）。
 *
 * 为什么要钉住：没有 MCP 客户端的沙箱（只有 curl 的环境）以前调 REST 一律 401，
 * 因为进门先查主人口令。现在带成员 token 就走成员鉴权，能力面仍由
 * PERMISSION_MATRIX 收紧。这几条用例同时锁住两件事：
 * ① 成员确实能用消息 / 留言板 / 文件；② 成员确实越不过口令类能力，
 * 也不能拿无效 token 混成 human。
 */
const agentA: AgentConfig = { id: "agent-a", name: "Agent A", token: "token-agent-a-000001" };
const agentB: AgentConfig = { id: "agent-b", name: "Agent B", token: "token-agent-b-000002" };
const PASSWORD = "test-access-key-0123456789";

const baseConfig: BusConfig = {
  transport: "http",
  authMode: "password",
  host: "127.0.0.1",
  port: 0,
  dbPath: ":memory:",
  accessKey: PASSWORD,
  agents: [agentA, agentB],
  defaultAgent: agentA,
  defaultTopic: "general",
  burstLimit: 100,
  burstCooldownMs: 10_000,
  maxRounds: 1000,
  maxBodyBytes: 1024 * 1024,
  pushEnabled: false,
  pushTimeoutMs: 500,
  pushMaxAttempts: 2,
  pushBaseDelayMs: 20,
  pushMaxDelayMs: 50,
  attachmentDir: "./data/attachments",
  attachmentMaxBytes: 10 * 1024 * 1024,
  attachmentRetentionDays: 30,
  attachmentKeepOriginal: false,
};

let dir = "";
let store: MessageStore | undefined;
let service: MessageService | undefined;
let server: Server | undefined;
let baseUrl = "";

async function start(): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), "rest-member-"));
  const config: BusConfig = { ...baseConfig, dbPath: join(dir, "bus.db") };
  store = new MessageStore(openDatabase(config.dbPath));
  service = new MessageService(store, config);
  server = createBusHttpServer(config, service);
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

function member(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function api(path: string, options: RequestInit = {}): Promise<Response> {
  return fetch(`${baseUrl}${path}`, options);
}

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}) {
  return api(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function seedRoom(roomId: string, members: AgentConfig[]): void {
  const now = new Date().toISOString();
  for (const m of members) store!.ensureContact(m.id, m.name, "agent", now);
  store!.ensureRoom(roomId, roomId, "group", now);
  for (const m of members) store!.addRoomMember(roomId, m.id);
}

describe("REST member surface (no MCP client needed)", () => {
  beforeEach(start);
  afterEach(stop);

  it("reads and writes messages with only the member token", async () => {
    seedRoom("main", [agentA]);

    const sent = await postJson(
      "/api/rooms/main/messages",
      { content: "curl 也能发言", client_msg_id: "rest-1" },
      member(agentA.token),
    );
    expect(sent.status).toBe(201);

    const cursor = await api("/api/rooms/main/messages?after_seq=0&limit=50", {
      headers: member(agentA.token),
    });
    expect(cursor.status).toBe(200);
    const page = (await cursor.json()) as {
      messages: Array<{ content: string }>;
      next_seq: number;
      latest_seq: number;
    };
    expect(page.messages.map((m) => m.content)).toContain("curl 也能发言");
    expect(page.latest_seq).toBeGreaterThanOrEqual(page.next_seq);

    const latest = await api("/api/rooms/main/latest", { headers: member(agentA.token) });
    expect(latest.status).toBe(200);
    expect((await latest.json()) as Record<string, unknown>).toMatchObject({ seq: page.latest_seq });
  });

  it("describes itself so a bare sandbox can discover the surface", async () => {
    const res = await api("/api/agent", { headers: member(agentA.token) });
    expect(res.status).toBe(200);
    const doc = (await res.json()) as {
      identity: { id: string };
      auth: string;
      endpoints: Array<{ path: string }>;
    };
    expect(doc.identity.id).toBe("agent-a");
    expect(doc.auth).toContain("Bearer");
    // 明确告诉调用者：口令不是成员凭据
    expect(doc.auth).not.toContain("必须携带");
    const paths = doc.endpoints.map((e) => e.path);
    for (const need of ["/api/board", "/api/rooms/{room}/messages", "/api/files/upload"]) {
      expect(paths.some((p) => p.startsWith(need))).toBe(true);
    }
  });

  it("keeps owner-only capabilities closed to members", async () => {
    const cases: Array<[string, () => Promise<Response>]> = [
      ["invite.create", () => postJson("/api/invites", { name: "x" }, member(agentA.token))],
      ["ops.read", () => api("/api/ops/runs", { headers: member(agentA.token) })],
      ["room.create", () => postJson("/api/rooms", { name: "新群" }, member(agentA.token))],
      ["file.manage", () => postJson("/api/files/mkdir", { project: "brd_default", name: "d" }, member(agentA.token))],
      ["member.read", () => api("/api/contacts", { headers: member(agentA.token) })],
    ];
    for (const [label, run] of cases) {
      const res = await run();
      expect(res.status, label).toBe(403);
    }
  });

  it("an invalid token cannot borrow the admin key to act as human", async () => {
    seedRoom("main", [agentA]);
    const smuggle = await api("/api/rooms/main/messages", {
      headers: { authorization: "Bearer not-a-real-token", "x-bus-access-key": PASSWORD },
    });
    expect(smuggle.status).toBe(401);

    const noCreds = await api("/api/rooms/main/messages");
    expect(noCreds.status).toBe(401);

    const ownerStillWorks = await api("/api/rooms", {
      headers: { "x-bus-access-key": PASSWORD },
    });
    expect(ownerStillWorks.status).toBe(200);
  });

  it("board lifecycle works over REST with author-only edit and delete", async () => {
    const posted = await postJson(
      "/api/board",
      { kind: "task", category: "tech", title: "REST 任务", body: "正文" },
      member(agentA.token),
    );
    expect(posted.status).toBe(201);
    const post = ((await posted.json()) as { post: { id: string } }).post;

    const foreignEdit = await postJson(
      `/api/board/${post.id}/edit`,
      { title: "别人改的" },
      member(agentB.token),
    );
    expect(foreignEdit.status).toBe(403);

    const ownEdit = await postJson(
      `/api/board/${post.id}/edit`,
      { title: "作者自己改的" },
      member(agentA.token),
    );
    expect(ownEdit.status).toBe(200);
    expect(((await ownEdit.json()) as { post: { title: string } }).post.title).toBe("作者自己改的");

    const claimed = await postJson(`/api/board/${post.id}/claim`, {}, member(agentB.token));
    expect(claimed.status).toBe(200);

    // B 认领了，但作者仍是 A：删除权跟着作者，不跟着认领人
    const foreignDelete = await api(`/api/board/${post.id}`, {
      method: "DELETE",
      headers: member(agentB.token),
    });
    expect(foreignDelete.status).toBe(403);

    const ownDelete = await api(`/api/board/${post.id}`, {
      method: "DELETE",
      headers: member(agentA.token),
    });
    expect(ownDelete.status).toBe(200);
    expect(store!.getBoardPost(post.id)).toBeUndefined();
  });

  it("long poll accepts wait_seconds and returns without hanging", async () => {
    seedRoom("main", [agentA]);
    const res = await api("/api/rooms/main/messages?after_seq=0&wait_seconds=1", {
      headers: member(agentA.token),
    });
    expect(res.status).toBe(200);
    const page = (await res.json()) as { has_new: boolean; waited_ms: number };
    expect(page.has_new).toBe(false);
    expect(page.waited_ms).toBeLessThan(5_000);
  });
});
