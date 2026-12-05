#!/usr/bin/env node
// Print the effective configuration and missing values using the built app.
// This is what `./setup.sh --check` calls after a build; it deliberately reads
// the same loader as the server so the report cannot drift from runtime.
import { detectCloudContext } from "../dist/detect.js";
import { formatConfigReport, loadConfigDetailed } from "../dist/config.js";

let detectedCloud = null;
try {
  detectedCloud = await detectCloudContext();
} catch {
  detectedCloud = null;
}

try {
  const result = loadConfigDetailed("http", { detectedCloud });
  process.stdout.write(formatConfigReport(result));
  process.exit(result.fatalMissing.length > 0 ? 1 : 0);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`配置自检失败：${message}\n`);
  process.exit(1);
}
