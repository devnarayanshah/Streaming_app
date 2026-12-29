import { randomUUID } from "node:crypto";
import { hashStreamKey } from "../channels/keys";
import { findChannelIdByKeyHash } from "../channels/service";
import type { StreamSessionStatus } from "../db/schema";
import type { Db } from "../db/client";
import type { ReconcilerLock } from "../media/lock";
import type { MediaApi, MediaPublisherKicker } from "../media/client";
import type { MediaOutputStore } from "../media/output-store";
import type { MediaProgressStore } from "../media/progress-store";
import { SESSION_MEDIA_TTL_SECONDS, type MediaStore } from "../media/store";
import {
  finalizeSession,
  findActiveSessionByChannelId,
  listActiveSessions,
  listSessionsPendingBindingCleanup,
  markSessionBindingsCleaned,
  markSessionDegraded,
  markSessionEnding,
  markSessionLive,
} from "../streams/service";
import type { WorkerLeaseInspector } from "../workers/lease";
import { isValidMediaPath, parsePublishStreamKey } from "./auth";

const INGEST_STARTUP_GRACE_MS = 20_000;
export const DEFAULT_RECONNECT_GRACE_MS = 15_000;
export const DEFAULT_INGEST_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_WORKER_LEASE_TTL_MS = 15_000;
export const DEFAULT_WORKER_LEASE_GRACE_MS = 30_000;

export type WorkerLeaseObservation =
  | { state: "active" }
  | { state: "absent"; lastSeenAt: Date | null };

export type ReconciliationInput = {
  status: StreamSessionStatus;
  startedAt: Date;
  endingAt: Date | null;
  lastEventAt?: Date | null;
  hasMediaBinding: boolean;
  mediaPathReady: boolean;
  now: Date;
  reconnectGraceMs?: number;
  idleForMs?: number;
  ingestIdleTimeoutMs?: number;
  workerLease?: WorkerLeaseObservation;
  workerLeaseTtlMs?: number;
  workerLeaseGraceMs?: number;
};

export type ReconciliationPlan =
  | { action: "none" }
  | { action: "mark_live" }
  | { action: "mark_ending" }
  | {
      action: "mark_degraded";
      error: "worker_lease_expired" | "worker_lease_missing";
    }
  | {
      action: "finalize";
      status: "offline" | "errored";
      error: string | null;
      kickPublisher?: true;
    };

function planWorkerLeaseLoss(
  input: ReconciliationInput,
  lease: Extract<WorkerLeaseObservation, { state: "absent" }>,
): ReconciliationPlan | null {
  const ttlMs = input.workerLeaseTtlMs ?? DEFAULT_WORKER_LEASE_TTL_MS;
  const graceMs = input.workerLeaseGraceMs ?? DEFAULT_WORKER_LEASE_GRACE_MS;

  if (lease.lastSeenAt) {
    const absentMs = input.now.getTime() - lease.lastSeenAt.getTime();
    if (absentMs >= ttlMs + graceMs) {
      return { action: "mark_degraded", error: "worker_lease_expired" };
    }
    return null;
  }

  const liveReference =
    input.lastEventAt && input.lastEventAt.getTime() > input.startedAt.getTime()
      ? input.lastEventAt
      : input.startedAt;
  if (input.now.getTime() - liveReference.getTime() >= graceMs) {
    return { action: "mark_degraded", error: "worker_lease_missing" };
  }
  return null;
}

export function planSessionReconciliation(input: ReconciliationInput): ReconciliationPlan {
  if (input.status === "offline" || input.status === "errored") {
    return { action: "none" };
  }

  const ageMs = input.now.getTime() - input.startedAt.getTime();
  const stillStarting = ageMs < INGEST_STARTUP_GRACE_MS;
  const reconnectGraceMs = input.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;

  if (!input.hasMediaBinding) {
    if (input.status === "ingesting" && stillStarting) {
      return { action: "none" };
    }
    if (input.status === "ending") {
      return { action: "finalize", status: "offline", error: null };
    }
    return { action: "finalize", status: "errored", error: "media_binding_missing" };
  }

  if (input.status === "ingesting" || input.status === "transcoding") {
    if (input.mediaPathReady) {
      return input.status === "ingesting" ? { action: "mark_live" } : { action: "none" };
    }
    if (stillStarting) {
      return { action: "none" };
    }
    return { action: "finalize", status: "errored", error: "ingest_not_ready" };
  }

  if (input.status === "live" || input.status === "degraded") {
    if (!input.mediaPathReady) {
      return { action: "mark_ending" };
    }
    const idleTimeoutMs =
      input.ingestIdleTimeoutMs ?? DEFAULT_INGEST_IDLE_TIMEOUT_MS;
    if (input.idleForMs !== undefined && input.idleForMs >= idleTimeoutMs) {
      return {
        action: "finalize",
        status: "errored",
        error: "ingest_idle",
        kickPublisher: true,
      };
    }
    if (input.status === "live" && input.workerLease?.state === "absent") {
      return planWorkerLeaseLoss(input, input.workerLease) ?? { action: "none" };
    }
    return { action: "none" };
  }

  if (input.status === "ending") {
    if (input.mediaPathReady) {
      return { action: "mark_live" };
    }
    if (!input.endingAt) {
      return { action: "finalize", status: "offline", error: null };
    }
    const graceRemaining = input.endingAt.getTime() + reconnectGraceMs - input.now.getTime();
    if (graceRemaining > 0) {
      return { action: "none" };
    }
    return { action: "finalize", status: "offline", error: null };
  }

  return { action: "none" };
}

export type ActiveSessionLookup = (
  db: Db,
  channelId: string,
) => Promise<{ id: string; ingestNode: string | null } | null>;

export type ReconcileServices = {
  listActiveSessions: typeof listActiveSessions;
  listSessionsPendingBindingCleanup: typeof listSessionsPendingBindingCleanup;
  markSessionLive: typeof markSessionLive;
  markSessionEnding: typeof markSessionEnding;
  markSessionDegraded: typeof markSessionDegraded;
  finalizeSession: typeof finalizeSession;
  markSessionBindingsCleaned: typeof markSessionBindingsCleaned;
  findChannelIdByKeyHash: typeof findChannelIdByKeyHash;
  findActiveSessionByChannelId: ActiveSessionLookup;
};

const defaultReconcileServices: ReconcileServices = {
  listActiveSessions,
  listSessionsPendingBindingCleanup,
  markSessionLive,
  markSessionEnding,
  markSessionDegraded,
  finalizeSession,
  markSessionBindingsCleaned,
  findChannelIdByKeyHash,
  findActiveSessionByChannelId,
};

export type ReconcileDeps = {
  db: Db;
  nodeId: string;
  mediaStore: MediaStore;
  mediaOutputStore?: MediaOutputStore;
  mediaApi: MediaApi;
  mediaProgressStore: MediaProgressStore;
  publisherKicker: MediaPublisherKicker;
  workerLeaseStore: WorkerLeaseInspector;
  now?: () => Date;
  reconnectGraceMs?: number;
  ingestIdleTimeoutMs: number;
  workerLeaseTtlMs?: number;
  workerLeaseGraceMs?: number;
  log?: (message: string, meta?: Record<string, unknown>) => void;
  services?: Partial<ReconcileServices>;
};

export type ReconcileSummary = {
  checked: number;
  markedLive: number;
  markedEnding: number;
  markedDegraded: number;
  finalized: number;
  cleanedBindings: number;
  orphanedPublishersKicked: number;
};

type PathOwnership = "owned" | "orphan" | "unknown";

// A publisher can finish the auth hook after a concurrent key revocation has
// already run its one-shot kick. Ownership is re-checked from current DB/Redis
// state for any MediaMTX path not bound by the active-session snapshot.
async function checkPathOwnership(
  deps: ReconcileDeps,
  services: ReconcileServices,
  path: string,
): Promise<PathOwnership> {
  const streamKey = parsePublishStreamKey(path);
  if (!streamKey) return "unknown";
  try {
    const channelId = await services.findChannelIdByKeyHash(
      deps.db,
      hashStreamKey(streamKey),
    );
    if (!channelId) return "orphan";
    const session = await services.findActiveSessionByChannelId(deps.db, channelId);
    if (!session || session.ingestNode !== deps.nodeId) return "orphan";
    const boundPath = await deps.mediaStore.getSessionMediaPath(session.id);
    return boundPath === path ? "owned" : "orphan";
  } catch (error) {
    deps.log?.("failed to check MediaMTX path ownership", {
      name: error instanceof Error ? error.name : "unknown",
    });
    return "unknown";
  }
}

async function kickOrphanedPublishers(
  deps: ReconcileDeps,
  services: ReconcileServices,
  summary: ReconcileSummary,
  paths: Array<{ name: string }>,
  boundPaths: Set<string>,
): Promise<void> {
  for (const path of paths) {
    if (boundPaths.has(path.name) || !isValidMediaPath(path.name)) continue;
    if ((await checkPathOwnership(deps, services, path.name)) !== "orphan") continue;

    let match: { kicked: number; failed: number } | null = null;
    try {
      const result = await deps.publisherKicker.kickPublishers(path.name);
      match = { kicked: result.kicked, failed: result.failed };
      if (result.kicked > 0) summary.orphanedPublishersKicked += 1;
    } catch (error) {
      deps.log?.("failed to kick orphaned publisher", {
        name: error instanceof Error ? error.name : "unknown",
      });
      continue;
    }
    if (match.failed > 0) {
      deps.log?.("failed to kick orphaned publisher", {
        kicked: match.kicked,
        failed: match.failed,
      });
    }
  }
}

async function cleanupSessionBindings(
  deps: ReconcileDeps,
  services: ReconcileServices,
  sessionId: string,
  now: Date,
): Promise<boolean> {
  let ok = true;
  // Invalidate worker ownership first: the output binding CAS requires this
  // lease, so a late worker refresh cannot recreate bindings after cleanup.
  try {
    await deps.workerLeaseStore.deleteLease(sessionId);
  } catch (error) {
    ok = false;
    deps.log?.("failed to delete worker lease", {
      sessionId,
      name: error instanceof Error ? error.name : "unknown",
    });
  }
  try {
    await deps.mediaStore.deleteSessionMediaPath(sessionId);
  } catch (error) {
    ok = false;
    deps.log?.("failed to delete media binding", {
      sessionId,
      name: error instanceof Error ? error.name : "unknown",
    });
  }
  if (deps.mediaOutputStore) {
    try {
      await deps.mediaOutputStore.deleteSessionOutputPath(sessionId);
    } catch (error) {
      ok = false;
      deps.log?.("failed to delete media output binding", {
        sessionId,
        name: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  try {
    await deps.mediaProgressStore.clearSessionProgress(sessionId);
  } catch (error) {
    deps.log?.("failed to clear media progress", {
      sessionId,
      name: error instanceof Error ? error.name : "unknown",
    });
  }
  if (ok) {
    try {
      await services.markSessionBindingsCleaned(deps.db, sessionId, now);
    } catch (error) {
      ok = false;
      deps.log?.("failed to mark session bindings cleaned", {
        sessionId,
        name: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  return ok;
}

export async function reconcileOnce(deps: ReconcileDeps): Promise<ReconcileSummary> {
  const services: ReconcileServices = {
    ...defaultReconcileServices,
    ...deps.services,
  };
  const summary: ReconcileSummary = {
    checked: 0,
    markedLive: 0,
    markedEnding: 0,
    markedDegraded: 0,
    finalized: 0,
    cleanedBindings: 0,
    orphanedPublishersKicked: 0,
  };
  const sessions = await services.listActiveSessions(deps.db, deps.nodeId);
  const now = deps.now?.() ?? new Date();

  // Finalized sessions whose binding deletion previously failed are retried
  // here instead of leaving stale Redis mappings until their 7-day TTL.
  // Cleanup runs even when there are no active sessions or MediaMTX is down.
  const pendingCleanup = await services.listSessionsPendingBindingCleanup(
    deps.db,
    deps.nodeId,
  );
  const activeIds = new Set(sessions.map((session) => session.id));
  for (const session of pendingCleanup) {
    if (activeIds.has(session.id)) continue;
    if (await cleanupSessionBindings(deps, services, session.id, now)) {
      summary.cleanedBindings += 1;
    }
  }

  let paths: Awaited<ReturnType<MediaApi["listPaths"]>>;
  try {
    paths = await deps.mediaApi.listPaths();
  } catch (error) {
    // If MediaMTX is unreachable, let the error bubble up and leave active
    // sessions untouched. Pending binding cleanup above still runs either way.
    if (sessions.length > 0) throw error;
    deps.log?.("failed to list MediaMTX paths", {
      name: error instanceof Error ? error.name : "unknown",
    });
    return summary;
  }

  if (sessions.length === 0) {
    await kickOrphanedPublishers(deps, services, summary, paths, new Set());
    return summary;
  }

  const pathByName = new Map(paths.map((path) => [path.name, path]));
  const boundPaths = new Set<string>();

  for (const session of sessions) {
    summary.checked += 1;
    const mediaPath = await deps.mediaStore.getSessionMediaPath(session.id);
    const validBinding = mediaPath !== null && isValidMediaPath(mediaPath);
    // Keep long-running sessions addressable past the initial binding TTL.
    // EXPIRE is non-creating, so this never races cleanup into a stale key.
    if (validBinding && mediaPath) {
      boundPaths.add(mediaPath);
      try {
        await deps.mediaStore.refreshSessionMediaPath(
          session.id,
          SESSION_MEDIA_TTL_SECONDS,
        );
      } catch (error) {
        deps.log?.("failed to refresh media binding", {
          sessionId: session.id,
          name: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    const boundPath = validBinding ? mediaPath : null;
    const pathState = boundPath ? pathByName.get(boundPath) : undefined;
    const mediaPathReady = pathState?.ready === true;

    let idleForMs: number | undefined;
    if (
      mediaPathReady &&
      pathState?.inboundBytes !== null &&
      pathState?.inboundBytes !== undefined &&
      (session.status === "live" || session.status === "degraded")
    ) {
      try {
        const progress = await deps.mediaProgressStore.observe({
          sessionId: session.id,
          inboundBytes: pathState.inboundBytes,
          now,
        });
        idleForMs = Math.max(0, now.getTime() - progress.lastAdvancedAt.getTime());
      } catch (error) {
        // Do not guess that a stream is idle when progress tracking is
        // unavailable; other lifecycle checks still run.
        deps.log?.("failed to observe media progress", {
          sessionId: session.id,
          name: error instanceof Error ? error.name : "unknown",
        });
      }
    }

    const lease = await deps.workerLeaseStore.inspect(session.id);
    const leaseMatchesSession =
      lease.state === "active" && lease.attempt === session.attempt;
    const workerLease: WorkerLeaseObservation = leaseMatchesSession
      ? { state: "active" }
      : { state: "absent", lastSeenAt: lease.lastSeenAt };
    const plan = planSessionReconciliation({
      status: session.status,
      startedAt: session.startedAt,
      endingAt: session.endingAt,
      lastEventAt: session.lastEventAt,
      hasMediaBinding: validBinding,
      mediaPathReady,
      now,
      reconnectGraceMs: deps.reconnectGraceMs,
      idleForMs,
      ingestIdleTimeoutMs: deps.ingestIdleTimeoutMs,
      workerLease,
      workerLeaseTtlMs: deps.workerLeaseTtlMs,
      workerLeaseGraceMs: deps.workerLeaseGraceMs,
    });

    if (plan.action === "mark_live") {
      if ((await services.markSessionLive(deps.db, session.id)).updated) {
        summary.markedLive += 1;
      }
      continue;
    }

    if (plan.action === "mark_ending") {
      if (await services.markSessionEnding(deps.db, session.id, now)) {
        summary.markedEnding += 1;
      }
      continue;
    }

    if (plan.action === "mark_degraded") {
      if (
        await services.markSessionDegraded(deps.db, session.id, plan.error, {
          attempt: session.attempt,
        })
      ) {
        summary.markedDegraded += 1;
      }
      continue;
    }

    if (plan.action === "finalize") {
      if (plan.kickPublisher) {
        if (!boundPath) continue;
        let kicked = false;
        try {
          const kick = await deps.publisherKicker.kickPublishers(boundPath);
          if (kick.failed > 0) {
            deps.log?.("failed to kick idle publisher", {
              sessionId: session.id,
              matched: kick.matched,
              failed: kick.failed,
            });
          } else {
            kicked = true;
          }
        } catch (error) {
          deps.log?.("failed to kick idle publisher", {
            sessionId: session.id,
            name: error instanceof Error ? error.name : "unknown",
          });
        }
        // Keep the session active until the publisher is gone, so a new
        // session cannot bind to the same still-live MediaMTX path.
        if (!kicked) continue;
      }
      const expected =
        session.status === "ending"
          ? { status: session.status, endingAt: session.endingAt }
          : { status: session.status };
      if (
        await services.finalizeSession(
          deps.db,
          session.id,
          plan.status,
          plan.error,
          expected,
        )
      ) {
        summary.finalized += 1;
        if (await cleanupSessionBindings(deps, services, session.id, now)) {
          summary.cleanedBindings += 1;
        }
      }
    }
  }

  await kickOrphanedPublishers(deps, services, summary, paths, boundPaths);
  return summary;
}

export type ReconcilerHandle = {
  stop: () => Promise<void>;
};

export function startReconciler({
  db,
  nodeId,
  mediaStore,
  mediaOutputStore,
  mediaApi,
  mediaProgressStore,
  publisherKicker,
  workerLeaseStore,
  lock,
  intervalMs,
  reconnectGraceMs,
  ingestIdleTimeoutMs,
  workerLeaseTtlMs,
  workerLeaseGraceMs,
  now,
  log = () => {},
  services,
  lockTtlMs: lockTtlMsOverride,
}: {
  db: Db;
  nodeId: string;
  mediaStore: MediaStore;
  mediaOutputStore?: MediaOutputStore;
  mediaApi: MediaApi;
  mediaProgressStore: MediaProgressStore;
  publisherKicker: MediaPublisherKicker;
  workerLeaseStore: WorkerLeaseInspector;
  lock: ReconcilerLock;
  intervalMs: number;
  reconnectGraceMs?: number;
  ingestIdleTimeoutMs: number;
  workerLeaseTtlMs?: number;
  workerLeaseGraceMs?: number;
  now?: () => Date;
  log?: (message: string, meta?: Record<string, unknown>) => void;
  services?: Partial<ReconcileServices>;
  lockTtlMs?: number;
}): ReconcilerHandle {
  const owner = randomUUID();
  const lockTtlMs = lockTtlMsOverride ?? Math.max(intervalMs * 3, 5000);
  // Refresh well before the lease can expire so one slow reconciliation pass
  // cannot hand the lock to another API replica mid-tick.
  const lockHeartbeatMs = Math.max(1, Math.floor(lockTtlMs / 3));
  let stopped = false;
  let holdingLock = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;

  const waitForRefresh = async (pending: Promise<void> | null) => {
    if (pending) await pending.catch(() => {});
  };

  const tick = async () => {
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let refreshInFlight: Promise<void> | null = null;
    let lockLost = false;

    const stopHeartbeat = () => {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const refreshLock = () => {
      if (lockLost || refreshInFlight) return;
      const run = (async () => {
        try {
          const renewed = await lock.refresh(owner, lockTtlMs);
          if (!renewed) {
            lockLost = true;
            holdingLock = false;
            stopHeartbeat();
            log("reconciler lock lost");
          }
        } catch (error) {
          // A transient refresh failure is retried on the next heartbeat; the
          // lease may still be held until its TTL expires.
          log("reconciler lock refresh failed", {
            name: error instanceof Error ? error.name : "unknown",
          });
        }
      })();
      refreshInFlight = run;
      void run.finally(() => {
        if (refreshInFlight === run) refreshInFlight = null;
      });
    };

    try {
      if (!holdingLock) {
        holdingLock = await lock.acquire(owner, lockTtlMs);
      } else {
        holdingLock = await lock.refresh(owner, lockTtlMs);
      }
      if (!holdingLock) {
        return;
      }

      heartbeatTimer = setInterval(refreshLock, lockHeartbeatMs);
      try {
        const summary = await reconcileOnce({
          db,
          nodeId,
          mediaStore,
          mediaOutputStore,
          mediaApi,
          mediaProgressStore,
          publisherKicker,
          workerLeaseStore,
          now,
          reconnectGraceMs,
          ingestIdleTimeoutMs,
          workerLeaseTtlMs,
          workerLeaseGraceMs,
          services,
        });
        if (
          summary.markedLive > 0 ||
          summary.markedEnding > 0 ||
          summary.markedDegraded > 0 ||
          summary.finalized > 0 ||
          summary.cleanedBindings > 0 ||
          summary.orphanedPublishersKicked > 0
        ) {
          log("reconciled stream sessions", { ...summary });
        }
      } catch (error) {
        log("reconcile failed", { name: error instanceof Error ? error.name : "unknown" });
      }
    } catch (error) {
      holdingLock = false;
      log("reconciler lock failed", { name: error instanceof Error ? error.name : "unknown" });
    } finally {
      stopHeartbeat();
      await waitForRefresh(refreshInFlight);
      if (!stopped) {
        timer = setTimeout(() => {
          inFlight = tick();
        }, intervalMs);
      }
    }
  };

  // Start after one interval so Redis has a moment to connect on startup;
  // ioredis rejects commands while it is still connecting.
  timer = setTimeout(() => {
    inFlight = tick();
  }, intervalMs);

  return {
    async stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await inFlight?.catch(() => {});
      if (holdingLock) {
        await lock.release(owner).catch(() => {});
        holdingLock = false;
      }
    },
  };
}
