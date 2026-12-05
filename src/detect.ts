/**
 * Environment probing for values that cannot live in a single default.
 *
 * The bus must run on any machine: a cloud ECS instance, a laptop, Docker or a
 * Raspberry Pi. Values such as the region or instance id are therefore taken
 * from the current environment first, then from the Alibaba Cloud metadata
 * service. When neither is available the caller gets `null` and must report
 * "未配置" instead of guessing.
 */

export type DetectionSource = "env" | "metadata";

export type DetectedValue = {
  value: string;
  source: DetectionSource;
  /** Environment variable name or metadata URL that produced the value. */
  origin: string;
};

export type CloudContext = {
  regionId: DetectedValue | null;
  instanceId: DetectedValue | null;
  zoneId: DetectedValue | null;
  metadataEndpoint: string;
  metadataReachable: boolean;
};

export type CloudFetchLike = (
  input: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export type DetectCloudOptions = {
  env?: NodeJS.ProcessEnv;
  fetch?: CloudFetchLike;
  /** Per-request timeout. Defaults to BUS_CLOUD_DETECT_TIMEOUT_MS or 1000ms. */
  timeoutMs?: number;
  /** Metadata base URL, defaults to BUS_CLOUD_METADATA_URL or the ECS default. */
  endpoint?: string;
};

/** Alibaba Cloud ECS metadata service (also works on many Aliyun-compatible hosts). */
export const DEFAULT_METADATA_ENDPOINT = "http://100.100.100.200/latest/meta-data";

const REGION_ENV_KEYS = [
  "ALIYUN_REGION_ID",
  "ALIBABA_CLOUD_REGION_ID",
  "ECS_REGION_ID",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
];

const INSTANCE_ENV_KEYS = [
  "ALIYUN_INSTANCE_ID",
  "ALIBABA_CLOUD_ECS_INSTANCE_ID",
  "ECS_INSTANCE_ID",
  "EC2_INSTANCE_ID",
  "INSTANCE_ID",
];

const ZONE_ENV_KEYS = [
  "ALIYUN_ZONE_ID",
  "ALIBABA_CLOUD_ZONE_ID",
  "ECS_ZONE_ID",
  "AWS_AVAILABILITY_ZONE",
];

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Return the first non-empty value along with the variable name that supplied it. */
export function lookupEnv(
  env: NodeJS.ProcessEnv,
  names: string[],
): { value: string; name: string } | null {
  for (const name of names) {
    const value = clean(env[name]);
    if (value) return { value, name };
  }
  return null;
}

export function lookupCloudEnv(
  field: "regionId" | "instanceId" | "zoneId",
  env: NodeJS.ProcessEnv = process.env,
): DetectedValue | null {
  const names =
    field === "regionId"
      ? REGION_ENV_KEYS
      : field === "instanceId"
        ? INSTANCE_ENV_KEYS
        : ZONE_ENV_KEYS;
  const found = lookupEnv(env, names);
  return found ? { value: found.value, source: "env", origin: found.name } : null;
}

export function cloudEnvKeys(field: "regionId" | "instanceId" | "zoneId"): string[] {
  return field === "regionId"
    ? [...REGION_ENV_KEYS]
    : field === "instanceId"
      ? [...INSTANCE_ENV_KEYS]
      : [...ZONE_ENV_KEYS];
}

function parseTimeout(raw: string | undefined): number {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 100 && value <= 10_000 ? value : 1_000;
}

async function readMetadata(
  fetcher: CloudFetchLike,
  endpoint: string,
  path: string,
  timeoutMs: number,
): Promise<{ value: string; url: string } | null> {
  const url = `${endpoint.replace(/\/+$/, "")}/${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher(url, {
      headers: { Accept: "text/plain" },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const text = (await response.text()).trim();
    // Some proxies/providers return an HTML error page with HTTP 200.
    if (!text || text.length > 512 || /[<>]/.test(text)) return null;
    return { value: text, url };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Detect region/instance/zone from EC2-style environment variables first and
 * from the Alibaba Cloud metadata service second. Never throws; unavailable
 * values stay `null`.
 */
export async function detectCloudContext(
  options: DetectCloudOptions = {},
): Promise<CloudContext> {
  const env = options.env ?? process.env;
  const endpoint =
    clean(options.endpoint) ??
    clean(env.BUS_CLOUD_METADATA_URL) ??
    DEFAULT_METADATA_ENDPOINT;
  const timeoutMs = options.timeoutMs ?? parseTimeout(env.BUS_CLOUD_DETECT_TIMEOUT_MS);
  const fetcher = options.fetch ?? (fetch as CloudFetchLike);

  const regionFromEnv = lookupCloudEnv("regionId", env);
  const instanceFromEnv = lookupCloudEnv("instanceId", env);
  const zoneFromEnv = lookupCloudEnv("zoneId", env);

  let metadataReachable = false;
  const fromMetadata = async (
    path: string,
  ): Promise<DetectedValue | null> => {
    const found = await readMetadata(fetcher, endpoint, path, timeoutMs);
    if (!found) return null;
    metadataReachable = true;
    return { value: found.value, source: "metadata", origin: found.url };
  };

  const [regionMeta, instanceMeta, zoneMeta] = await Promise.all([
    regionFromEnv ? Promise.resolve(null) : fromMetadata("region-id"),
    instanceFromEnv ? Promise.resolve(null) : fromMetadata("instance-id"),
    zoneFromEnv ? Promise.resolve(null) : fromMetadata("zone-id"),
  ]);

  return {
    regionId: regionFromEnv ?? regionMeta,
    instanceId: instanceFromEnv ?? instanceMeta,
    zoneId: zoneFromEnv ?? zoneMeta,
    metadataEndpoint: endpoint,
    metadataReachable,
  };
}

/** Human-readable value for reports; never returns a guessed default. */
export function describeDetected(value: DetectedValue | null): string {
  if (!value) return "未配置";
  return `${value.value}（${value.source === "metadata" ? "元数据" : value.origin}）`;
}
