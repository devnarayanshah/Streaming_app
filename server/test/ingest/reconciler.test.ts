import { describe, expect, test } from "bun:test";
import { hashStreamKey } from "../../src/channels/keys";
import type { Db } from "../../src/db/client";
import type { MediaApi, MediaPublisherKicker } from "../../src/media/client";
import type { MediaOutputStore } from "../../src/media/output-store";
import type { MediaProgressStore } from "../../src/media/progress-store";
import {
  SESSION_MEDIA_TTL_SECONDS,
  type MediaStore,
} from "../../src/media/store";
import type { WorkerLeaseInspector } from "../../src/workers/lease";
import {
  DEFAULT_INGEST_IDLE_TIMEOUT_MS,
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

  test("finalizes live or degraded sessions after the ingest idle timeout", () => {
    const base = {
      startedAt,
      endingAt: null,
      hasMediaBinding: true,
      mediaPathReady: true,
      now: expired,
      workerLease: { state: "active" as const },
      workerLeaseTtlMs: 15_000,
      workerLeaseGraceMs: 30_000,
      ingestIdleTimeoutMs: 30_000,
    };

    expect(
      planSessionReconciliation({ ...base, status: "live", idleForMs: 29_999 }),
    ).toEqual({ action: "none" });
    expect(
      planSessionReconciliation({ ...base, status: "live", idleForMs: 30_000 }),
    ).toEqual({
      action: "finalize",
      status: "errored",
      error: "ingest_idle",
      kickPublisher: true,
    });
    expect(
      planSessionReconciliation({ ...base, status: "degraded", idleForMs: 30_000 }),
    ).toEqual({
      action: "finalize",
      status: "errored",
      error: "ingest_idle",
      kickPublisher: true,
    });
    expect(
      planSessionReconciliation({ ...base, status: "live", idleForMs: undefined }),
    ).toEqual({ action: "none" });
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
    async refreshSessionMediaPath() {
      return false;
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
    async deleteLease() {},
    ...overrides,
  };
}

function makeProgressStore(
  overrides: Partial<MediaProgressStore> = {},
): MediaProgressStore {
  return {
    async observe(input) {
      return {
        inboundBytes: input.inboundBytes,
        lastAdvancedAt: input.now,
        advanced: true,
      };
    },
    async clearSessionProgress() {},
    ...overrides,
  };
}

function makeKicker(
  overrides: Partial<MediaPublisherKicker> = {},
): MediaPublisherKicker {
  return {
    async kickPublishers() {
      return { matched: 0, kicked: 0, failed: 0 };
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
    ingestIdleTimeoutMs: DEFAULT_INGEST_IDLE_TIMEOUT_MS,
    mediaStore: makeMediaStore({
      async getSessionMediaPath() {
        return mediaPath;
      },
    }),
    mediaApi: {
      async listPaths() {
        return [{ name: mediaPath, ready: true, inboundBytes: 2048 }];
      },
    },
    mediaProgressStore: makeProgressStore(),
    publisherKicker: makeKicker(),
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

describe("reconcileOnce media binding refresh", () => {
  test("refreshes the media binding TTL for active valid bindings", async () => {
    const refreshCalls: Array<{ sessionId: string; ttlSeconds: number }> = [];
    const { deps } = makeLiveDeps({
      now: () => fresh,
      mediaStore: makeMediaStore({
        async getSessionMediaPath() {
          return mediaPath;
        },
        async refreshSessionMediaPath(id, ttlSeconds) {
          refreshCalls.push({ sessionId: id, ttlSeconds });
          return true;
        },
      }),
    });

    const summary = await reconcileOnce(deps);
    expect(summary).toEqual({
      checked: 1,
      markedLive: 0,
      markedEnding: 0,
      markedDegraded: 0,
      finalized: 0,
      cleanedBindings: 0,
      orphanedPublishersKicked: 0,
    });
    expect(refreshCalls).toEqual([
      { sessionId, ttlSeconds: SESSION_MEDIA_TTL_SECONDS },
    ]);
  });

  test("does not refresh when the binding is missing or malformed", async () => {
    let refreshCalls = 0;
    for (const binding of [null, "live/short"]) {
      const { deps } = makeLiveDeps({
        now: () => fresh,
        session: { status: "ingesting" },
        mediaStore: makeMediaStore({
          async getSessionMediaPath() {
            return binding;
          },
          async refreshSessionMediaPath() {
            refreshCalls += 1;
            return true;
          },
        }),
      });

      const summary = await reconcileOnce(deps);
      expect(summary.checked).toBe(1);
    }
    expect(refreshCalls).toBe(0);
  });

  test("logs refresh failures and continues reconciliation", async () => {
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const { deps, degraded } = makeLiveDeps({
      now: () => expired,
      mediaStore: makeMediaStore({
        async getSessionMediaPath() {
          return mediaPath;
        },
        async refreshSessionMediaPath() {
          throw new Error(`redis failed for ${mediaPath}`);
        },
      }),
      log: (message, meta) => logs.push({ message, meta }),
    });

    const summary = await reconcileOnce(deps);
    expect(summary.markedDegraded).toBe(1);
    expect(degraded).toEqual([
      { sessionId, error: "worker_lease_missing", expected: { attempt: 2 } },
    ]);
    expect(logs).toEqual([
      {
        message: "failed to refresh media binding",
        meta: { sessionId, name: "Error" },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(mediaPath);
  });
});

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
      orphanedPublishersKicked: 0,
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
      orphanedPublishersKicked: 0,
    });
    expect(pathsGone.degraded).toEqual([]);
  });
});

describe("reconcileOnce ingest idle timeout", () => {
  test("kicks and finalizes an idle publisher, then clears progress and bindings", async () => {
    const events: string[] = [];
    const finalized: Array<{
      sessionId: string;
      status: string;
      error: string | null;
      expected?: { status?: string; endingAt?: Date | null };
    }> = [];
    const cleaned: Date[] = [];
    const kickedPaths: string[] = [];

    const { deps } = makeLiveDeps({
      now: () => expired,
      mediaApi: {
        async listPaths() {
          return [{ name: mediaPath, ready: true, inboundBytes: 4096 }];
        },
      },
      mediaProgressStore: makeProgressStore({
        async observe(input) {
          return {
            inboundBytes: input.inboundBytes,
            lastAdvancedAt: new Date(input.now.getTime() - 30_000),
            advanced: false,
          };
        },
        async clearSessionProgress(id) {
          events.push(`clear:${id}`);
        },
      }),
      publisherKicker: makeKicker({
        async kickPublishers(path) {
          events.push("kick");
          kickedPaths.push(path);
          return { matched: 1, kicked: 1, failed: 0 };
        },
      }),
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
      services: {
        async finalizeSession(_db, id, status, error, expected) {
          events.push("finalize");
          finalized.push({ sessionId: id, status, error, expected });
          return true;
        },
        async markSessionBindingsCleaned(_db, _id, now) {
          events.push("cleaned");
          cleaned.push(now ?? new Date(0));
        },
      },
    });

    const summary = await reconcileOnce(deps);
    expect(summary).toEqual({
      checked: 1,
      markedLive: 0,
      markedEnding: 0,
      markedDegraded: 0,
      finalized: 1,
      cleanedBindings: 1,
      orphanedPublishersKicked: 0,
    });
    expect(kickedPaths).toEqual([mediaPath]);
    expect(finalized).toEqual([
      {
        sessionId,
        status: "errored",
        error: "ingest_idle",
        expected: { status: "live" },
      },
    ]);
    expect(events).toEqual(["kick", "finalize", `clear:${sessionId}`, "cleaned"]);
    expect(cleaned).toEqual([expired]);
  });

  test("resets idle time when the inbound byte counter advances", async () => {
    let now = expired;
    let currentBytes = 1000;
    let lastBytes = 1000;
    let lastAdvancedAt = new Date(expired.getTime() - 10_000);
    const finalizedErrors: Array<string | null> = [];
    let kickCalls = 0;

    const { deps } = makeLiveDeps({
      now: () => now,
      mediaApi: {
        async listPaths() {
          return [{ name: mediaPath, ready: true, inboundBytes: currentBytes }];
        },
      },
      mediaProgressStore: makeProgressStore({
        async observe(input) {
          const advanced = input.inboundBytes !== lastBytes;
          if (advanced) {
            lastBytes = input.inboundBytes;
            lastAdvancedAt = input.now;
          }
          return {
            inboundBytes: input.inboundBytes,
            lastAdvancedAt,
            advanced,
          };
        },
        async clearSessionProgress() {},
      }),
      publisherKicker: makeKicker({
        async kickPublishers() {
          kickCalls += 1;
          return { matched: 1, kicked: 1, failed: 0 };
        },
      }),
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
      services: {
        async finalizeSession(_db, _id, _status, error) {
          finalizedErrors.push(error);
          return true;
        },
        async markSessionBindingsCleaned() {},
      },
    });

    const first = await reconcileOnce(deps);
    expect(first.finalized).toBe(0);

    now = new Date(expired.getTime() + 40_000);
    currentBytes = 2000;
    const second = await reconcileOnce(deps);
    expect(second.finalized).toBe(0);
    expect(kickCalls).toBe(0);

    now = new Date(expired.getTime() + 80_000);
    const third = await reconcileOnce(deps);
    expect(third.finalized).toBe(1);
    expect(finalizedErrors).toEqual(["ingest_idle"]);
    expect(kickCalls).toBe(1);
  });

  test("also ends degraded sessions after the idle timeout", async () => {
    const finalizedErrors: Array<string | null> = [];
    const { deps } = makeLiveDeps({
      session: { status: "degraded" },
      now: () => expired,
      mediaProgressStore: makeProgressStore({
        async observe(input) {
          return {
            inboundBytes: input.inboundBytes,
            lastAdvancedAt: new Date(input.now.getTime() - 31_000),
            advanced: false,
          };
        },
        async clearSessionProgress() {},
      }),
      publisherKicker: makeKicker({
        async kickPublishers() {
          return { matched: 1, kicked: 1, failed: 0 };
        },
      }),
      services: {
        async finalizeSession(_db, _id, _status, error) {
          finalizedErrors.push(error);
          return true;
        },
        async markSessionBindingsCleaned() {},
      },
    });

    const summary = await reconcileOnce(deps);
    expect(summary.finalized).toBe(1);
    expect(finalizedErrors).toEqual(["ingest_idle"]);
  });

  test("keeps the session active and retries when kicking the idle publisher fails", async () => {
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const finalized: string[] = [];
    const cleared: string[] = [];
    const kickedPaths: string[] = [];
    let attempt = 0;

    const { deps } = makeLiveDeps({
      now: () => expired,
      log: (message, meta) => logs.push({ message, meta }),
      mediaProgressStore: makeProgressStore({
        async observe(input) {
          return {
            inboundBytes: input.inboundBytes,
            lastAdvancedAt: new Date(input.now.getTime() - 30_000),
            advanced: false,
          };
        },
        async clearSessionProgress(id) {
          cleared.push(id);
        },
      }),
      publisherKicker: makeKicker({
        async kickPublishers(path) {
          kickedPaths.push(path);
          attempt += 1;
          if (attempt === 1) return { matched: 2, kicked: 1, failed: 1 };
          if (attempt === 2) throw new Error(`kick failed for ${path}`);
          return { matched: 2, kicked: 2, failed: 0 };
        },
      }),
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
      services: {
        async finalizeSession(_db, id, status, error) {
          finalized.push(`${id}:${status}:${error}`);
          return true;
        },
        async markSessionBindingsCleaned() {},
      },
    });

    const first = await reconcileOnce(deps);
    expect(first.finalized).toBe(0);
    expect(first.cleanedBindings).toBe(0);
    expect(finalized).toEqual([]);
    expect(cleared).toEqual([]);

    const second = await reconcileOnce(deps);
    expect(second.finalized).toBe(0);
    expect(second.cleanedBindings).toBe(0);
    expect(finalized).toEqual([]);
    expect(cleared).toEqual([]);

    const third = await reconcileOnce(deps);
    expect(third.finalized).toBe(1);
    expect(third.cleanedBindings).toBe(1);
    expect(finalized).toEqual([`${sessionId}:errored:ingest_idle`]);
    expect(cleared).toEqual([sessionId]);
    expect(kickedPaths).toEqual([mediaPath, mediaPath, mediaPath]);
    expect(logs.map((entry) => entry.message)).toEqual([
      "failed to kick idle publisher",
      "failed to kick idle publisher",
    ]);
    expect(logs[0]?.meta).toEqual({ sessionId, matched: 2, failed: 1 });
    expect(logs[1]?.meta).toEqual({ sessionId, name: "Error" });
    const logged = JSON.stringify(logs);
    expect(logged).not.toContain(mediaPath);
    expect(logged).not.toContain("a".repeat(32));
  });

  test("does not guess idle when progress observation fails and keeps reconciling", async () => {
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const { deps, degraded } = makeLiveDeps({
      now: () => expired,
      log: (message, meta) => logs.push({ message, meta }),
      mediaProgressStore: makeProgressStore({
        async observe() {
          throw new Error(`progress backend failed for ${mediaPath}`);
        },
      }),
      workerLeaseStore: makeLeaseInspector({
        async inspect() {
          return { state: "absent", lastSeenAt: null };
        },
      }),
    });

    const summary = await reconcileOnce(deps);
    expect(summary.markedDegraded).toBe(1);
    expect(summary.finalized).toBe(0);
    expect(degraded).toEqual([
      { sessionId, error: "worker_lease_missing", expected: { attempt: 2 } },
    ]);
    expect(logs).toEqual([
      {
        message: "failed to observe media progress",
        meta: { sessionId, name: "Error" },
      },
    ]);
    const logged = JSON.stringify(logs);
    expect(logged).not.toContain(mediaPath);
    expect(logged).not.toContain("a".repeat(32));
  });

  test("does not observe or finalize when MediaMTX reports no inbound byte count", async () => {
    let observeCalls = 0;
    let kickCalls = 0;
    const { deps, degraded } = makeLiveDeps({
      now: () => expired,
      mediaApi: {
        async listPaths() {
          return [{ name: mediaPath, ready: true, inboundBytes: null }];
        },
      },
      mediaProgressStore: makeProgressStore({
        async observe(input) {
          observeCalls += 1;
          return {
            inboundBytes: input.inboundBytes,
            lastAdvancedAt: input.now,
            advanced: true,
          };
        },
      }),
      publisherKicker: makeKicker({
        async kickPublishers() {
          kickCalls += 1;
          return { matched: 0, kicked: 0, failed: 0 };
        },
      }),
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

    const summary = await reconcileOnce(deps);
    expect(observeCalls).toBe(0);
    expect(kickCalls).toBe(0);
    expect(summary.finalized).toBe(0);
    expect(summary.markedDegraded).toBe(0);
    expect(degraded).toEqual([]);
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
      ingestIdleTimeoutMs: DEFAULT_INGEST_IDLE_TIMEOUT_MS,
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
      mediaProgressStore: makeProgressStore(),
      publisherKicker: makeKicker(),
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
      orphanedPublishersKicked: 0,
    });
    expect(mediaDeleteAttempts).toBe(1);
    expect(outputDeleteAttempts).toBe(1);
    expect(cleaned).toHaveLength(0);
    expect(logs.map((entry) => entry.message)).toEqual([
      "failed to delete media binding",
      "failed to list MediaMTX paths",
    ]);

    const second = await reconcileOnce(deps);
    expect(second.cleanedBindings).toBe(1);
    expect(mediaDeleteAttempts).toBe(2);
    expect(outputDeleteAttempts).toBe(2);
    expect(cleaned).toEqual([{ sessionId, now: fresh }]);
    expect(mediaApiCalls).toBe(2);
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
      ingestIdleTimeoutMs: DEFAULT_INGEST_IDLE_TIMEOUT_MS,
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
      mediaProgressStore: makeProgressStore(),
      publisherKicker: makeKicker(),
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
      orphanedPublishersKicked: 0,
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
      orphanedPublishersKicked: 0,
    });
    expect(mediaDeleteAttempts).toBe(2);
    expect(outputDeleteAttempts).toBe(2);
    expect(markCleanedCalls).toBe(1);
  });

  test("keeps cleanup pending and retries when marking bindings cleaned fails", async () => {
    let marked = false;
    let markAttempts = 0;
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const deps: ReconcileDeps = {
      db: {} as Db,
      nodeId: "media-1",
      now: () => fresh,
      ingestIdleTimeoutMs: DEFAULT_INGEST_IDLE_TIMEOUT_MS,
      mediaStore: makeMediaStore(),
      mediaProgressStore: makeProgressStore(),
      publisherKicker: makeKicker(),
      mediaApi: {
        async listPaths() {
          return [];
        },
      },
      workerLeaseStore: makeLeaseInspector(),
      log: (message, meta) => logs.push({ message, meta }),
      services: {
        async listActiveSessions() {
          return [];
        },
        async listSessionsPendingBindingCleanup() {
          return marked ? [] : [{ id: sessionId }];
        },
        async markSessionBindingsCleaned() {
          markAttempts += 1;
          if (markAttempts === 1) throw new Error(`db failed for ${mediaPath}`);
          marked = true;
        },
      },
    };

    const first = await reconcileOnce(deps);
    expect(first.cleanedBindings).toBe(0);
    expect(markAttempts).toBe(1);
    expect(logs).toEqual([
      {
        message: "failed to mark session bindings cleaned",
        meta: { sessionId, name: "Error" },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(mediaPath);

    const second = await reconcileOnce(deps);
    expect(second.cleanedBindings).toBe(1);
    expect(markAttempts).toBe(2);
  });

  test("logs a progress clear failure without blocking the cleanup marker", async () => {
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const cleaned: string[] = [];
    const deps: ReconcileDeps = {
      db: {} as Db,
      nodeId: "media-1",
      now: () => fresh,
      ingestIdleTimeoutMs: DEFAULT_INGEST_IDLE_TIMEOUT_MS,
      mediaStore: makeMediaStore(),
      mediaProgressStore: makeProgressStore({
        async clearSessionProgress() {
          throw new Error(`redis failed for ${mediaPath}`);
        },
      }),
      publisherKicker: makeKicker(),
      mediaApi: {
        async listPaths() {
          return [];
        },
      },
      workerLeaseStore: makeLeaseInspector(),
      log: (message, meta) => logs.push({ message, meta }),
      services: {
        async listActiveSessions() {
          return [];
        },
        async listSessionsPendingBindingCleanup() {
          return [{ id: sessionId }];
        },
        async markSessionBindingsCleaned(_db, id) {
          cleaned.push(id);
        },
      },
    };

    const summary = await reconcileOnce(deps);
    expect(summary.cleanedBindings).toBe(1);
    expect(cleaned).toEqual([sessionId]);
    expect(logs).toEqual([
      {
        message: "failed to clear media progress",
        meta: { sessionId, name: "Error" },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(mediaPath);
  });

  test("deletes the worker lease before bindings and retries on lease deletion failure", async () => {
    const events: string[] = [];
    const cleaned: string[] = [];
    let leaseDeleteAttempts = 0;
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const deps: ReconcileDeps = {
      db: {} as Db,
      nodeId: "media-1",
      now: () => fresh,
      ingestIdleTimeoutMs: DEFAULT_INGEST_IDLE_TIMEOUT_MS,
      mediaStore: makeMediaStore({
        async deleteSessionMediaPath() {
          events.push("delete-media");
        },
      }),
      mediaOutputStore: makeOutputStore({
        async deleteSessionOutputPath() {
          events.push("delete-output");
        },
      }),
      mediaProgressStore: makeProgressStore(),
      publisherKicker: makeKicker(),
      mediaApi: {
        async listPaths() {
          return [];
        },
      },
      workerLeaseStore: makeLeaseInspector({
        async deleteLease() {
          events.push("delete-lease");
          leaseDeleteAttempts += 1;
          if (leaseDeleteAttempts === 1) {
            throw new Error(`redis lease delete failed for ${mediaPath}`);
          }
        },
      }),
      log: (message, meta) => logs.push({ message, meta }),
      services: {
        async listActiveSessions() {
          return [];
        },
        async listSessionsPendingBindingCleanup() {
          return cleaned.length === 0 ? [{ id: sessionId }] : [];
        },
        async markSessionBindingsCleaned(_db, id) {
          events.push("mark-cleaned");
          cleaned.push(id);
        },
      },
    };

    const first = await reconcileOnce(deps);
    expect(first.cleanedBindings).toBe(0);
    expect(cleaned).toEqual([]);
    expect(events.slice(0, 3)).toEqual([
      "delete-lease",
      "delete-media",
      "delete-output",
    ]);
    expect(logs).toEqual([
      {
        message: "failed to delete worker lease",
        meta: { sessionId, name: "Error" },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(mediaPath);

    const second = await reconcileOnce(deps);
    expect(second.cleanedBindings).toBe(1);
    expect(cleaned).toEqual([sessionId]);
    expect(leaseDeleteAttempts).toBe(2);
    expect(events.slice(3)).toEqual([
      "delete-lease",
      "delete-media",
      "delete-output",
      "mark-cleaned",
    ]);
  });
});

describe("reconcileOnce orphaned publisher cleanup", () => {
  const channelId = "22222222-2222-4222-8222-222222222222";
  const streamKey = "a".repeat(32);

  function makeOrphanDeps(overrides: Partial<ReconcileDeps> = {}) {
    const kickedPaths: string[] = [];
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const deps: ReconcileDeps = {
      db: {} as Db,
      nodeId: "media-1",
      now: () => fresh,
      ingestIdleTimeoutMs: DEFAULT_INGEST_IDLE_TIMEOUT_MS,
      mediaStore: makeMediaStore(),
      mediaProgressStore: makeProgressStore(),
      publisherKicker: makeKicker({
        async kickPublishers(path) {
          kickedPaths.push(path);
          return { matched: 1, kicked: 1, failed: 0 };
        },
      }),
      mediaApi: {
        async listPaths() {
          return [{ name: mediaPath, ready: true, inboundBytes: 128 }];
        },
      },
      workerLeaseStore: makeLeaseInspector(),
      log: (message, meta) => logs.push({ message, meta }),
      services: {
        async listActiveSessions() {
          return [];
        },
        async listSessionsPendingBindingCleanup() {
          return [];
        },
        async findChannelIdByKeyHash(_db, keyHash) {
          expect(keyHash).toBe(hashStreamKey(streamKey));
          return channelId;
        },
        async findActiveSessionByChannelId() {
          return null;
        },
        ...overrides.services,
      },
      ...overrides,
    };
    return { deps, kickedPaths, logs };
  }

  test("kicks a revoked-key path that has no active session binding", async () => {
    const { deps, kickedPaths, logs } = makeOrphanDeps();

    const summary = await reconcileOnce(deps);

    expect(summary.orphanedPublishersKicked).toBe(1);
    expect(kickedPaths).toEqual([mediaPath]);
    expect(logs).toEqual([]);
  });

  test("does not kick a path claimed by a session created after the active snapshot", async () => {
    const { deps, kickedPaths } = makeOrphanDeps({
      services: {
        async listActiveSessions() {
          return [];
        },
        async listSessionsPendingBindingCleanup() {
          return [];
        },
        async findChannelIdByKeyHash() {
          return channelId;
        },
        async findActiveSessionByChannelId() {
          return { id: sessionId, ingestNode: "media-1" };
        },
      },
    });
    deps.mediaStore = makeMediaStore({
      async getSessionMediaPath() {
        return mediaPath;
      },
    });

    const summary = await reconcileOnce(deps);

    expect(summary.orphanedPublishersKicked).toBe(0);
    expect(kickedPaths).toEqual([]);
  });

  test("kicks a path whose channel now points to a different bound path", async () => {
    const otherSession = "44444444-4444-4444-8444-444444444444";
    const otherPath = `live/sk_live_${"b".repeat(32)}`;
    const { deps, kickedPaths } = makeOrphanDeps({
      mediaApi: {
        async listPaths() {
          return [
            { name: otherPath, ready: true, inboundBytes: 64 },
            { name: mediaPath, ready: true, inboundBytes: 32 },
          ];
        },
      },
      services: {
        async listActiveSessions() {
          return [
            {
              id: otherSession,
              channelId,
              status: "live",
              attempt: 1,
              startedAt,
              endingAt: null,
              lastEventAt: null,
            },
          ];
        },
        async listSessionsPendingBindingCleanup() {
          return [];
        },
        async findChannelIdByKeyHash() {
          return channelId;
        },
        async findActiveSessionByChannelId() {
          return { id: otherSession, ingestNode: "media-1" };
        },
        async markSessionEnding() {
          return false;
        },
      },
    });
    deps.mediaStore = makeMediaStore({
      async getSessionMediaPath() {
        return otherPath;
      },
    });

    const summary = await reconcileOnce(deps);

    expect(summary.orphanedPublishersKicked).toBe(1);
    expect(kickedPaths).toEqual([mediaPath]);
  });

  test("skips the kick when path ownership cannot be checked", async () => {
    const { deps, kickedPaths, logs } = makeOrphanDeps({
      services: {
        async listActiveSessions() {
          return [];
        },
        async listSessionsPendingBindingCleanup() {
          return [];
        },
        async findChannelIdByKeyHash() {
          throw new Error(`db failed for ${mediaPath}`);
        },
      },
    });

    const summary = await reconcileOnce(deps);

    expect(summary.orphanedPublishersKicked).toBe(0);
    expect(kickedPaths).toEqual([]);
    expect(logs).toEqual([
      {
        message: "failed to check MediaMTX path ownership",
        meta: { name: "Error" },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(mediaPath);
  });

  test("logs bounded metadata when kicking an orphaned publisher fails", async () => {
    const { deps, logs } = makeOrphanDeps({
      publisherKicker: makeKicker({
        async kickPublishers() {
          return { matched: 1, kicked: 0, failed: 1 };
        },
      }),
    });

    const summary = await reconcileOnce(deps);

    expect(summary.orphanedPublishersKicked).toBe(0);
    expect(logs).toEqual([
      {
        message: "failed to kick orphaned publisher",
        meta: { kicked: 0, failed: 1 },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(mediaPath);
  });
});
