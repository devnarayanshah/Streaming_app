import { createHmac, timingSafeEqual } from "node:crypto";

export const PLAYBACK_COOKIE_NAME = "hls_playback";
export const MAX_PLAYBACK_TOKEN_LENGTH = 512;

export type PlaybackCookieSameSite = "lax" | "strict" | "none";

export type PlaybackAuthOptions = {
  secret: string;
  cookieSameSite?: PlaybackCookieSameSite;
  cookieSecure?: boolean;
  now?: () => number;
};

const TOKEN_RE = /^v1\.([A-Za-z0-9_-]{1,448})\.([A-Za-z0-9_-]{43})$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PlaybackTokenVerification =
  | { ok: true; expiresAtSeconds: number }
  | { ok: false; reason: "malformed" | "invalid" | "expired" };

function decodePayload(encoded: string): unknown {
  try {
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

export function verifyPlaybackToken({
  token,
  secret,
  sessionId,
  nowMs,
}: {
  token: string;
  secret: string;
  sessionId: string;
  nowMs: number;
}): PlaybackTokenVerification {
  if (token.length === 0 || token.length > MAX_PLAYBACK_TOKEN_LENGTH) {
    return { ok: false, reason: "malformed" };
  }
  const match = TOKEN_RE.exec(token);
  const payloadPart = match?.[1];
  const signaturePart = match?.[2];
  if (!payloadPart || !signaturePart || !UUID_RE.test(sessionId)) {
    return { ok: false, reason: "malformed" };
  }

  const expected = createHmac("sha256", secret)
    .update(`v1.${payloadPart}`)
    .digest();
  const actual = Buffer.from(signaturePart, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { ok: false, reason: "invalid" };
  }

  const payload = decodePayload(payloadPart);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, reason: "invalid" };
  }
  const record = payload as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !keys.includes("sid") || !keys.includes("exp")) {
    return { ok: false, reason: "invalid" };
  }
  if (record.sid !== sessionId) return { ok: false, reason: "invalid" };
  const expiresAtSeconds = record.exp;
  if (
    typeof expiresAtSeconds !== "number" ||
    !Number.isSafeInteger(expiresAtSeconds) ||
    expiresAtSeconds <= 0
  ) {
    return { ok: false, reason: "invalid" };
  }
  if (expiresAtSeconds <= Math.floor(nowMs / 1000)) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true, expiresAtSeconds };
}

export function parsePlaybackTokenPath(pathname: string): string | null {
  const match = /^\/hls\/([^/]+)\/token$/.exec(pathname);
  const sessionId = match?.[1];
  if (!sessionId || !UUID_RE.test(sessionId)) return null;
  return sessionId;
}

export function playbackCookiePath(sessionId: string): string {
  return `/hls/${sessionId}`;
}

export function readCookieValues(header: string | null, name: string): string[] {
  if (!header) return [];
  const values: string[] = [];
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const key = part.slice(0, separator).trim();
    if (key !== name) continue;
    values.push(part.slice(separator + 1).trim());
  }
  return values;
}

export function buildPlaybackCookie({
  sessionId,
  token,
  maxAgeSeconds,
  sameSite = "lax",
  secure = false,
}: {
  sessionId: string;
  token: string;
  maxAgeSeconds: number;
  sameSite?: PlaybackCookieSameSite;
  secure?: boolean;
}): string {
  const sameSiteValue =
    sameSite === "strict" ? "Strict" : sameSite === "none" ? "None" : "Lax";
  const attributes = [
    `${PLAYBACK_COOKIE_NAME}=${token}`,
    `Path=${playbackCookiePath(sessionId)}`,
    `Max-Age=${maxAgeSeconds}`,
    "HttpOnly",
    `SameSite=${sameSiteValue}`,
  ];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}

export function isRequestAuthorized({
  cookies,
  secret,
  sessionId,
  nowMs,
}: {
  cookies: string | null;
  secret: string;
  sessionId: string;
  nowMs: number;
}): boolean {
  for (const token of readCookieValues(cookies, PLAYBACK_COOKIE_NAME)) {
    if (verifyPlaybackToken({ token, secret, sessionId, nowMs }).ok) return true;
  }
  return false;
}
