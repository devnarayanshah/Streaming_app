import { randomUUID } from "node:crypto";
import type { StreamSessionStatus } from "../db/schema";
import type { Db } from "../db/client";
import type { ReconcilerLock } from "../media/lock";
import type { MediaApi } from "../media/client";
import type { MediaOutputStore } from "../media/output-store";
import type { MediaStore } from "../media/store";
import {
  finalizeSession,
  listActiveSessions,
  listSessionsPendingBindingCleanup,
  markSessionBindingsCleaned,
  markSessionDegraded,
  markSessionEnding,
  markSessionLive,
} from "../streams/service";
import type { WorkerLeaseInspector } from "../workers/lease";
import { isValidMediaPath } from "./auth";

const INGEST_STARTUP_GRACE_MS = 20_000;
export const DEFAULT_RECONNECT_GRACE_MS = 15_000;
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
  | { action: "finalize"; status: "offline" | "errored"; error: string | null };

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

export type ReconcileServices = {
  listActiveSessions: typeof listActiveSessions;
  listSessionsPendingBindingCleanup: typeof listSessionsPendingBindingCleanup;
  markSessionLive: typeof markSessionLive;
  markSessionEnding: typeof markSessionEnding;
  markSessionDegraded: typeof markSessionDegraded;
  finalizeSession: typeof finalizeSession;
  markSessionBindingsCleaned: typeof markSessionBindingsCleaned;
};

const defaultReconcileServices: ReconcileServices = {
  listActiveSessions,
  listSessionsPendingBindingCleanup,
  markSessionLive,
  markSessionEnding,
  markSessionDegraded,
  finalizeSession,
  markSessionBindingsCleaned,
};

export type ReconcileDeps = {
  db: Db;
  nodeId: string;
  mediaStore: MediaStore;
  mediaOutputStore?: MediaOutputStore;
  mediaApi: MediaApi;
  workerLeaseStore: WorkerLeaseInspector;
  now?: () => Date;
  reconnectGraceMs?: number;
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
};

async function cleanupSessionBindings(
  deps: ReconcileDeps,
  services: ReconcileServices,
  sessionId: string,
  now: Date,
): Promise<boolean> {
  let ok = true;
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
  if (ok) {
    try {
      await services.markSessionBindingsCleaned(deps.db, sessionId, now);
    } catch (error) {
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

  if (sessions.length === 0) {
    return summary;
  }

  // If MediaMTX is unreachable, let the error bubble up and leave active
  // sessions untouched. Marking streams offline during a control-plane blip
  // would be worse than waiting one more cycle.
  const paths = await deps.mediaApi.listPaths();
  const pathReady = new Map(paths.map((path) => [path.name, path.ready]));

  for (const session of sessions) {
    summary.checked += 1;
    const mediaPath = await deps.mediaStore.getSessionMediaPath(session.id);
    const validBinding = mediaPath !== null && isValidMediaPath(mediaPath);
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
      mediaPathReady: validBinding ? pathReady.get(mediaPath) === true : false,
      now,
      reconnectGraceMs: deps.reconnectGraceMs,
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
  workerLeaseStore,
  lock,
  intervalMs,
  reconnectGraceMs,
  workerLeaseTtlMs,
  workerLeaseGraceMs,
  now,
  log = () => {},
}: {
  db: Db;
  nodeId: string;
  mediaStore: MediaStore;
  mediaOutputStore?: MediaOutputStore;
  mediaApi: MediaApi;
  workerLeaseStore: WorkerLeaseInspector;
  lock: ReconcilerLock;
  intervalMs: number;
  reconnectGraceMs?: number;
  workerLeaseTtlMs?: number;
  workerLeaseGraceMs?: number;
  now?: () => Date;
  log?: (message: string, meta?: Record<string, unknown>) => void;
}): ReconcilerHandle {
  const owner = randomUUID();
  const lockTtlMs = Math.max(intervalMs * 3, 5000);
  let stopped = false;
  let holdingLock = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;

  const tick = async () => {
    try {
      if (!holdingLock) {
        holdingLock = await lock.acquire(owner, lockTtlMs);
      } else {
        holdingLock = await lock.refresh(owner, lockTtlMs);
      }
      if (!holdingLock) {
        return;
      }

      try {
        const summary = await reconcileOnce({
          db,
          nodeId,
          mediaStore,
          mediaOutputStore,
          mediaApi,
          workerLeaseStore,
          now,
          reconnectGraceMs,
          workerLeaseTtlMs,
          workerLeaseGraceMs,
        });
        if (
          summary.markedLive > 0 ||
          summary.markedEnding > 0 ||
          summary.markedDegraded > 0 ||
          summary.finalized > 0 ||
          summary.cleanedBindings > 0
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
