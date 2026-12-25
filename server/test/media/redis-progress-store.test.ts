import { describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import {
  OBSERVE_PROGRESS_SCRIPT,
  RedisMediaProgressStore,
} from "../../src/media/redis-progress-store";
import {
  SESSION_PROGRESS_TTL_MS,
  sessionProgressKey,
} from "../../src/media/progress-store";

const sessionId = "11111111-1111-4111-8111-111111111111";
const now = new Date("2026-01-01T00:00:10.000Z");
const earlier = new Date("2026-01-01T00:00:00.000Z");

function fakeRedis(responses: unknown[]) {
  const evalCalls: Array<{ script: string; keys: number; args: string[] }> = [];
  const deleted: string[] = [];
  const redis = {
    async eval(script: string, keys: number, ...args: string[]) {
      evalCalls.push({ script, keys, args });
      if (responses.length === 0) throw new Error("no fake response");
      return responses.shift();
    },
    async del(key: string) {
      deleted.push(key);
      return 1;
    },
  } as unknown as Redis;
  return { redis, evalCalls, deleted };
}

describe("media progress keys", () => {
  test("namespaces progress by session", () => {
    expect(sessionProgressKey(sessionId)).toBe(`ingest:progress:${sessionId}`);
    expect(SESSION_PROGRESS_TTL_MS).toBe(24 * 60 * 60 * 1000);
  });
});

describe("RedisMediaProgressStore", () => {
  test("records a changed byte counter and reports the observation time", async () => {
    const { redis, evalCalls } = fakeRedis([[1, now.getTime()]]);
    const store = new RedisMediaProgressStore(redis);

    expect(
      await store.observe({ sessionId, inboundBytes: 2048, now }),
    ).toEqual({
      inboundBytes: 2048,
      lastAdvancedAt: now,
      advanced: true,
    });
    expect(evalCalls).toEqual([
      {
        script: OBSERVE_PROGRESS_SCRIPT,
        keys: 1,
        args: [
          `ingest:progress:${sessionId}`,
          "2048",
          String(now.getTime()),
          String(SESSION_PROGRESS_TTL_MS),
        ],
      },
    ]);
  });

  test("keeps the original activity time when bytes do not change", async () => {
    const { redis, evalCalls } = fakeRedis([[0, earlier.getTime()]]);
    const store = new RedisMediaProgressStore(redis, 60_000);

    expect(
      await store.observe({ sessionId, inboundBytes: 2048, now }),
    ).toEqual({
      inboundBytes: 2048,
      lastAdvancedAt: earlier,
      advanced: false,
    });
    expect(evalCalls[0]?.args[3]).toBe("60000");
  });

  test("treats a counter reset to zero as changed activity", async () => {
    const { redis, evalCalls } = fakeRedis([[1, now.getTime()]]);
    const store = new RedisMediaProgressStore(redis);

    expect(
      await store.observe({ sessionId, inboundBytes: 0, now }),
    ).toEqual({
      inboundBytes: 0,
      lastAdvancedAt: now,
      advanced: true,
    });
    expect(evalCalls[0]?.args[1]).toBe("0");
  });

  test("rejects malformed script responses", async () => {
    const missing = new RedisMediaProgressStore(fakeRedis([["weird"]]).redis);
    await expect(
      missing.observe({ sessionId, inboundBytes: 1, now }),
    ).rejects.toThrow("unexpected media progress observation response");

    const badTime = new RedisMediaProgressStore(fakeRedis([[1, 0]]).redis);
    await expect(
      badTime.observe({ sessionId, inboundBytes: 1, now }),
    ).rejects.toThrow("unexpected media progress observation response");
  });

  test("clears session progress", async () => {
    const { redis, deleted } = fakeRedis([]);
    const store = new RedisMediaProgressStore(redis);
    await store.clearSessionProgress(sessionId);
    expect(deleted).toEqual([`ingest:progress:${sessionId}`]);
  });
});
