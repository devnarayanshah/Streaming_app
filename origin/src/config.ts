import { z } from "zod";

export type OriginConfig = {
  port: number;
  host: string;
  redisUrl: string;
  hlsRoot: string;
  corsOrigins: string[];
};

const emptyToUndefined = (value: unknown) => (value === "" ? undefined : value);
const stripTrailingSlashes = (value: string) => value.replace(/\/+$/, "");

function hasProtocol(value: string, protocols: string[]): boolean {
  try {
    return protocols.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

const httpUrlSchema = z
  .string()
  .refine((value) => hasProtocol(value, ["http:", "https:"]), "must be an http(s) URL")
  .transform(stripTrailingSlashes);

const redisUrlSchema = z.string().refine(
  (value) => hasProtocol(value, ["redis:", "rediss:"]),
  "must be a redis:// or rediss:// URL",
);

const csvOriginsSchema = z.preprocess(
  (value) => {
    if (value === undefined || value === "") return undefined;
    if (typeof value !== "string") return value;
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
      .map(stripTrailingSlashes);
  },
  z.array(httpUrlSchema).min(1).default(["http://localhost:3000"]),
);

const envSchema = z.object({
  PORT: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(65535).default(8080),
  ),
  HOST: z.preprocess(emptyToUndefined, z.string().min(1).default("0.0.0.0")),
  REDIS_URL: redisUrlSchema,
  HLS_ROOT: z.preprocess(emptyToUndefined, z.string().min(1).default("/hls")),
  CORS_ORIGINS: csvOriginsSchema,
});

export function loadOriginConfig(
  env: Record<string, string | undefined> = process.env,
): OriginConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid origin configuration: ${details}`);
  }

  const value = parsed.data;
  return {
    port: value.PORT,
    host: value.HOST,
    redisUrl: value.REDIS_URL,
    hlsRoot: value.HLS_ROOT,
    corsOrigins: value.CORS_ORIGINS,
  };
}
