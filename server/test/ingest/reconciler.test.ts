import { describe, expect, test } from "bun:test";
import type { Db } from "../../src/db/client";
import type { MediaApi } from "../../src/media/client";
import type { MediaOutputStore } from "../../src/media/output-store";
import type { MediaStore } from "../../src/media/store";
import type { WorkerLeaseInspector } from "../../src/workers/lease";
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

  test("does not degrade a live session while a worker lease is active", () => {
    expect(
      planSessionReconciliation({
        status: "live",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: true,
        now: expired,
        workerLease: { state: "active" },
        workerLeaseTtlMs: 15_000,
        workerLeaseGraceMs: 30_000,
      }),
    ).toEqual({ action: "none" });
  });

  test("degrades a live session when its lease was never seen after the grace window", () => {
    const insideGrace = new Date(startedAt.getTime() + 29_999);
    const atGrace = new Date(startedAt.getTime() + 30_000);
    const base = {
      status: "live" as const,
      startedAt,
      endingAt: null,
      hasMediaBinding: true,
      mediaPathReady: true,
      workerLease: { state: "absent" as const, lastSeenAt: null },
      workerLeaseTtlMs: 15_000,
      workerLeaseGraceMs: 30_000,
    };

    expect(planSessionReconciliation({ ...base, now: insideGrace })).toEqual({
      action: "none",
    });
    expect(planSessionReconciliation({ ...base, now: atGrace })).toEqual({
      action: "mark_degraded",
      error: "worker_lease_missing",
    });
  });

  test("uses the last ingest event as the reference when no lease was ever seen", () => {
    const lastEventAt = new Date(startedAt.getTime() + 50_000);
    const now = new Date(startedAt.getTime() + 60_000);
    const base = {
      status: "live" as const,
      startedAt,
      endingAt: null,
      lastEventAt,
      hasMediaBinding: true,
      mediaPathReady: true,
      workerLease: { state: "absent" as const, lastSeenAt: null },
      workerLeaseTtlMs: 15_000,
      workerLeaseGraceMs: 30_000,
    };

    expect(planSessionReconciliation({ ...base, now })).toEqual({
      action: "none",
    });
    expect(
      planSessionReconciliation({
        ...base,
        now: new Date(lastEventAt.getTime() + 30_000),
      }),
    ).toEqual({ action: "mark_degraded", error: "worker_lease_missing" });
  });

  test("degrades a live session after a previously seen lease expires plus grace", () => {
    const lastSeenAt = new Date(startedAt.getTime() + 10_000);
    const base = {
      status: "live" as const,
      startedAt,
      endingAt: null,
      hasMediaBinding: true,
      mediaPathReady: true,
      workerLease: { state: "absent" as const, lastSeenAt },
      workerLeaseTtlMs: 15_000,
      workerLeaseGraceMs: 30_000,
    };

    expect(
      planSessionReconciliation({
        ...base,
        now: new Date(lastSeenAt.getTime() + 44_999),
      }),
    ).toEqual({ action: "none" });
    expect(
      planSessionReconciliation({
        ...base,
        now: new Date(lastSeenAt.getTime() + 45_000),
      }),
    ).toEqual({ action: "mark_degraded", error: "worker_lease_expired" });
  });

  test("leaves degraded sessions alone and does not lease-check non-live states", () => {
    const expiredLease = { state: "absent" as const, lastSeenAt: startedAt };
    expect(
      planSessionReconciliation({
        status: "degraded",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: true,
        now: expired,
        workerLease: expiredLease,
      }),
    ).toEqual({ action: "none" });

    for (const status of ["ingesting", "transcoding"] as const) {
      expect(
        planSessionReconciliation({
          status,
          startedAt,
          endingAt: null,
          hasMediaBinding: true,
          mediaPathReady: true,
          now: expired,
          workerLease: expiredLease,
        }),
      ).toEqual(status === "ingesting" ? { action: "mark_live" } : { action: "none" });
    }

    expect(
      planSessionReconciliation({
        status: "ending",
        startedAt,
        endingAt: new Date(startedAt.getTime() + 50_000),
        hasMediaBinding: true,
        mediaPathReady: false,
        now: expired,
        workerLease: expiredLease,
      }),
    ).toEqual({ action: "none" });
  });

  test("prioritizes a missing media path over worker lease loss", () => {
    expect(
      planSessionReconciliation({
        status: "live",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: expired,
        workerLease: { state: "absent", lastSeenAt: startedAt },
        workerLeaseTtlMs: 15_000,
        workerLeaseGraceMs: 30_000,
      }),
    ).toEqual({ action: "mark_ending" });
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

function makeLeaseInspector(
  overrides: Partial<WorkerLeaseInspector> = {},
): WorkerLeaseInspector {
  return {
    async inspect() {
      return { state: "absent", lastSeenAt: null };
    },
    ...overrides,
  };
}

type LiveSessionFixture = {
  id: string;
  channelId: string;
  status: "live" | "degraded" | "ingesting" | "transcoding" | "ending";
  attempt: number;
  startedAt: Date;
  endingAt: Date | null;
  lastEventAt: Date | null;
};

const liveSession: LiveSessionFixture = {
  id: sessionId,
  channelId: "22222222-2222-4222-8222-222222222222",
  status: "live",
  attempt: 2,
  startedAt,
  endingAt: null,
  lastEventAt: null,
};

function makeLiveDeps(
  overrides: Partial<ReconcileDeps> & {
    session?: Partial<LiveSessionFixture>;
    now?: () => Date;
  } = {},
): {
  deps: ReconcileDeps;
  degraded: Array<{ sessionId: string; error: string; expected?: { attempt?: number } }>;
} {
  const { session = {}, now = () => expired, ...rest } = overrides;
  const degraded: Array<{
    sessionId: string;
    error: string;
    expected?: { attempt?: number };
  }> = [];
  const activeSession = { ...liveSession, ...session };
  const deps: ReconcileDeps = {
    db: {} as Db,
    nodeId: "media-1",
    now,
    mediaStore: makeMediaStore({
      async getSessionMediaPath() {
        return mediaPath;
      },
    }),
    mediaApi: {
      async listPaths() {
        return [{ name: mediaPath, ready: true }];
      },
    },
    workerLeaseStore: makeLeaseInspector(),
    ...rest,
    services: {
      async listActiveSessions() {
        return [activeSession];
      },
      async listSessionsPendingBindingCleanup() {
        return [];
      },
      async markSessionDegraded(_db, id, error, expected) {
        degraded.push({ sessionId: id, error, expected });
        return true;
      },
      ...rest.services,
    },
  };
  return { deps, degraded };
}

describe("reconcileOnce worker lease detection", () => {
  test("marks a live session degraded when its lease is missing after grace", async () => {
    const { deps, degraded } = makeLiveDeps({
      now: () => expired,
      workerLeaseStore: makeLeaseInspector({
        async inspect() {
          return { state: "absent", lastSeenAt: null };
        },
      }),
    });

    const summary = await reconcileOnce(deps);
    expect(summary).toEqual({
      checked: 1,
      markedLive: 0,
      markedEnding: 0,
      markedDegraded: 1,
      finalized: 0,
      cleanedBindings: 0,
    });
    expect(degraded).toEqual([
      { sessionId, error: "worker_lease_missing", expected: { attempt: 2 } },
    ]);
  });

  test("marks a live session degraded when its lease expired plus grace", async () => {
    const { deps, degraded } = makeLiveDeps({
      now: () => expired,
      workerLeaseStore: makeLeaseInspector({
        async inspect() {
          return { state: "absent", lastSeenAt: startedAt };
        },
      }),
      workerLeaseTtlMs: 15_000,
      workerLeaseGraceMs: 30_000,
    });

    const summary = await reconcileOnce(deps);
    expect(summary.markedDegraded).toBe(1);
    expect(degraded).toEqual([
      { sessionId, error: "worker_lease_expired", expected: { attempt: 2 } },
    ]);
  });

  test("leaves a live session alone when a current-attempt lease is active or within grace", async () => {
    const active = makeLiveDeps({
      workerLeaseStore: makeLeaseInspector({
        async inspect() {
          return {
            state: "active",
            owner: "worker-a",
            attempt: 2,
            fence: 7,
            remainingTtlMs: 12_000,
            lastSeenAt: startedAt,
          };
        },
      }),
    });
    const activeSummary = await reconcileOnce(active.deps);
    expect(activeSummary.markedDegraded).toBe(0);
    expect(active.degraded).toEqual([]);

    const withinGrace = makeLiveDeps({
      now: () => fresh,
      workerLeaseStore: makeLeaseInspector({
        async inspect() {
          return { state: "absent", lastSeenAt: null };
        },
      }),
      workerLeaseGraceMs: 30_000,
    });
    const graceSummary = await reconcileOnce(withinGrace.deps);
    expect(graceSummary.markedDegraded).toBe(0);
    expect(withinGrace.degraded).toEqual([]);
  });

  test("treats an active lease from a stale attempt as absent", async () => {
    const { deps, degraded } = makeLiveDeps({
      workerLeaseStore: makeLeaseInspector({
        async inspect() {
          return {
            state: "active",
            owner: "worker-old",
            attempt: 1,
            fence: 3,
            remainingTtlMs: 12_000,
            lastSeenAt: null,
          };
        },
      }),
    });

    const summary = await reconcileOnce(deps);
    expect(summary.markedDegraded).toBe(1);
    expect(degraded).toEqual([
      { sessionId, error: "worker_lease_missing", expected: { attempt: 2 } },
    ]);
  });

  test("does not degrade degraded sessions or live sessions whose media path is gone", async () => {
    const degradedLease = makeLeaseInspector({
      async inspect() {
        return { state: "absent", lastSeenAt: startedAt };
      },
    });
    const alreadyDegraded = makeLiveDeps({
      session: { status: "degraded" },
      workerLeaseStore: degradedLease,
    });
    const degradedSummary = await reconcileOnce(alreadyDegraded.deps);
    expect(degradedSummary.markedDegraded).toBe(0);
    expect(degradedSummary.markedEnding).toBe(0);
    expect(alreadyDegraded.degraded).toEqual([]);

    const pathsGone = makeLiveDeps({
      workerLeaseStore: degradedLease,
      mediaApi: {
        async listPaths() {
          return [];
        },
      },
      services: {
        async markSessionEnding() {
          return true;
        },
      },
    });
    const endingSummary = await reconcileOnce(pathsGone.deps);
    expect(endingSummary).toEqual({
      checked: 1,
      markedLive: 0,
      markedEnding: 1,
      markedDegraded: 0,
      finalized: 0,
      cleanedBindings: 0,
    });
    expect(pathsGone.degraded).toEqual([]);
  });
});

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
      workerLeaseStore: makeLeaseInspector(),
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
      markedDegraded: 0,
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
      workerLeaseStore: makeLeaseInspector(),
      log: (message) => logs.push(message),
      services: {
        async listActiveSessions() {
          if (finalized) return [];
          return [
            {
              id: sessionId,
              channelId: "22222222-2222-4222-8222-222222222222",
              status: "ending",
              attempt: 1,
              startedAt,
              endingAt,
              lastEventAt: null,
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
      markedDegraded: 0,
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
      markedDegraded: 0,
      finalized: 0,
      cleanedBindings: 1,
    });
    expect(mediaDeleteAttempts).toBe(2);
    expect(outputDeleteAttempts).toBe(2);
    expect(markCleanedCalls).toBe(1);
  });
});
