import { z } from "zod";

export type OriginConfig = {
  port: number;
  host: string;
  redisUrl: string;
  hlsRoot: string;
  playbackTokenSecret: string;
  playbackCookieSameSite: "lax" | "strict" | "none";
  playbackCookieSecure: boolean;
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

function isBareHttpOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

const httpUrlSchema = z
  .string()
  .refine((value) => hasProtocol(value, ["http:", "https:"]), "must be an http(s) URL")
  .transform(stripTrailingSlashes);

const httpOriginSchema = z
  .string()
  .refine(isBareHttpOrigin, "must be a bare http(s) origin")
  .transform((value) => new URL(value).origin);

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
  z.array(httpOriginSchema).min(1).default(["http://localhost:3000"]),
);

const envSchema = z.object({
  PORT: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(65535).default(8080),
  ),
  HOST: z.preprocess(emptyToUndefined, z.string().min(1).default("0.0.0.0")),
  REDIS_URL: redisUrlSchema,
  HLS_ROOT: z.preprocess(emptyToUndefined, z.string().min(1).default("/hls")),
  PLAYBACK_TOKEN_SECRET: z.string().min(32, "must be at least 32 characters"),
  PLAYBACK_COOKIE_SAMESITE: z.preprocess(
    emptyToUndefined,
    z.enum(["lax", "strict", "none"]).default("lax"),
  ),
  PLAYBACK_COOKIE_SECURE: z.preprocess(
    emptyToUndefined,
    z.enum(["true", "false"]).default("false"),
  ),
  CORS_ORIGINS: csvOriginsSchema,
}).superRefine((value, ctx) => {
  if (
    value.PLAYBACK_COOKIE_SAMESITE === "none" &&
    value.PLAYBACK_COOKIE_SECURE !== "true"
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["PLAYBACK_COOKIE_SECURE"],
      message: "must be true when PLAYBACK_COOKIE_SAMESITE is none",
    });
  }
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
    playbackTokenSecret: value.PLAYBACK_TOKEN_SECRET,
    playbackCookieSameSite: value.PLAYBACK_COOKIE_SAMESITE,
    playbackCookieSecure: value.PLAYBACK_COOKIE_SECURE === "true",
    corsOrigins: value.CORS_ORIGINS,
  };
}
