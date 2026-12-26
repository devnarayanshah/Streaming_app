import { createHmac } from "node:crypto";

const TOKEN_VERSION = "v1";
const MAX_TOKEN_LENGTH = 512;

export type CreatePlaybackTokenOptions = {
  sessionId: string;
  secret: string;
  ttlMs: number;
  now?: Date;
};

export type PlaybackToken = {
  token: string;
  expiresAt: string;
};

// Format: v1.<base64url(JSON payload)>.<base64url(HMAC-SHA256)>
// Payload: {"sid":"<session uuid>","exp":<unix seconds>}
// The origin verifies this token and exchanges it for an HttpOnly,
// session-path-scoped cookie so tokens never appear in playback URLs or logs.
export function createPlaybackToken({
  sessionId,
  secret,
  ttlMs,
  now = new Date(),
}: CreatePlaybackTokenOptions): PlaybackToken {
  const expiresAtSeconds = Math.floor((now.getTime() + ttlMs) / 1000);
  const payload = Buffer.from(
    JSON.stringify({ sid: sessionId, exp: expiresAtSeconds }),
    "utf8",
  ).toString("base64url");
  const signingInput = `${TOKEN_VERSION}.${payload}`;
  const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
  return {
    token: `${signingInput}.${signature}`,
    expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
  };
}

export function isPlaybackTokenLengthValid(token: string): boolean {
  return token.length > 0 && token.length <= MAX_TOKEN_LENGTH;
}
