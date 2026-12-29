import { describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import { RedisMediaStore } from "../../src/media/redis-store";
import {
  SESSION_MEDIA_TTL_SECONDS,
  sessionMediaKey,
} from "../../src/media/store";

const sessionId = "11111111-1111-4111-8111-111111111111";
const mediaPath = `live/${"a".repeat(32)}`;

function fakeRedis(options: { expireResult?: number; getResult?: string | null } = {}) {
  const sets: Array<{ key: string; value: string; mode: string; ttl: number }> = [];
  const expires: Array<{ key: string; ttlSeconds: number }> = [];
  const deleted: string[] = [];
  const redis = {
    async set(key: string, value: string, mode: string, ttl: number) {
      sets.push({ key, value, mode, ttl });
      return "OK";
    },
    async get() {
      return options.getResult ?? null;
    },
    async expire(key: string, ttlSeconds: number) {
      expires.push({ key, ttlSeconds });
      return options.expireResult ?? 1;
    },
    async del(key: string) {
      deleted.push(key);
      return 1;
    },
  } as unknown as Redis;
  return { redis, sets, expires, deleted };
}

describe("RedisMediaStore", () => {
  test("writes and reads the session binding with a TTL", async () => {
    const { redis, sets } = fakeRedis({ getResult: mediaPath });
    const store = new RedisMediaStore(redis);

    await store.setSessionMediaPath(sessionId, mediaPath, SESSION_MEDIA_TTL_SECONDS);

    expect(sets).toEqual([
      {
        key: sessionMediaKey(sessionId),
        value: mediaPath,
        mode: "EX",
        ttl: SESSION_MEDIA_TTL_SECONDS,
      },
    ]);
    expect(await store.getSessionMediaPath(sessionId)).toBe(mediaPath);
  });

  test("refreshes an existing binding TTL without recreating it", async () => {
    const { redis, expires, sets } = fakeRedis({ expireResult: 1 });
    const store = new RedisMediaStore(redis);

    expect(
      await store.refreshSessionMediaPath(sessionId, SESSION_MEDIA_TTL_SECONDS),
    ).toBe(true);
    expect(expires).toEqual([
      { key: sessionMediaKey(sessionId), ttlSeconds: SESSION_MEDIA_TTL_SECONDS },
    ]);
    expect(sets).toEqual([]);
  });

  test("reports a missing binding without creating it", async () => {
    const { redis, expires, sets } = fakeRedis({ expireResult: 0 });
    const store = new RedisMediaStore(redis);

    expect(
      await store.refreshSessionMediaPath(sessionId, SESSION_MEDIA_TTL_SECONDS),
    ).toBe(false);
    expect(expires).toHaveLength(1);
    expect(sets).toEqual([]);
  });

  test("deletes the session binding", async () => {
    const { redis, deleted } = fakeRedis();
    const store = new RedisMediaStore(redis);

    await store.deleteSessionMediaPath(sessionId);
    expect(deleted).toEqual([sessionMediaKey(sessionId)]);
  });
});
