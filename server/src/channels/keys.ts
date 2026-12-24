import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// URL-safe random token used as the RTMP/SRT stream key.
const KEY_PREFIX = "sk_live_";

export function generateStreamKey(): string {
  return `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

// Keys are high-entropy random tokens, so a fast deterministic hash is
// appropriate. This lets us look keys up by hash without storing the raw key.
export function hashStreamKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function streamKeyMatches(key: string, keyHash: string): boolean {
  const expected = Buffer.from(hashStreamKey(key), "hex");
  const actual = Buffer.from(keyHash, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
