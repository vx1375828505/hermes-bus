import { randomBytes, randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Server } from "node:http";
import type { AttachmentService } from "./attachments.js";
import { authenticateHttp } from "./auth.js";
import { CloudAssistService } from "./cloudassist.js";
import type { AliyunDetectedValues } from "./cloudassist.js";
import { EnrollmentService } from "./enroll.js";
import { BusError, isBusError } from "./errors.js";
import { FileService, resolveFileStorage } from "./files.js";
import { applySecurityHeaders, readBody, writeJson } from "./http-util.js";
import { log } from "./logger.js";
import { createOpsAgentProvider } from "./opsagent.js";
import type { MessageService } from "./service.js";
import type { BusConfig } from "./types.js";
import { handleWebRequest } from "./web.js";

type TlsOptions = { key: Buffer; cert: Buffer };

export function createBusHttpServer(
  config: BusConfig,
  service: MessageService,
  tls?: TlsOptions,
  attachments?: AttachmentService,
  enrollment?: EnrollmentService,
  files?: FileService,
  cloudAssist?: CloudAssistService,
  detectedCloud?: AliyunDetectedValues,
): Server {
  const sessionSecret = randomBytes(32);
  const enroll = enrollment ?? new EnrollmentService(config);
  const fileService = files ?? new FileService(resolveFileStorage(config));
  const ops =
    cloudAssist ??
    new CloudAssistService({
      audit: service.opsAudit,
      config,
      detected: detectedCloud,
    });
  // Undefined unless the pluggable ops agent is enabled and fully configured.
  const opsAgent = createOpsAgentProvider(config.opsAgent);
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const requestId = randomUUID();
    const startedAt = Date.now();
    res.on("finish", () => {
      log("info", "http_request", {
        request_id: requestId,
        method: req.method,
        path: req.url?.split("?")[0],
        status: res.statusCode,
        latency_ms: Date.now() - startedAt,
      });
    });

    applySecurityHeaders(res);
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;

    if (req.method === "GET" && path === "/healthz") {
      writeJson(res, 200, {
        ok: true,
        service: "mcp-agent-group-bus",
        transport: "http",
        tls: Boolean(tls),
        time: new Date().toISOString(),
      });
      return;
    }

    try {
      if (
        await handleWebRequest(
          req,
          res,
          config,
          service,
          attachments,
          enroll,
          sessionSecret,
          Boolean(tls),
          url,
          fileService,
          ops,
          opsAgent,
        )
      ) {
        return;
      }
    } catch (error) {
      log("error", "web_unhandled_error", {
        request_id: requestId,
        message: error instanceof Error ? error.message : "unknown error",
      });
      if (!res.headersSent) {
        writeJson(res, 500, { error: { code: "INTERNAL", message: "internal server error" } });
      } else {
        res.end();
      }
      return;
    }

    // MCP 入口已移除（2026-12-07）：全部能力改走 REST，任何能发 HTTP 的沙箱都能接入。
    // 这里给一个明确回执，免得旧客户端把 404 当成地址写错而反复重试。
    if (path === "/mcp") {
      writeJson(res, 410, {
        error: {
          code: "GONE",
          message:
            "MCP transport removed. Use the REST API: GET /api/agent lists every endpoint. " +
            "Auth is Authorization: Bearer <member token> only - the admin access key is not needed.",
          docs: "/AGENTS.md",
        },
      });
      return;
    }

    writeJson(res, 404, { error: "not_found" });
    return;
  };

  return tls ? createHttpsServer(tls, handler) : createHttpServer(handler);
}
