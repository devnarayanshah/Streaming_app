import { describe, expect, test } from "bun:test";
import { generateStreamKey, hashStreamKey, streamKeyMatches } from "../../src/channels/keys";

describe("stream keys", () => {
  test("generates unique URL-safe keys", () => {
    const a = generateStreamKey();
    const b = generateStreamKey();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^sk_live_[A-Za-z0-9_-]+$/);
    expect(a.length).toBeGreaterThan(40);
  });

  test("hashes deterministically and never returns the raw key", () => {
    const key = generateStreamKey();
    const hash = hashStreamKey(key);
    expect(hash).toBe(hashStreamKey(key));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(key);
  });

  test("matches only the original key", () => {
    const key = generateStreamKey();
    const hash = hashStreamKey(key);
    expect(streamKeyMatches(key, hash)).toBe(true);
    expect(streamKeyMatches(generateStreamKey(), hash)).toBe(false);
    expect(streamKeyMatches(key, "not-a-valid-hash")).toBe(false);
  });
});
