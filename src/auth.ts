import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { BusError } from "./errors.js";
import type { AgentConfig, BusConfig } from "./types.js";

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

function parseBearer(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match?.[1]?.trim();
}

export function safeEqual(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function requireAccessKey(config: BusConfig, headers: IncomingHttpHeaders): void {
  if (config.authMode !== "password") return;
  const accessKey = headerValue(headers, "x-bus-access-key");
  if (!safeEqual(accessKey, config.accessKey)) {
    throw new BusError("UNAUTHORIZED", "unauthorized", 401);
  }
}

export function sessionToken(accessKey: string, secret: Buffer): string {
  return createHmac("sha256", secret).update(accessKey).digest("hex");
}

export function readCookie(headers: IncomingHttpHeaders, name: string): string | undefined {
  const raw = headerValue(headers, "cookie");
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      return decodeURIComponent(part.slice(index + 1).trim());
    }
  }
  return undefined;
}

export function isAuthorizedWeb(
  config: BusConfig,
  headers: IncomingHttpHeaders,
  secret: Buffer,
): { ok: boolean; viaHeader: boolean } {
  if (config.authMode !== "password") return { ok: true, viaHeader: false };
  const accessKey = headerValue(headers, "x-bus-access-key");
  if (safeEqual(accessKey, config.accessKey)) {
    return { ok: true, viaHeader: true };
  }
  const cookie = readCookie(headers, "bus_session");
  if (
    config.accessKey &&
    cookie &&
    safeEqual(cookie, sessionToken(config.accessKey, secret))
  ) {
    return { ok: true, viaHeader: false };
  }
  return { ok: false, viaHeader: false };
}

/**
 * 预留 token 属于尚未激活的接入码时，不是“未登录”而是“没有身份权限”：
 * 统一返回 403，避免 pending 接入码调用任何业务接口。
 */
export function authenticateHttp(
  config: BusConfig,
  headers: IncomingHttpHeaders,
  isInactiveInviteToken?: (token: string) => boolean,
): AgentConfig {
  // 成员路径**不再要求主人口令**。以前这里先 requireAccessKey，等于每个智能体
  // 都必须持有后台主人口令才能调 /mcp——而同一串口令在 isAuthorizedWeb() 里
  // 就是 human 身份（后台管理端 + 服务器命令端）。口令与成员凭据必须是两样东西：
  // 成员只用自己的 token，泄露一把不影响后台，也不给后台任何权限。
  // 仍然允许客户端照旧带 X-Bus-Access-Key（老桥接脚本会带），只是不再校验它。
  const token = parseBearer(headerValue(headers, "authorization"));
  if (!token) {
    // 无口令模式下允许不带 token，使用配置的默认身份；password 模式必须带 token。
    if (config.authMode === "none" && config.defaultAgent) {
      return config.defaultAgent;
    }
    throw new BusError("UNAUTHORIZED", "unauthorized", 401);
  }

  let matched: AgentConfig | undefined;
  for (const agent of config.agents) {
    if (safeEqual(token, agent.token)) {
      matched = agent;
    }
  }
  if (!matched) {
    if (isInactiveInviteToken?.(token)) {
      throw new BusError("FORBIDDEN", "invite is not active", 403);
    }
    throw new BusError("UNAUTHORIZED", "unauthorized", 401);
  }
  return matched;
}
