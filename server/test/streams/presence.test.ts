import { describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import {
  MAX_TRACKED_VIEWERS_PER_STREAM,
  RedisViewerPresenceStore,
  TOUCH_VIEWER_SCRIPT,
  VIEWER_HEARTBEAT_INTERVAL_MS,
  VIEWER_PRESENCE_TTL_MS,
  viewerPresenceKey,
} from "../../src/streams/presence";

const streamId = "11111111-1111-4111-8111-111111111111";
const viewerId = "22222222-2222-4222-8222-222222222222";
const nowMs = 1_700_000_000_000;

function fakeRedis(responses: { eval?: unknown[]; zcount?: unknown[] } = {}) {
  const evalCalls: Array<{ script: string; keys: number; args: string[] }> = [];
  const zcountCalls: Array<{ key: string; min: string; max: string }> = [];
  const evalResponses = responses.eval ?? [];
  const zcountResponses = responses.zcount ?? [];
  const redis = {
    async eval(script: string, keys: number, ...args: string[]) {
      evalCalls.push({ script, keys, args });
      if (evalResponses.length === 0) throw new Error("no fake eval response");
      return evalResponses.shift();
    },
    async zcount(key: string, min: string, max: string) {
      zcountCalls.push({ key, min, max });
      if (zcountResponses.length === 0) throw new Error("no fake zcount response");
      return zcountResponses.shift();
    },
  } as unknown as Redis;
  return { redis, evalCalls, zcountCalls };
}

describe("viewer presence keys and timing", () => {
  test("namespaces per-stream presence and uses a bounded heartbeat window", () => {
    expect(viewerPresenceKey(streamId)).toBe(`presence:viewers:${streamId}`);
    expect(VIEWER_HEARTBEAT_INTERVAL_MS).toBe(15_000);
    expect(VIEWER_PRESENCE_TTL_MS).toBe(30_000);
    expect(MAX_TRACKED_VIEWERS_PER_STREAM).toBe(100_000);
  });
});

describe("RedisViewerPresenceStore", () => {
  test("touches presence atomically with pruning, capping, and key expiry", async () => {
    const { redis, evalCalls } = fakeRedis({ eval: [3] });
    const store = new RedisViewerPresenceStore(redis, () => nowMs);

    expect(await store.heartbeat(streamId, viewerId)).toBe(3);
    expect(evalCalls).toEqual([
      {
        script: TOUCH_VIEWER_SCRIPT,
        keys: 1,
        args: [
          `presence:viewers:${streamId}`,
          String(nowMs),
          String(VIEWER_PRESENCE_TTL_MS),
          String(MAX_TRACKED_VIEWERS_PER_STREAM),
          viewerId,
        ],
      },
    ]);
    expect(TOUCH_VIEWER_SCRIPT).toContain("ZREMRANGEBYSCORE");
    expect(TOUCH_VIEWER_SCRIPT).toContain("ZREMRANGEBYRANK");
    expect(TOUCH_VIEWER_SCRIPT).toContain("PEXPIRE");
  });

  test("rejects invalid viewer IDs before touching Redis", async () => {
    const { redis, evalCalls } = fakeRedis({ eval: [1] });
    const store = new RedisViewerPresenceStore(redis);

    for (const invalid of ["", "not-a-uuid", "x".repeat(64)]) {
      await expect(store.heartbeat(streamId, invalid)).rejects.toThrow("invalid viewer id");
    }
    expect(evalCalls).toEqual([]);
  });

  test("rejects malformed heartbeat counts", async () => {
    for (const response of [0, -1, MAX_TRACKED_VIEWERS_PER_STREAM + 1, 1.5, "nope", null]) {
      const { redis } = fakeRedis({ eval: [response] });
      const store = new RedisViewerPresenceStore(redis, () => nowMs);
      await expect(store.heartbeat(streamId, viewerId)).rejects.toThrow(
        "unexpected viewer presence response",
      );
    }
  });

  test("counts only unexpired viewers without mutating the set", async () => {
    const { redis, zcountCalls } = fakeRedis({ zcount: [4, "0"] });
    const store = new RedisViewerPresenceStore(redis, () => nowMs);

    expect(await store.countActiveViewers(streamId)).toBe(4);
    expect(await store.countActiveViewers(streamId)).toBe(0);
    expect(zcountCalls).toEqual([
      { key: `presence:viewers:${streamId}`, min: `(${nowMs}`, max: "+inf" },
      { key: `presence:viewers:${streamId}`, min: `(${nowMs}`, max: "+inf" },
    ]);
  });

  test("rejects malformed active viewer counts", async () => {
    for (const response of [-1, 1.5, "nope", null, undefined]) {
      const { redis } = fakeRedis({ zcount: [response] });
      const store = new RedisViewerPresenceStore(redis, () => nowMs);
      await expect(store.countActiveViewers(streamId)).rejects.toThrow(
        "unexpected viewer presence count response",
      );
    }
  });
});
