import { describe, expect, test } from "bun:test";
import { hashStreamKey } from "../../src/channels/keys";
import {
  computeIngestEventSignature,
  createIngestEventService,
  hashEventPath,
  planIngestEventTransition,
  verifySignedIngestEvent,
  type EventStoreApplyInput,
  type EventStoreApplyResult,
  type EventStoreSession,
  type IngestEventSessionState,
  type IngestEventStore,
} from "../../src/ingest/events";
import type { IngestEvent } from "../../src/ingest/schemas";
import type { MediaStore } from "../../src/media/store";

const secret = "event-secret-".padEnd(32, "x");
const streamKey = `sk_live_${"a".repeat(32)}`;
const mediaPath = `live/${streamKey}`;
const channelId = "22222222-2222-4222-8222-222222222222";
const sessionId = "33333333-3333-4333-8333-333333333333";
const streamId = "44444444-4444-4444-8444-444444444444";
const eventId = "11111111-1111-4111-8111-111111111111";
const nowMs = Date.parse("2026-01-01T00:00:00.000Z");
const nowSeconds = String(Math.floor(nowMs / 1000));

describe("signed ingest event verification", () => {
  function verify(overrides: Partial<Parameters<typeof verifySignedIngestEvent>[0]> = {}) {
    const timestamp = overrides.timestamp ?? nowSeconds;
    const rawBody = overrides.rawBody ?? '{"ok":true}';
    return verifySignedIngestEvent({
      secret,
      timestamp,
      signature: computeIngestEventSignature(secret, timestamp, rawBody),
      rawBody,
      nowMs,
      maxSkewMs: 60_000,
      ...overrides,
    });
  }

  test("accepts a fresh HMAC-SHA256 signature over timestamp and exact body", () => {
    expect(verify()).toEqual({ ok: true });
  });

  test("rejects missing or malformed timestamps", () => {
    for (const timestamp of [null, undefined, "", "abc", "-1", "1.5", "1".repeat(13)]) {
      expect(verify({ timestamp })).toEqual({ ok: false, code: "invalid_timestamp" });
    }
  });

  test("rejects malformed or incorrect signatures", () => {
    for (const signature of [null, undefined, "", "not-hex", "a".repeat(63), "z".repeat(64)]) {
      expect(verify({ signature })).toEqual({ ok: false, code: "invalid_signature" });
    }
    expect(verify({ signature: "0".repeat(64) })).toEqual({
      ok: false,
      code: "invalid_signature",
    });
  });

  test("detects any body or timestamp tampering", () => {
    const signature = computeIngestEventSignature(secret, nowSeconds, '{"a":1}');
    expect(verify({ signature, rawBody: '{"a": 1}' })).toEqual({
      ok: false,
      code: "invalid_signature",
    });
    expect(verify({ signature, timestamp: String(Number(nowSeconds) + 1) })).toEqual({
      ok: false,
      code: "invalid_signature",
    });
  });

  test("checks the signature before enforcing the replay window", () => {
    const stale = String(Math.floor(nowMs / 1000) - 120);
    expect(verify({ timestamp: stale, signature: "0".repeat(64) })).toEqual({
      ok: false,
      code: "invalid_signature",
    });
    expect(verify({ timestamp: stale })).toEqual({ ok: false, code: "stale_timestamp" });
  });

  test("allows timestamps at the edge of the replay window and rejects beyond it", () => {
    const exact = String(Math.floor(nowMs / 1000) - 60);
    expect(verify({ timestamp: exact })).toEqual({ ok: true });
    const tooOld = String(Math.floor(nowMs / 1000) - 61);
    expect(verify({ timestamp: tooOld })).toEqual({ ok: false, code: "stale_timestamp" });
    const tooFar = String(Math.floor(nowMs / 1000) + 61);
    expect(verify({ timestamp: tooFar })).toEqual({ ok: false, code: "stale_timestamp" });
  });
});

describe("hashEventPath", () => {
  test("produces a stable hash that does not expose the path", () => {
    const hash = hashEventPath(mediaPath);
    expect(hash).toHaveLength(64);
    expect(hash).toBe(hashEventPath(mediaPath));
    expect(hash).not.toContain(streamKey);
    expect(hash).not.toContain("live/");
  });
});

describe("planIngestEventTransition", () => {
  const startedAt = new Date(nowMs);

  function state(overrides: Partial<IngestEventSessionState> = {}): IngestEventSessionState {
    return {
      status: "ingesting",
      startedAt,
      endingAt: null,
      lastEventAt: null,
      ...overrides,
    };
  }

  function event(type: "ready" | "not_ready" | "unpublish", atMs: number) {
    return { type, at: new Date(atMs) };
  }

  test("first ready marks ingesting live and enqueues transcode.start", () => {
    expect(planIngestEventTransition(state(), event("ready", nowMs + 1000), {
      reconnectGraceMs: 15_000,
    })).toEqual({
      transition: "mark_live",
      enqueue: true,
      updateLastEventAt: true,
      outcome: "marked_live",
    });
  });

  test("ready while already active is ignored but advances lastEventAt", () => {
    for (const status of ["live", "degraded", "transcoding"] as const) {
      expect(
        planIngestEventTransition(
          state({ status, lastEventAt: new Date(nowMs) }),
          event("ready", nowMs + 1000),
          { reconnectGraceMs: 15_000 },
        ),
      ).toEqual({
        transition: "none",
        enqueue: false,
        updateLastEventAt: true,
        outcome: "ignored_already_active",
      });
    }
  });

  test("ready resumes ending within the reclaim grace without enqueueing again", () => {
    const endingAt = new Date(nowMs + 10_000);
    expect(
      planIngestEventTransition(
        state({ status: "ending", endingAt, lastEventAt: endingAt }),
        event("ready", endingAt.getTime() + 15_000),
        { reconnectGraceMs: 15_000 },
      ),
    ).toEqual({
      transition: "mark_live",
      enqueue: false,
      updateLastEventAt: true,
      outcome: "resumed_live",
    });
  });

  test("ready after the reconnect grace or before ending is ignored as stale", () => {
    const endingAt = new Date(nowMs + 10_000);
    expect(
      planIngestEventTransition(
        state({ status: "ending", endingAt, lastEventAt: endingAt }),
        event("ready", endingAt.getTime() + 15_001),
        { reconnectGraceMs: 15_000 },
      ),
    ).toEqual({
      transition: "none",
      enqueue: false,
      updateLastEventAt: false,
      outcome: "ignored_reconnect_expired",
    });
    expect(
      planIngestEventTransition(
        state({ status: "ending", endingAt, lastEventAt: new Date(nowMs) }),
        event("ready", endingAt.getTime() - 2000),
        { reconnectGraceMs: 15_000 },
      ),
    ).toEqual({
      transition: "none",
      enqueue: false,
      updateLastEventAt: false,
      outcome: "ignored_stale_before_ending",
    });
  });

  test("accepts second-precision timestamps truncated just before the reference", () => {
    const endingAt = new Date(nowMs + 10_000);
    expect(
      planIngestEventTransition(
        state({ status: "ending", endingAt, lastEventAt: new Date(nowMs) }),
        event("ready", endingAt.getTime() - 1000),
        { reconnectGraceMs: 15_000 },
      ),
    ).toMatchObject({ transition: "mark_live", enqueue: false, outcome: "resumed_live" });
  });

  test("ready with an ending session missing endingAt is ignored", () => {
    expect(
      planIngestEventTransition(state({ status: "ending" }), event("ready", nowMs + 1000), {
        reconnectGraceMs: 15_000,
      }),
    ).toEqual({
      transition: "none",
      enqueue: false,
      updateLastEventAt: false,
      outcome: "ignored_missing_ending_at",
    });
  });

  test("ready on terminal sessions is ignored", () => {
    for (const status of ["offline", "errored"] as const) {
      expect(
        planIngestEventTransition(state({ status }), event("ready", nowMs + 1000), {
          reconnectGraceMs: 15_000,
        }),
      ).toEqual({
        transition: "none",
        enqueue: false,
        updateLastEventAt: false,
        outcome: "ignored_not_active",
      });
    }
  });

  test("not_ready and unpublish move live or degraded sessions to ending", () => {
    for (const type of ["not_ready", "unpublish"] as const) {
      for (const status of ["live", "degraded"] as const) {
        expect(
          planIngestEventTransition(state({ status, lastEventAt: new Date(nowMs) }), event(type, nowMs + 1000), {
            reconnectGraceMs: 15_000,
          }),
        ).toEqual({
          transition: "mark_ending",
          enqueue: false,
          updateLastEventAt: true,
          outcome: "marked_ending",
        });
      }
    }
  });

  test("not_ready and unpublish are ignored for ingesting, transcoding, and ending", () => {
    for (const type of ["not_ready", "unpublish"] as const) {
      expect(
        planIngestEventTransition(state({ status: "ingesting" }), event(type, nowMs), {
          reconnectGraceMs: 15_000,
        }),
      ).toEqual({
        transition: "none",
        enqueue: false,
        updateLastEventAt: true,
        outcome: "ignored_not_live",
      });
      expect(
        planIngestEventTransition(state({ status: "transcoding" }), event(type, nowMs), {
          reconnectGraceMs: 15_000,
        }),
      ).toEqual({
        transition: "none",
        enqueue: false,
        updateLastEventAt: true,
        outcome: "ignored_not_live",
      });
      expect(
        planIngestEventTransition(
          state({ status: "ending", endingAt: new Date(nowMs), lastEventAt: new Date(nowMs) }),
          event(type, nowMs + 1000),
          { reconnectGraceMs: 15_000 },
        ),
      ).toEqual({
        transition: "none",
        enqueue: false,
        updateLastEventAt: true,
        outcome: "ignored_already_ending",
      });
      for (const status of ["offline", "errored"] as const) {
        expect(
          planIngestEventTransition(state({ status }), event(type, nowMs), {
            reconnectGraceMs: 15_000,
          }),
        ).toEqual({
          transition: "none",
          enqueue: false,
          updateLastEventAt: false,
          outcome: "ignored_not_active",
        });
      }
    }
  });

  test("rejects events older than the session start or last applied event", () => {
    expect(
      planIngestEventTransition(state(), event("ready", startedAt.getTime() - 1001), {
        reconnectGraceMs: 15_000,
      }),
    ).toEqual({
      transition: "none",
      enqueue: false,
      updateLastEventAt: false,
      outcome: "ignored_stale_before_session",
    });
    expect(
      planIngestEventTransition(
        state({ status: "live", lastEventAt: new Date(nowMs + 5000) }),
        event("not_ready", nowMs + 4999),
        { reconnectGraceMs: 15_000 },
      ),
    ).toEqual({
      transition: "none",
      enqueue: false,
      updateLastEventAt: false,
      outcome: "ignored_stale_out_of_order",
    });
  });

  test("accepts an event timestamp slightly before session start due to truncation", () => {
    expect(
      planIngestEventTransition(state(), event("ready", startedAt.getTime() - 1000), {
        reconnectGraceMs: 15_000,
      }),
    ).toMatchObject({ transition: "mark_live", enqueue: true, outcome: "marked_live" });
  });
});

describe("createIngestEventService", () => {
  const startedAt = new Date(nowMs);
  const event: IngestEvent = {
    eventId,
    type: "ready",
    path: mediaPath,
    at: new Date(nowMs + 1000),
  };

  function fakeStore(overrides: Partial<IngestEventStore> = {}) {
    const applyCalls: EventStoreApplyInput[] = [];
    const keyHashCalls: string[] = [];
    const session: EventStoreSession = {
      id: sessionId,
      channelId,
      streamId,
      attempt: 1,
      ingestNode: "media-1",
      status: "ingesting",
      startedAt,
      endingAt: null,
      lastEventAt: null,
    };
    const store: IngestEventStore = {
      async findChannelIdByKeyHash(keyHash) {
        keyHashCalls.push(keyHash);
        return channelId;
      },
      async findActiveSessionByChannelId(id) {
        return id === channelId ? session : null;
      },
      async applyEvent(input): Promise<EventStoreApplyResult> {
        applyCalls.push(input);
        return {
          status: "processed",
          outcome: "marked_live",
          updatedSession: true,
          enqueued: true,
        };
      },
      ...overrides,
    };
    return { store, applyCalls, keyHashCalls };
  }

  function fakeMediaStore(boundPath: string | null): MediaStore {
    return {
      async setSessionMediaPath() {},
      async getSessionMediaPath() {
        return boundPath;
      },
      async refreshSessionMediaPath() {
        return false;
      },
      async deleteSessionMediaPath() {},
    };
  }

  test("resolves the session through key hash plus Redis binding and forwards only a path hash", async () => {
    const { store, applyCalls, keyHashCalls } = fakeStore();
    const service = createIngestEventService({
      store,
      mediaStore: fakeMediaStore(mediaPath),
      config: { reconnectGraceMs: 15_000 },
      now: () => new Date(nowMs + 2000),
    });

    const result = await service.process(event);

    expect(result).toEqual({
      status: "processed",
      outcome: "marked_live",
      updatedSession: true,
      enqueued: true,
    });
    expect(keyHashCalls).toEqual([hashStreamKey(streamKey)]);
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]).toEqual({
      event: {
        eventId,
        type: "ready",
        at: event.at,
        pathHash: hashEventPath(mediaPath),
      },
      channelId,
      sessionId,
      now: new Date(nowMs + 2000),
      reconnectGraceMs: 15_000,
    });
    expect(JSON.stringify(applyCalls[0])).not.toContain(streamKey);
    expect(JSON.stringify(applyCalls[0])).not.toContain("live/");
  });

  test("does not mutate lifecycle when the Redis binding does not match the event path", async () => {
    const { store, applyCalls } = fakeStore();
    const service = createIngestEventService({
      store,
      mediaStore: fakeMediaStore(`live/${"b".repeat(32)}`),
      config: { reconnectGraceMs: 15_000 },
    });

    await service.process(event);

    expect(applyCalls[0]?.channelId).toBe(channelId);
    expect(applyCalls[0]?.sessionId).toBeNull();
  });

  test("does not mutate lifecycle when the binding is missing or the key is unknown", async () => {
    const noBinding = fakeStore();
    const serviceWithMissingBinding = createIngestEventService({
      store: noBinding.store,
      mediaStore: fakeMediaStore(null),
      config: { reconnectGraceMs: 15_000 },
    });
    await serviceWithMissingBinding.process(event);
    expect(noBinding.applyCalls[0]?.sessionId).toBeNull();

    const unknownKey = fakeStore({
      async findChannelIdByKeyHash() {
        return null;
      },
    });
    const serviceWithUnknownKey = createIngestEventService({
      store: unknownKey.store,
      mediaStore: fakeMediaStore(mediaPath),
      config: { reconnectGraceMs: 15_000 },
    });
    await serviceWithUnknownKey.process(event);
    expect(unknownKey.applyCalls[0]?.channelId).toBeNull();
    expect(unknownKey.applyCalls[0]?.sessionId).toBeNull();
  });

  test("propagates store and Redis errors so the route can request a retry", async () => {
    const storeFailure = fakeStore({
      async findChannelIdByKeyHash() {
        throw new Error("db down");
      },
    });
    const service = createIngestEventService({
      store: storeFailure.store,
      mediaStore: fakeMediaStore(mediaPath),
      config: { reconnectGraceMs: 15_000 },
    });
    await expect(service.process(event)).rejects.toThrow("db down");

    const redisFailure = fakeStore();
    const redisMedia: MediaStore = {
      async setSessionMediaPath() {},
      async getSessionMediaPath() {
        throw new Error("redis down");
      },
      async refreshSessionMediaPath() {
        return false;
      },
      async deleteSessionMediaPath() {},
    };
    const serviceWithRedisFailure = createIngestEventService({
      store: redisFailure.store,
      mediaStore: redisMedia,
      config: { reconnectGraceMs: 15_000 },
    });
    await expect(serviceWithRedisFailure.process(event)).rejects.toThrow("redis down");
    expect(redisFailure.applyCalls).toHaveLength(0);
  });

  test("ignores malformed paths without touching the store or Redis", async () => {
    const { store, applyCalls } = fakeStore();
    let redisCalls = 0;
    const service = createIngestEventService({
      store,
      mediaStore: {
        async setSessionMediaPath() {},
        async getSessionMediaPath() {
          redisCalls += 1;
          return mediaPath;
        },
        async refreshSessionMediaPath() {
          return false;
        },
        async deleteSessionMediaPath() {},
      },
      config: { reconnectGraceMs: 15_000 },
    });

    const result = await service.process({ ...event, path: "live/short" });

    expect(result).toEqual({
      status: "processed",
      outcome: "ignored_invalid_path",
      updatedSession: false,
      enqueued: false,
    });
    expect(applyCalls).toHaveLength(0);
    expect(redisCalls).toBe(0);
  });

  test("passes duplicate results through unchanged", async () => {
    const { store } = fakeStore({
      async applyEvent() {
        return { status: "duplicate" };
      },
    });
    const service = createIngestEventService({
      store,
      mediaStore: fakeMediaStore(mediaPath),
      config: { reconnectGraceMs: 15_000 },
    });
    expect(await service.process(event)).toEqual({ status: "duplicate" });
  });
});
