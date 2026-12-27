import { describe, expect, test } from "bun:test";
import type { Config } from "../../src/config/env";
import type { Db } from "../../src/db/client";
import { streamSessions, streams, type StreamSessionStatus } from "../../src/db/schema";
import type { MediaOutputStore } from "../../src/media/output-store";
import { playbackRoutes } from "../../src/playback/routes";

const streamId = "11111111-1111-4111-8111-111111111111";
const channelId = "22222222-2222-4222-8222-222222222222";
const sessionId = "33333333-3333-4333-8333-333333333333";
const secret = "p".repeat(32);

type StreamRow = typeof streams.$inferSelect;
type SessionRow = typeof streamSessions.$inferSelect;

const stream: StreamRow = {
  id: streamId,
  channelId,
  title: "Test stream",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
};

function sessionWith(status: StreamSessionStatus): SessionRow {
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

const config = {
  publicHlsBaseUrl: "http://localhost:8080/hls",
  playbackTokenSecret: secret,
  playbackTokenTtlMs: 120_000,
} as Config;

async function getPlayback(
  found: { stream: StreamRow; session: SessionRow | null } | null,
  mediaOutputStore?: MediaOutputStore,
) {
  const app = playbackRoutes({ db: fakeDb(found), config, mediaOutputStore });
  return app.handle(new Request(`http://localhost/api/streams/${streamId}/playback`));
}

function outputStore(calls: string[]): MediaOutputStore {
  return {
    async setSessionOutputPath() {},
    async getSessionOutputPath(id) {
      calls.push(id);
      return `worker/${id}/2`;
    },
    async deleteSessionOutputPath() {},
  };
}

describe("playback route", () => {
  test("returns a signed token and expiry for a live session", async () => {
    const response = await getPlayback({ stream, session: sessionWith("live") });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      url: string;
      expiresAt: string;
      token: string;
    };
    expect(body.status).toBe("live");
    expect(body.url).toBe(`http://localhost:8080/hls/${sessionId}/index.m3u8`);
    expect(body.token).toStartWith("v1.");
    const expiresAtMs = Date.parse(body.expiresAt);
    expect(expiresAtMs).toBeGreaterThan(Date.now());
    expect(expiresAtMs).toBeLessThanOrEqual(Date.now() + 121_000);
  });

  test("returns offline without a token when not live", async () => {
    for (const found of [
      { stream, session: sessionWith("ending") },
      { stream, session: null },
      null,
    ]) {
      const response = await getPlayback(found);
      if (!found) {
        expect(response.status).toBe(404);
      } else {
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ status: "offline" });
      }
    }
  });

  test("rejects malformed stream IDs", async () => {
    const app = playbackRoutes({ db: fakeDb(null), config });
    const response = await app.handle(
      new Request("http://localhost/api/streams/not-a-uuid/playback"),
    );
    expect(response.status).toBe(400);
  });

  test("only resolves worker output for live or degraded sessions", async () => {
    for (const status of ["ingesting", "transcoding", "ending", "offline", "errored"] as const) {
      const calls: string[] = [];
      const response = await getPlayback(
        { stream, session: sessionWith(status) },
        outputStore(calls),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "offline" });
      expect(calls).toEqual([]);
    }

    for (const status of ["live", "degraded"] as const) {
      const calls: string[] = [];
      const response = await getPlayback(
        { stream, session: sessionWith(status) },
        outputStore(calls),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { status: string; url: string };
      expect(body.status).toBe("live");
      expect(body.url).toBe(
        `http://localhost:8080/hls/${sessionId}/master.m3u8`,
      );
      expect(calls).toEqual([sessionId]);
    }
  });
});
