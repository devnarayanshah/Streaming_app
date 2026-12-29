import { describe, expect, test } from "bun:test";
import { loadConfig } from "../../src/config/env";
import type { Db } from "../../src/db/client";
import {
  computeIngestEventSignature,
  type IngestEventResult,
  type IngestEventService,
} from "../../src/ingest/events";
import { ingestRoutes } from "../../src/ingest/routes";
import type { IngestEvent } from "../../src/ingest/schemas";
import type { MediaStore } from "../../src/media/store";

const hookSecret = "hook-secret-".padEnd(32, "x");
const eventSecret = "event-secret-".padEnd(32, "x");
const workerSecret = "worker-secret-".padEnd(32, "x");
const playbackSecret = "playback-secret-".padEnd(32, "x");
const streamKey = `sk_live_${"a".repeat(32)}`;
const mediaPath = `live/${streamKey}`;
const eventId = "11111111-1111-4111-8111-111111111111";
const now = new Date("2026-01-01T00:00:00.000Z");
const timestamp = String(Math.floor(now.getTime() / 1000));

const config = loadConfig({
  DATABASE_URL: "postgresql://user:pass@localhost:5432/app",
  REDIS_URL: "redis://localhost:6379",
  MEDIA_HOOK_SECRET: hookSecret,
  MEDIA_EVENT_SECRET: eventSecret,
  WORKER_HOOK_SECRET: workerSecret,
  PLAYBACK_TOKEN_SECRET: playbackSecret,
});

const mediaStore: MediaStore = {
  async setSessionMediaPath() {},
  async getSessionMediaPath() {
    return null;
  },
  async refreshSessionMediaPath() {
    return false;
  },
  async deleteSessionMediaPath() {},
};

function eventBody(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    eventId,
    type: "ready",
    path: mediaPath,
    at: now.toISOString(),
    ...overrides,
  });
}

function sign(
  body: string,
  options: { timestamp?: string; secret?: string } = {},
): Record<string, string> {
  const ts = options.timestamp ?? timestamp;
  const secret = options.secret ?? eventSecret;
  return {
    "content-type": "application/json",
    "x-event-timestamp": ts,
    "x-event-signature": computeIngestEventSignature(secret, ts, body),
  };
}

function fakeService(
  result: IngestEventResult | (() => Promise<IngestEventResult>) = {
    status: "processed",
    outcome: "marked_live",
    updatedSession: true,
    enqueued: true,
  },
) {
  const calls: IngestEvent[] = [];
  const service: IngestEventService = {
    async process(event) {
      calls.push(event);
      return typeof result === "function" ? result() : result;
    },
  };
  return { service, calls };
}

function appWith(service: IngestEventService) {
  return ingestRoutes({
    db: {} as Db,
    config,
    mediaStore,
    eventService: service,
    now: () => now,
  });
}

function post(body: string, headers: Record<string, string>) {
  return new Request("http://localhost/internal/hooks/ingest", {
    method: "POST",
    headers,
    body,
  });
}

describe("POST /internal/hooks/ingest", () => {
  test("accepts a valid signed event and returns 202", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);
    const body = eventBody();

    const response = await app.handle(post(body, sign(body)));

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      eventId,
      type: "ready",
      path: mediaPath,
      at: now,
    });
  });

  test("returns 202 for duplicate or ignored valid events", async () => {
    const { service } = fakeService({ status: "duplicate" });
    const app = appWith(service);
    const body = eventBody();

    const response = await app.handle(post(body, sign(body)));

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ ok: true });
  });

  test("rejects missing or malformed timestamps with 401", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);
    const body = eventBody();

    const timestampMissing: Record<string, string> = {
      "content-type": "application/json",
      "x-event-signature": "0".repeat(64),
    };
    const badTimestamp: Record<string, string> = {
      ...sign(body),
      "x-event-timestamp": "not-a-timestamp",
    };
    const emptyTimestamp: Record<string, string> = {
      ...sign(body),
      "x-event-timestamp": "",
    };
    for (const headers of [timestampMissing, badTimestamp, emptyTimestamp]) {
      const response = await app.handle(post(body, headers));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: { code: "invalid_timestamp", message: "Invalid event timestamp" },
      });
    }
    expect(calls).toHaveLength(0);
  });

  test("rejects missing, malformed, or incorrect signatures with 401", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);
    const body = eventBody();

    const signatureMissing: Record<string, string> = {
      "content-type": "application/json",
      "x-event-timestamp": timestamp,
    };
    const badSignature: Record<string, string> = {
      ...sign(body),
      "x-event-signature": "not-hex",
    };
    const wrongSignature: Record<string, string> = {
      ...sign(body),
      "x-event-signature": "0".repeat(64),
    };
    for (const headers of [
      signatureMissing,
      badSignature,
      wrongSignature,
      sign(body, { secret: "wrong-secret-".padEnd(32, "x") }),
    ]) {
      const response = await app.handle(post(body, headers));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: { code: "invalid_signature", message: "Invalid event signature" },
      });
    }
    expect(calls).toHaveLength(0);
  });

  test("verifies the signature over the exact raw body bytes", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);
    const body = eventBody();
    const reformatted = JSON.stringify(JSON.parse(body), null, 2);

    const response = await app.handle(post(reformatted, sign(body)));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: "invalid_signature", message: "Invalid event signature" },
    });
    expect(calls).toHaveLength(0);
  });

  test("rejects stale timestamps only after the signature verifies", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);
    const body = eventBody();
    const stale = String(Math.floor(now.getTime() / 1000) - 120);

    const wrongSignature = await app.handle(
      post(body, {
        ...sign(body, { timestamp: stale }),
        "x-event-signature": "0".repeat(64),
      }),
    );
    expect(wrongSignature.status).toBe(401);
    expect(await wrongSignature.json()).toEqual({
      error: { code: "invalid_signature", message: "Invalid event signature" },
    });

    const staleResponse = await app.handle(post(body, sign(body, { timestamp: stale })));
    expect(staleResponse.status).toBe(401);
    expect(await staleResponse.json()).toEqual({
      error: { code: "stale_timestamp", message: "Stale event timestamp" },
    });
    expect(calls).toHaveLength(0);
  });

  test("rejects invalid JSON with a valid signature without echoing the payload", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);
    const body = `{"path":"${mediaPath}"`;

    const response = await app.handle(post(body, sign(body)));
    const text = await response.text();

    expect(response.status).toBe(400);
    expect(JSON.parse(text)).toEqual({
      error: { code: "invalid_request", message: "Invalid request" },
    });
    expect(text).not.toContain(streamKey);
    expect(calls).toHaveLength(0);
  });

  test("rejects schema-invalid events and malformed paths", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);

    for (const overrides of [
      { type: "unpublish_extra" },
      { eventId: "not-a-uuid" },
      { at: "2026-01-01T00:00:00" },
      { extra: true },
      { path: "live/short" },
      { path: `live/${"!".repeat(20)}` },
    ]) {
      const body = eventBody(overrides);
      const response = await app.handle(post(body, sign(body)));
      const text = await response.text();
      expect(response.status).toBe(400);
      expect(JSON.parse(text)).toMatchObject({
        error: { code: "invalid_request", message: "Invalid request" },
      });
      expect(text).not.toContain(streamKey);
    }
    expect(calls).toHaveLength(0);
  });

  test("returns 503 without leaking the stream key or secrets when processing fails", async () => {
    const { service } = fakeService(async () => {
      throw new Error(`database failed for ${mediaPath} using ${eventSecret}`);
    });
    const app = appWith(service);
    const body = eventBody();
    const originalError = console.error;
    const logged: unknown[] = [];
    console.error = (...args: unknown[]) => logged.push(args);
    try {
      const response = await app.handle(post(body, sign(body)));
      const text = await response.text();
      expect(response.status).toBe(503);
      expect(JSON.parse(text)).toEqual({
        error: { code: "event_unavailable", message: "Event processing unavailable" },
      });
      expect(text).not.toContain(streamKey);
      expect(JSON.stringify(logged)).not.toContain(streamKey);
      expect(JSON.stringify(logged)).not.toContain(eventSecret);
    } finally {
      console.error = originalError;
    }
  });

  test("rejects oversized bodies with 413 before processing", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);
    const body = `${eventBody()}${" ".repeat(17 * 1024)}`;

    const response = await app.handle(post(body, sign(body)));

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      error: { code: "payload_too_large", message: "Request body too large" },
    });
    expect(calls).toHaveLength(0);
  });

  test("rejects oversized chunked bodies that omit content-length", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"eventId":"'));
        controller.enqueue(encoder.encode("x".repeat(17 * 1024)));
        controller.close();
      },
    });
    const request = new Request("http://localhost/internal/hooks/ingest", {
      method: "POST",
      headers: sign("{}"),
      body: stream,
      duplex: "half",
    } as RequestInit);

    const response = await app.handle(request);

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      error: { code: "payload_too_large", message: "Request body too large" },
    });
    expect(calls).toHaveLength(0);
  });
});
