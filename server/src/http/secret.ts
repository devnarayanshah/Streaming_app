import { createHash, timingSafeEqual } from "node:crypto";

// Hash both values first so the comparison is constant-time regardless of the
// provided length, even for secrets with very different sizes.
export function secretsEqual(provided: string | null | undefined, expected: string): boolean {
  if (!provided) return false;
  const providedHash = createHash("sha256").update(provided, "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(providedHash, expectedHash);
}
