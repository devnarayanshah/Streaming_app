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
  corsOrigins: string[];
};

function readInt(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  return parsed;
}

function readUrl(value: string | undefined, name: string, fallback: string): string {
  const raw = value === undefined || value === "" ? fallback : value;
  try {
    new URL(raw);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  return raw.replace(/\/+$/, "");
}

function readList(value: string | undefined, fallback: string): string[] {
  return (value === undefined || value === "" ? fallback : value)
    .split(",")
    .map((item) => item.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const nodeEnv = env.NODE_ENV === "production" ? "production" : env.NODE_ENV === "test" ? "test" : "development";

  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }
  if (!databaseUrl.startsWith("postgres://") && !databaseUrl.startsWith("postgresql://")) {
    throw new Error("DATABASE_URL must be a postgres:// or postgresql:// URL");
  }

  return {
    env: nodeEnv,
    port: readInt(env.PORT, "PORT", 8000),
    host: env.HOST || "0.0.0.0",
    databaseUrl,
    publicIngest: {
      rtmp: readUrl(env.PUBLIC_INGEST_RTMP_URL, "PUBLIC_INGEST_RTMP_URL", "rtmp://localhost:1935"),
      srt: readUrl(env.PUBLIC_INGEST_SRT_URL, "PUBLIC_INGEST_SRT_URL", "srt://localhost:8890"),
    },
    corsOrigins: readList(env.CORS_ORIGINS, "http://localhost:3000"),
  };
}
