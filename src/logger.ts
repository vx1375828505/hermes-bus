import { appendFileSync } from "node:fs";

let logFile: string | undefined;

/** Optional mirror of the JSON log stream to a file (BUS_LOG_FILE). */
export function setLogFile(path: string | undefined): void {
  logFile = path?.trim() || undefined;
}

export function getLogFile(): string | undefined {
  return logFile;
}

export function log(
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown> = {},
): void {
  const line = `${JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  })}\n`;
  process.stderr.write(line);
  if (logFile) {
    try {
      appendFileSync(logFile, line);
    } catch {
      // Logging to a file must never take the process down.
    }
  }
}
