import { describe, expect, test } from "bun:test";
import type { Db } from "../../src/db/client";
import {
  outbox,
  streamSessions,
  webhookEvents,
  type StreamSessionStatus,
} from "../../src/db/schema";
import { DrizzleIngestEventStore } from "../../src/ingest/event-store";
import type { ResolvedIngestEvent } from "../../src/ingest/events";
import { TRANSCODE_START_TOPIC } from "../../src/outbox/schemas";

const channelId = "22222222-2222-4222-8222-222222222222";
const sessionId = "33333333-3333-4333-8333-333333333333";
const streamId = "44444444-4444-4444-8444-444444444444";
const eventId = "11111111-1111-4111-8111-111111111111";
const now = new Date("2026-01-01T00:00:10.000Z");

type FakeSession = {
  id: string;
  channelId: string;
  streamId: string;
  attempt: number;
  ingestNode: string | null;
  status: StreamSessionStatus;
  startedAt: Date;
  endingAt: Date | null;
  lastEventAt: Date | null;
};

function makeSession(overrides: Partial<FakeSession> = {}): FakeSession {
  return {
    id: sessionId,
    channelId,
    streamId,
    attempt: 1,
    ingestNode: "media-1",
    status: "ingesting",
    startedAt: new Date("2026-01-01T00:00:00.000Z"),
    endingAt: null,
    lastEventAt: null,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<ResolvedIngestEvent> = {}): ResolvedIngestEvent {
  return {
    eventId,
    type: "ready",
    at: new Date("2026-01-01T00:00:01.000Z"),
    pathHash: "a".repeat(64),
    ...overrides,
  };
}

function makeStore(options: { session?: FakeSession | null; existingEventIds?: string[] } = {}) {
  const session =
    options.session === undefined ? makeSession() : options.session;
  const seen = new Set(options.existingEventIds ?? []);
  const insertedWebhooks: Array<{
    eventId: string;
    type: string;
    payload: Record<string, unknown>;
    receivedAt?: Date;
  }> = [];
  const webhookUpdates: Array<{
    payload: Record<string, unknown>;
    processedAt?: Date;
  }> = [];
  const outboxRows: Array<{ topic: string; payload: Record<string, unknown> }> = [];

  const tx = {
    insert(table: unknown) {
      return {
        values(value: Record<string, unknown>) {
          if (table === webhookEvents) {
            return {
              onConflictDoNothing() {
                return {
                  async returning() {
                    const id = String(value.eventId);
                    if (seen.has(id)) return [];
                    seen.add(id);
                    insertedWebhooks.push(value as (typeof insertedWebhooks)[number]);
                    return [{ eventId: id }];
                  },
                };
              },
            };
          }
          if (table === outbox) {
            outboxRows.push(value as (typeof outboxRows)[number]);
            return Promise.resolve([]);
          }
          throw new Error("unexpected insert table");
        },
      };
    },
    select() {
      return {
        from(table: unknown) {
          if (table !== streamSessions) throw new Error("unexpected select table");
          const rows = session ? [session] : [];
          return {
            where() {
              return {
                limit() {
                  const promise = Promise.resolve(rows);
                  return {
                    for: async () => rows,
                    then: promise.then.bind(promise),
                    catch: promise.catch.bind(promise),
                    finally: promise.finally.bind(promise),
                  };
                },
              };
            },
          };
        },
      };
    },
    update(table: unknown) {
      return {
        set(patch: Record<string, unknown>) {
          return {
            where() {
              const run = () => {
                if (table === webhookEvents) {
                  webhookUpdates.push(
                    patch as (typeof webhookUpdates)[number],
                  );
                  return Promise.resolve([]);
                }
                if (table !== streamSessions) throw new Error("unexpected update table");
                if (!session) return Promise.resolve([]);
                if (patch.status === "live") {
                  if (session.status !== "ingesting" && session.status !== "ending") {
                    return Promise.resolve([]);
                  }
                  Object.assign(session, patch);
                  return Promise.resolve([{ id: session.id }]);
                }
                if (patch.status === "ending") {
                  if (session.status !== "live" && session.status !== "degraded") {
                    return Promise.resolve([]);
                  }
                  Object.assign(session, patch);
                  return Promise.resolve([{ id: session.id }]);
                }
                if (patch.status !== undefined) return Promise.resolve([]);
                Object.assign(session, patch);
                return Promise.resolve([]);
              };
              return {
                returning: async () => run(),
                then: (
                  resolve: (value: unknown) => void,
                  reject: (error: unknown) => void,
                ) => {
                  const promise = run();
                  return promise.then(resolve, reject);
                },
              };
            },
          };
        },
      };
    },
  };

  const db = {
    transaction: async (fn: (txArg: typeof tx) => Promise<unknown>) => fn(tx),
  };
  return {
    db: db as unknown as Db,
    session,
    insertedWebhooks,
    webhookUpdates,
    outboxRows,
  };
}

function apply(store: DrizzleIngestEventStore, overrides: {
  event?: Partial<ResolvedIngestEvent>;
  channelId?: string | null;
  sessionId?: string | null;
} = {}) {
  return store.applyEvent({
    event: makeEvent(overrides.event),
    channelId: overrides.channelId === undefined ? channelId : overrides.channelId,
    sessionId: overrides.sessionId === undefined ? sessionId : overrides.sessionId,
    now,
    reconnectGraceMs: 15_000,
  });
}

describe("DrizzleIngestEventStore", () => {
  test("first ready event marks the session live and enqueues transcode.start in one transaction", async () => {
    const fake = makeStore();
    const session = fake.session!;
    const store = new DrizzleIngestEventStore(fake.db);

    const result = await apply(store);
    const event = makeEvent();

    expect(result).toEqual({
      status: "processed",
      outcome: "marked_live",
      updatedSession: true,
      enqueued: true,
    });
    expect(session.status).toBe("live");
    expect(session.endingAt).toBeNull();
    expect(session.lastEventAt).toEqual(event.at);
    expect(fake.outboxRows).toEqual([
      {
        topic: TRANSCODE_START_TOPIC,
        payload: {
          version: 1,
          sessionId,
          streamId,
          channelId,
          attempt: 1,
          ingestNode: "media-1",
        },
      },
    ]);

    expect(fake.insertedWebhooks).toEqual([
      {
        eventId,
        type: "ready",
        payload: {
          type: "ready",
          at: event.at.toISOString(),
          pathHash: event.pathHash,
        },
        receivedAt: now,
      },
    ]);
    expect(fake.webhookUpdates).toHaveLength(1);
    expect(fake.webhookUpdates[0]?.processedAt).toEqual(now);
    expect(fake.webhookUpdates[0]?.payload).toEqual({
      type: "ready",
      at: event.at.toISOString(),
      pathHash: event.pathHash,
      channelId,
      sessionId,
      outcome: "marked_live",
    });
    expect(Object.keys(fake.webhookUpdates[0]?.payload ?? {}).sort()).toEqual([
      "at",
      "channelId",
      "outcome",
      "pathHash",
      "sessionId",
      "type",
    ]);
  });

  test("does not touch lifecycle or enqueue when the event ID was already applied", async () => {
    const fake = makeStore({ existingEventIds: [eventId] });
    const session = fake.session!;
    const store = new DrizzleIngestEventStore(fake.db);

    const result = await apply(store);

    expect(result).toEqual({ status: "duplicate" });
    expect(session.status).toBe("ingesting");
    expect(session.lastEventAt).toBeNull();
    expect(fake.outboxRows).toHaveLength(0);
    expect(fake.insertedWebhooks).toHaveLength(0);
    expect(fake.webhookUpdates).toHaveLength(0);
  });

  test("not_ready moves a live session to ending and records sanitized outcome", async () => {
    const fake = makeStore({
      session: makeSession({
        status: "live",
        lastEventAt: new Date("2026-01-01T00:00:00.000Z"),
      }),
    });
    const session = fake.session!;
    const store = new DrizzleIngestEventStore(fake.db);
    const event = makeEvent({ type: "unpublish", at: new Date("2026-01-01T00:00:05.000Z") });

    const result = await apply(store, { event });

    expect(result).toEqual({
      status: "processed",
      outcome: "marked_ending",
      updatedSession: true,
      enqueued: false,
    });
    expect(session.status).toBe("ending");
    expect(session.endingAt).toEqual(event.at);
    expect(session.lastEventAt).toEqual(event.at);
    expect(fake.outboxRows).toHaveLength(0);
    expect(fake.webhookUpdates[0]?.payload.outcome).toBe("marked_ending");
  });

  test("ignored active events advance lastEventAt without changing status", async () => {
    const fake = makeStore({
      session: makeSession({
        status: "live",
        lastEventAt: new Date("2026-01-01T00:00:00.000Z"),
      }),
    });
    const session = fake.session!;
    const store = new DrizzleIngestEventStore(fake.db);
    const event = makeEvent({ type: "ready", at: new Date("2026-01-01T00:00:05.000Z") });

    const result = await apply(store, { event });

    expect(result).toEqual({
      status: "processed",
      outcome: "ignored_already_active",
      updatedSession: false,
      enqueued: false,
    });
    expect(session.status).toBe("live");
    expect(session.lastEventAt).toEqual(event.at);
    expect(fake.outboxRows).toHaveLength(0);
    expect(fake.webhookUpdates[0]?.payload.outcome).toBe("ignored_already_active");
  });

  test("stale out-of-order events are recorded without mutating the session", async () => {
    const lastEventAt = new Date("2026-01-01T00:00:05.000Z");
    const fake = makeStore({
      session: makeSession({ status: "live", lastEventAt }),
    });
    const session = fake.session!;
    const store = new DrizzleIngestEventStore(fake.db);

    const result = await apply(store, {
      event: { type: "not_ready", at: new Date("2026-01-01T00:00:04.000Z") },
    });

    expect(result).toEqual({
      status: "processed",
      outcome: "ignored_stale_out_of_order",
      updatedSession: false,
      enqueued: false,
    });
    expect(session.status).toBe("live");
    expect(session.lastEventAt).toEqual(lastEventAt);
    expect(fake.webhookUpdates[0]?.payload.outcome).toBe("ignored_stale_out_of_order");
  });

  test("records unknown keys and missing sessions without touching lifecycle", async () => {
    const unknown = makeStore();
    const unknownStore = new DrizzleIngestEventStore(unknown.db);
    const unknownResult = await apply(unknownStore, {
      channelId: null,
      sessionId: null,
    });
    expect(unknownResult).toEqual({
      status: "processed",
      outcome: "ignored_unknown_key",
      updatedSession: false,
      enqueued: false,
    });
    expect(unknown.webhookUpdates[0]?.payload).toMatchObject({
      channelId: null,
      sessionId: null,
      outcome: "ignored_unknown_key",
    });

    const noSession = makeStore({ session: null });
    const noSessionStore = new DrizzleIngestEventStore(noSession.db);
    const noSessionResult = await apply(noSessionStore, {
      event: { eventId: "55555555-5555-4555-8555-555555555555" },
      sessionId: null,
    });
    expect(noSessionResult).toEqual({
      status: "processed",
      outcome: "ignored_no_session",
      updatedSession: false,
      enqueued: false,
    });
    expect(noSession.webhookUpdates[0]?.payload).toMatchObject({
      channelId,
      sessionId: null,
      outcome: "ignored_no_session",
    });
  });
});
