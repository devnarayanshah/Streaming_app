import { describe, expect, test } from "bun:test";
import { createCachedMediaPathLookup } from "../src/mapping";

const sessionId = "33333333-3333-4333-8333-333333333333";
const mediaPath = `live/sk_live_${"a".repeat(32)}`;

describe("createCachedMediaPathLookup", () => {
  test("returns and caches valid Redis mappings", async () => {
    let clock = 1_000;
    let calls = 0;
    const lookup = createCachedMediaPathLookup({
      now: () => clock,
      async lookup() {
        calls += 1;
        return mediaPath;
      },
    });

    expect(await lookup(sessionId)).toBe(mediaPath);
    expect(await lookup(sessionId)).toBe(mediaPath);
    expect(calls).toBe(2);
  });

  test("drops cached mappings when Redis reports the session ended", async () => {
    let available: string | null = mediaPath;
    const lookup = createCachedMediaPathLookup({
      async lookup() {
        return available;
      },
    });

    expect(await lookup(sessionId)).toBe(mediaPath);
    available = null;
    expect(await lookup(sessionId)).toBeNull();
  });

  test("falls back to the last mapping during a bounded Redis outage", async () => {
    let clock = 1_000;
    let failing = false;
    const lookup = createCachedMediaPathLookup({
      now: () => clock,
      staleTtlMs: 5_000,
      async lookup() {
        if (failing) throw new Error("redis down");
        return mediaPath;
      },
    });

    expect(await lookup(sessionId)).toBe(mediaPath);
    failing = true;
    clock = 5_000;
    expect(await lookup(sessionId)).toBe(mediaPath);

    clock = 10_000;
    await expect(lookup(sessionId)).rejects.toThrow("redis down");
  });

  test("has no fallback for sessions never seen before", async () => {
    const lookup = createCachedMediaPathLookup({
      async lookup() {
        throw new Error("redis down");
      },
    });
    await expect(lookup(sessionId)).rejects.toThrow("redis down");
  });

  test("rejects malformed mapping values from Redis", async () => {
    const lookup = createCachedMediaPathLookup({
      async lookup() {
        return "other/path";
      },
    });
    expect(await lookup(sessionId)).toBeNull();
  });

  test("evicts the least recently used mapping beyond the entry cap", async () => {
    let failing = false;
    const otherA = "11111111-1111-4111-8111-111111111111";
    const otherB = "22222222-2222-4222-8222-222222222222";
    const pathA = `live/${"a".repeat(32)}`;
    const pathB = `live/${"b".repeat(32)}`;
    const paths = new Map([
      [otherA, pathA],
      [otherB, pathB],
      [sessionId, mediaPath],
    ]);
    const lookup = createCachedMediaPathLookup({
      maxEntries: 2,
      now: () => 1_000,
      staleTtlMs: 60_000,
      async lookup(id) {
        if (failing) throw new Error("redis down");
        return paths.get(id) ?? null;
      },
    });

    expect(await lookup(otherA)).toBe(pathA);
    expect(await lookup(otherB)).toBe(pathB);
    expect(await lookup(otherA)).toBe(pathA);
    expect(await lookup(sessionId)).toBe(mediaPath);

    failing = true;
    expect(await lookup(otherA)).toBe(pathA);
    await expect(lookup(otherB)).rejects.toThrow("redis down");
  });

  test("treats stale-window hits as recent uses for LRU eviction", async () => {
    let failing = false;
    const otherA = "11111111-1111-4111-8111-111111111111";
    const otherB = "22222222-2222-4222-8222-222222222222";
    const pathA = `live/${"a".repeat(32)}`;
    const pathB = `live/${"b".repeat(32)}`;
    const paths = new Map([
      [otherA, pathA],
      [otherB, pathB],
      [sessionId, mediaPath],
    ]);
    const lookup = createCachedMediaPathLookup({
      maxEntries: 2,
      now: () => 1_000,
      staleTtlMs: 60_000,
      async lookup(id) {
        if (failing) throw new Error("redis down");
        return paths.get(id) ?? null;
      },
    });

    expect(await lookup(otherA)).toBe(pathA);
    expect(await lookup(otherB)).toBe(pathB);
    failing = true;
    expect(await lookup(otherA)).toBe(pathA);
    failing = false;
    expect(await lookup(sessionId)).toBe(mediaPath);

    failing = true;
    expect(await lookup(otherA)).toBe(pathA);
    await expect(lookup(otherB)).rejects.toThrow("redis down");
  });
});
