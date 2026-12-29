import { describe, expect, test } from "bun:test";
import type { Db } from "../../src/db/client";
import { streamSessions, streams, type StreamSessionStatus } from "../../src/db/schema";
import type { ViewerPresenceStore } from "../../src/streams/presence";
import { streamRoutes } from "../../src/streams/routes";

const streamId = "11111111-1111-4111-8111-111111111111";
const channelId = "22222222-2222-4222-8222-222222222222";
const sessionId = "33333333-3333-4333-8333-333333333333";
const viewerId = "44444444-4444-4444-8444-444444444444";

type StreamRow = typeof streams.$inferSelect;
type SessionRow = typeof streamSessions.$inferSelect;

const stream: StreamRow = {
  id: streamId,
  channelId,
  title: "Test stream",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
};

function makeSession(status: StreamSessionStatus): SessionRow {
  return {
    id: sessionId,
    streamId,
    channelId,
    status,
    ingestNode: "media-1",
    mediaNode: "media-1",
    attempt: 1,
    source: null,
    renditions: null,
    error: null,
    viewerPeak: null,
    startedAt: new Date("2026-01-01T00:01:00.000Z"),
    endingAt: null,
    lastEventAt: null,
    endedAt: null,
    bindingsDeletedAt: null,
  };
}

function fakeDb(found: { stream: StreamRow; session: SessionRow | null } | null): Db {
  return {
    select() {
      let table: unknown;
      const chain = {
        from(value: unknown) {
          table = value;
          return chain;
        },
        where() {
          return chain;
        },
        orderBy() {
          return chain;
        },
        limit() {
          if (!found) return Promise.resolve([]);
          if (table === streams) return Promise.resolve([found.stream]);
          if (table === streamSessions) {
            return Promise.resolve(found.session ? [found.session] : []);
          }
          return Promise.resolve([]);
        },
      };
      return chain;
    },
  } as unknown as Db;
}

function presenceSpy(options: {
  count?: number | (() => Promise<number>);
  heartbeat?: number | (() => Promise<number>);
} = {}) {
  const calls = { count: [] as string[], heartbeat: [] as Array<[string, string]> };
  const store: ViewerPresenceStore = {
    async countActiveViewers(streamId) {
      calls.count.push(streamId);
      const value = options.count ?? 0;
      return typeof value === "function" ? value() : value;
    },
    async heartbeat(streamId, viewerId) {
      calls.heartbeat.push([streamId, viewerId]);
      const value = options.heartbeat ?? 1;
      return typeof value === "function" ? value() : value;
    },
  };
  return { store, calls };
}

async function captureErrors<T>(run: () => Promise<T>) {
  const original = console.error;
  const logs: string[] = [];
  console.error = (...args: unknown[]) => {
    logs.push(
      args
        .map((value) =>
          typeof value === "string" ? value : JSON.stringify(value),
        )
        .join(" "),
    );
  };
  try {
    return { value: await run(), logs };
  } finally {
    console.error = original;
  }
}

function getStream(found: { stream: StreamRow; session: SessionRow | null } | null, store?: ViewerPresenceStore) {
  const app = streamRoutes({ db: fakeDb(found), viewerPresenceStore: store });
  return app.handle(new Request(`http://localhost/api/streams/${streamId}`));
}

function heartbeatRequest(body: unknown, id: string = streamId) {
  return new Request(`http://localhost/api/streams/${id}/viewers/heartbeat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("stream routes viewer presence", () => {
  test("includes the active viewer count for live and degraded sessions", async () => {
    const { store, calls } = presenceSpy({ count: 42 });
    const response = await getStream({ stream, session: makeSession("live") }, store);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.viewerCount).toBe(42);
    expect(body.status).toBe("live");
    expect(calls.count).toEqual([streamId]);

    const degraded = await getStream({ stream, session: makeSession("degraded") }, store);
    expect((await degraded.json()).viewerCount).toBe(42);
  });

  test("reports zero viewers offline without querying Redis", async () => {
    const { store, calls } = presenceSpy({ count: () => Promise.reject(new Error("unused")) });
    for (const found of [{ stream, session: makeSession("ending") }, { stream, session: null }]) {
      const response = await getStream(found, store);
      expect(response.status).toBe(200);
      expect((await response.json()).viewerCount).toBe(0);
    }
    expect(calls.count).toEqual([]);
  });

  test("keeps status available and viewerCount null when presence lookup fails", async () => {
    const { store } = presenceSpy({ count: () => Promise.reject(new Error("redis down")) });
    const { value: response, logs } = await captureErrors(() =>
      getStream({ stream, session: makeSession("live") }, store),
    );
    expect(response.status).toBe(200);
    expect((await response.json()).viewerCount).toBeNull();
    expect(logs.join("\n")).toContain("viewer presence lookup failed");
    expect(logs.join("\n")).toContain(streamId);
    expect(logs.join("\n")).not.toContain("redis down");
  });

  test("reports null for a live session when no presence store is wired", async () => {
    const response = await getStream({ stream, session: makeSession("live") });
    expect(response.status).toBe(200);
    expect((await response.json()).viewerCount).toBeNull();
  });

  test("records viewer heartbeats with a visitor-generated UUID", async () => {
    const { store, calls } = presenceSpy({ heartbeat: 7 });
    const app = streamRoutes({
      db: fakeDb({ stream, session: makeSession("live") }),
      viewerPresenceStore: store,
    });

    const response = await app.handle(heartbeatRequest({ viewerId }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, viewerCount: 7 });
    expect(calls.heartbeat).toEqual([[streamId, viewerId]]);
  });

  test("rejects malformed heartbeat requests before touching presence", async () => {
    const { store, calls } = presenceSpy();
    const app = streamRoutes({
      db: fakeDb({ stream, session: makeSession("live") }),
      viewerPresenceStore: store,
    });

    const invalidViewer = await app.handle(heartbeatRequest({ viewerId: "not-a-uuid" }));
    expect(invalidViewer.status).toBe(400);
    expect((await invalidViewer.json()).error.code).toBe("invalid_request");

    const extraField = await app.handle(heartbeatRequest({ viewerId, streamId }));
    expect(extraField.status).toBe(400);

    const invalidStream = await app.handle(heartbeatRequest({ viewerId }, "not-a-uuid"));
    expect(invalidStream.status).toBe(400);
    expect(calls.heartbeat).toEqual([]);
  });

  test("returns 404 for an unknown stream and 409 when playback is not live", async () => {
    const unknown = streamRoutes({
      db: fakeDb(null),
      viewerPresenceStore: presenceSpy().store,
    });
    const missing = await unknown.handle(heartbeatRequest({ viewerId }));
    expect(missing.status).toBe(404);
    expect((await missing.json()).error.code).toBe("stream_not_found");

    const { store, calls } = presenceSpy();
    for (const found of [
      { stream, session: null },
      { stream, session: makeSession("ingesting") },
      { stream, session: makeSession("ending") },
      { stream, session: makeSession("offline") },
      { stream, session: makeSession("errored") },
    ]) {
      const app = streamRoutes({ db: fakeDb(found), viewerPresenceStore: store });
      const response = await app.handle(heartbeatRequest({ viewerId }));
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("stream_not_live");
    }
    expect(calls.heartbeat).toEqual([]);
  });

  test("sanitizes presence failures on heartbeat", async () => {
    const { store } = presenceSpy({
      heartbeat: () => Promise.reject(new Error("redis secret detail")),
    });
    const app = streamRoutes({
      db: fakeDb({ stream, session: makeSession("live") }),
      viewerPresenceStore: store,
    });
    const { value: response, logs } = await captureErrors(() =>
      app.handle(heartbeatRequest({ viewerId })),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: { code: "presence_unavailable", message: "Viewer presence is unavailable" },
    });
    expect(logs.join("\n")).toContain("viewer presence update failed");
    expect(logs.join("\n")).not.toContain("redis secret detail");
    expect(logs.join("\n")).not.toContain(viewerId);
  });
});
