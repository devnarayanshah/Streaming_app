import { z } from "zod";

export type StreamTarget = "development" | "production" | "test";

export type Config = {
  env: StreamTarget;
  port: number;
  host: string;
  databaseUrl: string;
  publicIngest: {
    rtmp: string;
    srt: string;
  };
  publicHlsBaseUrl: string;
  corsOrigins: string[];
};

const emptyToUndefined = (value: unknown) => (value === "" ? undefined : value);
const stripTrailingSlashes = (value: string) => value.replace(/\/+$/, "");

function parseUrlWithProtocols(value: string, protocols: string[]): boolean {
  try {
    return protocols.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

const postgresUrlSchema = z.string().refine(
  (value) => parseUrlWithProtocols(value, ["postgres:", "postgresql:"]),
  "must be a postgres:// or postgresql:// URL",
);

const httpUrlSchema = z
  .string()
  .refine((value) => parseUrlWithProtocols(value, ["http:", "https:"]), "must be an http(s) URL")
  .transform(stripTrailingSlashes);

const ingestUrlSchema = (protocols: string[]) =>
  z.string().refine(
    (value) => parseUrlWithProtocols(value, protocols),
    `must be a ${protocols.map((p) => `${p}//`).join(" or ")} URL`,
  ).transform(stripTrailingSlashes);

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
  NODE_ENV: z.preprocess(
    emptyToUndefined,
    z.enum(["development", "production", "test"]).default("development"),
  ),
  PORT: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(65535).default(8000),
  ),
  HOST: z.preprocess(emptyToUndefined, z.string().min(1).default("0.0.0.0")),
  DATABASE_URL: postgresUrlSchema,
  PUBLIC_INGEST_RTMP_URL: z.preprocess(
    emptyToUndefined,
    ingestUrlSchema(["rtmp:"]).default("rtmp://localhost:1935"),
  ),
  PUBLIC_INGEST_SRT_URL: z.preprocess(
    emptyToUndefined,
    ingestUrlSchema(["srt:"]).default("srt://localhost:8890"),
  ),
  PUBLIC_HLS_BASE_URL: z.preprocess(
    emptyToUndefined,
    httpUrlSchema.default("http://localhost:8080/hls"),
  ),
  CORS_ORIGINS: csvOriginsSchema,
});

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const value = parsed.data;
  return {
    env: value.NODE_ENV,
    port: value.PORT,
    host: value.HOST,
    databaseUrl: value.DATABASE_URL,
    publicIngest: {
      rtmp: value.PUBLIC_INGEST_RTMP_URL,
      srt: value.PUBLIC_INGEST_SRT_URL,
    },
    publicHlsBaseUrl: value.PUBLIC_HLS_BASE_URL,
    corsOrigins: value.CORS_ORIGINS,
  };
}
