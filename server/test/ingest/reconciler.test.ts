import { describe, expect, test } from "bun:test";
import type { Db } from "../../src/db/client";
import type { MediaApi } from "../../src/media/client";
import type { MediaOutputStore } from "../../src/media/output-store";
import type { MediaStore } from "../../src/media/store";
import {
  planSessionReconciliation,
  reconcileOnce,
  type ReconcileDeps,
} from "../../src/ingest/reconciler";

const startedAt = new Date("2026-01-01T00:00:00.000Z");
const fresh = new Date("2026-01-01T00:00:05.000Z");
const expired = new Date("2026-01-01T00:01:00.000Z");
const endingAt = new Date("2026-01-01T00:00:10.000Z");
const sessionId = "11111111-1111-4111-8111-111111111111";
const mediaPath = `live/${"a".repeat(32)}`;

describe("planSessionReconciliation", () => {
  test("waits for a fresh ingesting session to get a binding and become ready", () => {
    expect(
      planSessionReconciliation({
        status: "ingesting",
        startedAt,
        endingAt: null,
        hasMediaBinding: false,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "none" });

    expect(
      planSessionReconciliation({
        status: "ingesting",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "none" });
  });

  test("marks a ready ingesting session live", () => {
    expect(
      planSessionReconciliation({
        status: "ingesting",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: true,
        now: fresh,
      }),
    ).toEqual({ action: "mark_live" });
  });

  test("fails an ingesting session that never becomes ready", () => {
    expect(
      planSessionReconciliation({
        status: "ingesting",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: expired,
      }),
    ).toEqual({ action: "finalize", status: "errored", error: "ingest_not_ready" });

    expect(
      planSessionReconciliation({
        status: "ingesting",
        startedAt,
        endingAt: null,
        hasMediaBinding: false,
        mediaPathReady: false,
        now: expired,
      }),
    ).toEqual({ action: "finalize", status: "errored", error: "media_binding_missing" });
  });

  test("keeps live sessions live while ready and enters ending when the path disappears", () => {
    expect(
      planSessionReconciliation({
        status: "live",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: true,
        now: fresh,
      }),
    ).toEqual({ action: "none" });

    expect(
      planSessionReconciliation({
        status: "live",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "mark_ending" });

    expect(
      planSessionReconciliation({
        status: "degraded",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "mark_ending" });
  });

  test("keeps an ending session open during grace and resumes it if the path returns", () => {
    const now = new Date(endingAt.getTime() + 5_000);
    expect(
      planSessionReconciliation({
        status: "ending",
        startedAt,
        endingAt,
        hasMediaBinding: true,
        mediaPathReady: false,
        now,
        reconnectGraceMs: 15_000,
      }),
    ).toEqual({ action: "none" });

    expect(
      planSessionReconciliation({
        status: "ending",
        startedAt,
        endingAt,
        hasMediaBinding: true,
        mediaPathReady: true,
        now: expired,
        reconnectGraceMs: 15_000,
      }),
    ).toEqual({ action: "mark_live" });
  });

  test("finalizes an ending session after grace expires or if its binding is gone", () => {
    const afterGrace = new Date(endingAt.getTime() + 15_001);
    expect(
      planSessionReconciliation({
        status: "ending",
        startedAt,
        endingAt,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: afterGrace,
        reconnectGraceMs: 15_000,
      }),
    ).toEqual({ action: "finalize", status: "offline", error: null });

    expect(
      planSessionReconciliation({
        status: "ending",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "finalize", status: "offline", error: null });

    expect(
      planSessionReconciliation({
        status: "ending",
        startedAt,
        endingAt,
        hasMediaBinding: false,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "finalize", status: "offline", error: null });
  });

  test("handles transcoding and already-ended states", () => {
    expect(
      planSessionReconciliation({
        status: "transcoding",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: true,
        now: fresh,
      }),
    ).toEqual({ action: "none" });

    expect(
      planSessionReconciliation({
        status: "transcoding",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: expired,
      }),
    ).toEqual({ action: "finalize", status: "errored", error: "ingest_not_ready" });

    expect(
      planSessionReconciliation({
        status: "offline",
        startedAt,
        endingAt: null,
        hasMediaBinding: false,
        mediaPathReady: false,
        now: expired,
      }),
    ).toEqual({ action: "none" });
  });
});

function makeMediaStore(overrides: Partial<MediaStore> = {}): MediaStore {
  return {
    async setSessionMediaPath() {},
    async getSessionMediaPath() {
      return null;
    },
    async deleteSessionMediaPath() {},
    ...overrides,
  };
}

function makeOutputStore(overrides: Partial<MediaOutputStore> = {}): MediaOutputStore {
  return {
    async setSessionOutputPath() {},
    async getSessionOutputPath() {
      return null;
    },
    async deleteSessionOutputPath() {},
    ...overrides,
  };
}

describe("reconcileOnce binding cleanup", () => {
  test("retries failed binding cleanup with no active sessions and MediaMTX down", async () => {
    let mediaDeleteAttempts = 0;
    let outputDeleteAttempts = 0;
    const cleaned: Array<{ sessionId: string; now: Date }> = [];
    let mediaApiCalls = 0;
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];

    const deps: ReconcileDeps = {
      db: {} as Db,
      nodeId: "media-1",
      now: () => fresh,
      mediaStore: makeMediaStore({
        async deleteSessionMediaPath() {
          mediaDeleteAttempts += 1;
          if (mediaDeleteAttempts === 1) throw new Error("redis down");
        },
      }),
      mediaOutputStore: makeOutputStore({
        async deleteSessionOutputPath() {
          outputDeleteAttempts += 1;
        },
      }),
      mediaApi: {
        async listPaths() {
          mediaApiCalls += 1;
          throw new Error("mediamtx down");
        },
      },
      log: (message, meta) => logs.push({ message, meta }),
      services: {
        async listActiveSessions() {
          return [];
        },
        async listSessionsPendingBindingCleanup() {
          return cleaned.length === 0 ? [{ id: sessionId }] : [];
        },
        async markSessionBindingsCleaned(_db, id, now) {
          cleaned.push({ sessionId: id, now: now ?? new Date(0) });
        },
      },
    };

    const first = await reconcileOnce(deps);
    expect(first).toEqual({
      checked: 0,
      markedLive: 0,
      markedEnding: 0,
      finalized: 0,
      cleanedBindings: 0,
    });
    expect(mediaDeleteAttempts).toBe(1);
    expect(outputDeleteAttempts).toBe(1);
    expect(cleaned).toHaveLength(0);
    expect(logs.map((entry) => entry.message)).toEqual([
      "failed to delete media binding",
    ]);

    const second = await reconcileOnce(deps);
    expect(second.cleanedBindings).toBe(1);
    expect(mediaDeleteAttempts).toBe(2);
    expect(outputDeleteAttempts).toBe(2);
    expect(cleaned).toEqual([{ sessionId, now: fresh }]);
    expect(mediaApiCalls).toBe(0);
  });

  test("leaves cleanup pending when output binding deletion fails after finalize", async () => {
    let finalized = false;
    let cleanupDone = false;
    let mediaDeleteAttempts = 0;
    let outputDeleteAttempts = 0;
    let markCleanedCalls = 0;
    const logs: string[] = [];

    const deps: ReconcileDeps = {
      db: {} as Db,
      nodeId: "media-1",
      now: () => expired,
      mediaStore: makeMediaStore({
        async getSessionMediaPath() {
          return mediaPath;
        },
        async deleteSessionMediaPath() {
          mediaDeleteAttempts += 1;
        },
      }),
      mediaOutputStore: makeOutputStore({
        async deleteSessionOutputPath() {
          outputDeleteAttempts += 1;
          if (outputDeleteAttempts === 1) throw new Error("redis down");
        },
      }),
      mediaApi: {
        async listPaths() {
          return [];
        },
      },
      log: (message) => logs.push(message),
      services: {
        async listActiveSessions() {
          if (finalized) return [];
          return [
            {
              id: sessionId,
              channelId: "22222222-2222-4222-8222-222222222222",
              status: "ending",
              startedAt,
              endingAt,
            },
          ];
        },
        async listSessionsPendingBindingCleanup() {
          return finalized && !cleanupDone ? [{ id: sessionId }] : [];
        },
        async finalizeSession() {
          finalized = true;
          return true;
        },
        async markSessionBindingsCleaned() {
          markCleanedCalls += 1;
          cleanupDone = true;
        },
      },
    };

    const first = await reconcileOnce(deps);
    expect(first).toEqual({
      checked: 1,
      markedLive: 0,
      markedEnding: 0,
      finalized: 1,
      cleanedBindings: 0,
    });
    expect(mediaDeleteAttempts).toBe(1);
    expect(outputDeleteAttempts).toBe(1);
    expect(markCleanedCalls).toBe(0);
    expect(logs).toEqual(["failed to delete media output binding"]);

    const second = await reconcileOnce(deps);
    expect(second).toEqual({
      checked: 0,
      markedLive: 0,
      markedEnding: 0,
      finalized: 0,
      cleanedBindings: 1,
    });
    expect(mediaDeleteAttempts).toBe(2);
    expect(outputDeleteAttempts).toBe(2);
    expect(markCleanedCalls).toBe(1);
  });
});
