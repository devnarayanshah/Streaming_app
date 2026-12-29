import { describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import { JOB_STREAM_KEY, JOB_STREAM_MAX_LEN, RedisJobPublisher } from "../../src/outbox/redis-publisher";

describe("RedisJobPublisher", () => {
  test("publishes jobs to the stream:jobs Redis Stream with a keyless payload", async () => {
    const calls: unknown[][] = [];
    const fakeRedis = {
      async xadd(...args: unknown[]) {
        calls.push(args);
        return "1-0";
      },
    } as unknown as Redis;

    const publisher = new RedisJobPublisher(fakeRedis);
    const payload = {
      version: 1 as const,
      sessionId: "11111111-1111-4111-8111-111111111111",
      streamId: "22222222-2222-4222-8222-222222222222",
      channelId: "33333333-3333-4333-8333-333333333333",
      attempt: 2,
      ingestNode: "media-1",
    };
    const enqueuedAt = "2026-01-01T00:00:00.000Z";

    await publisher.publish({
      jobId: "42",
      topic: "transcode.start",
      payload,
      enqueuedAt,
    });

    expect(calls).toEqual([
      [
        JOB_STREAM_KEY,
        "MAXLEN",
        "~",
        String(JOB_STREAM_MAX_LEN),
        "*",
        "jobId",
        "42",
        "topic",
        "transcode.start",
        "payload",
        JSON.stringify(payload),
        "enqueuedAt",
        enqueuedAt,
      ],
    ]);
    expect(JOB_STREAM_KEY).toBe("stream:jobs");
    expect(JOB_STREAM_MAX_LEN).toBe(100_000);
    expect(JSON.stringify(calls)).not.toContain("sk_live_");
  });
});
