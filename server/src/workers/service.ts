import { eq } from "drizzle-orm";
import type { Config } from "../config/env";
import type { Db } from "../db/client";
import { streamSessions, type StreamSessionStatus } from "../db/schema";
import { markSessionDegraded as markSessionDegradedInDb } from "../streams/service";
import type { WorkerLeaseStore } from "./lease";
import type {
  AcquireLeaseBody,
  LeaseTokenBody,
  WorkerDegradeReason,
  WorkerStatusBody,
} from "./schemas";

export type WorkerSession = {
  id: string;
  status: StreamSessionStatus;
  attempt: number;
};

export type WorkerSessionDegradeInput = {
  sessionId: string;
  attempt: number;
  reason: WorkerDegradeReason;
};

export type WorkerLeaseDeps = {
  findSession: (sessionId: string) => Promise<WorkerSession | null>;
  leaseStore: WorkerLeaseStore;
  leaseTtlMs: number;
  activeStatuses?: StreamSessionStatus[];
  markSessionDegraded: (input: WorkerSessionDegradeInput) => Promise<boolean>;
};

export type WorkerLease = {
  sessionId: string;
  attempt: number;
  workerId: string;
  fence: number;
  ttlMs: number;
};

export type WorkerLeaseErrorCode =
  | "session_not_found"
  | "session_not_active"
  | "attempt_mismatch"
  | "lease_conflict"
  | "lease_lost";

export type WorkerLeaseError = {
  ok: false;
  status: 404 | 409;
  code: WorkerLeaseErrorCode;
  message: string;
};

export type WorkerLeaseResult =
  | { ok: true; lease: WorkerLease }
  | WorkerLeaseError;

export type WorkerReleaseResult = { ok: true } | WorkerLeaseError;

export interface WorkerLeaseService {
  acquire(input: AcquireLeaseBody): Promise<WorkerLeaseResult>;
  renew(input: LeaseTokenBody): Promise<WorkerLeaseResult>;
  release(input: LeaseTokenBody): Promise<WorkerReleaseResult>;
  reportDegraded(input: WorkerStatusBody): Promise<WorkerReleaseResult>;
}

const ACTIVE_LEASE_STATUSES: StreamSessionStatus[] = [
  "ingesting",
  "transcoding",
  "live",
  "degraded",
  "ending",
];

const DEGRADABLE_STATUSES: StreamSessionStatus[] = ["live", "degraded"];

function leaseError(
  status: 404 | 409,
  code: WorkerLeaseErrorCode,
  message: string,
): WorkerLeaseError {
  return { ok: false, status, code, message };
}

export function createWorkerLeaseService(deps: WorkerLeaseDeps): WorkerLeaseService {
  return {
    async acquire(input) {
      const activeStatuses = deps.activeStatuses ?? ACTIVE_LEASE_STATUSES;
      const session = await deps.findSession(input.sessionId);
      if (!session) {
        return leaseError(404, "session_not_found", "Session not found");
      }
      if (!activeStatuses.includes(session.status)) {
        return leaseError(409, "session_not_active", "Session is not active");
      }
      if (session.attempt !== input.attempt) {
        return leaseError(409, "attempt_mismatch", "Job attempt does not match session");
      }

      const acquired = await deps.leaseStore.acquire({
        sessionId: input.sessionId,
        attempt: input.attempt,
        workerId: input.workerId,
        ttlMs: deps.leaseTtlMs,
      });
      if (!acquired.ok) {
        return leaseError(409, "lease_conflict", "Session is leased by another worker");
      }

      const token = {
        sessionId: input.sessionId,
        attempt: input.attempt,
        workerId: input.workerId,
        fence: acquired.fence,
      };
      const releaseAcquired = async () => {
        try {
          await deps.leaseStore.release(token);
        } catch {
          // The rejected worker never sees the fence, so an unreleased lease
          // expires on its own TTL instead of blocking a terminal response.
        }
      };

      // Finalization or key revocation can commit between the initial read and
      // the Redis acquire. Re-check after acquiring so a session that just
      // ended does not keep a stray lease or receive a fencing token.
      let current: WorkerSession | null;
      try {
        current = await deps.findSession(input.sessionId);
      } catch (error) {
        await releaseAcquired();
        throw error;
      }
      if (!current) {
        await releaseAcquired();
        return leaseError(404, "session_not_found", "Session not found");
      }
      if (!activeStatuses.includes(current.status)) {
        await releaseAcquired();
        return leaseError(409, "session_not_active", "Session is not active");
      }
      if (current.attempt !== input.attempt) {
        await releaseAcquired();
        return leaseError(409, "attempt_mismatch", "Job attempt does not match session");
      }

      return {
        ok: true,
        lease: { ...token, ttlMs: deps.leaseTtlMs },
      };
    },

    async renew(input) {
      const activeStatuses = deps.activeStatuses ?? ACTIVE_LEASE_STATUSES;
      // Heartbeats double as the worker's stop signal: once the session is
      // finalized, stop encoding promptly. DB/Redis failures throw and the
      // route reports 503, which workers treat as transient rather than as a
      // lease loss.
      const session = await deps.findSession(input.sessionId);
      if (!session) {
        return leaseError(404, "session_not_found", "Session not found");
      }
      if (!activeStatuses.includes(session.status)) {
        return leaseError(409, "session_not_active", "Session is not active");
      }
      if (session.attempt !== input.attempt) {
        return leaseError(409, "attempt_mismatch", "Job attempt does not match session");
      }

      const renewed = await deps.leaseStore.renew({
        sessionId: input.sessionId,
        attempt: input.attempt,
        workerId: input.workerId,
        fence: input.fence,
        ttlMs: deps.leaseTtlMs,
      });
      if (!renewed.ok) {
        return leaseError(409, "lease_lost", "Worker lease is no longer held");
      }
      return {
        ok: true,
        lease: {
          sessionId: input.sessionId,
          attempt: input.attempt,
          workerId: input.workerId,
          fence: input.fence,
          ttlMs: deps.leaseTtlMs,
        },
      };
    },

    async release(input) {
      const released = await deps.leaseStore.release({
        sessionId: input.sessionId,
        attempt: input.attempt,
        workerId: input.workerId,
        fence: input.fence,
      });
      if (!released.ok) {
        return leaseError(409, "lease_lost", "Worker lease is no longer held");
      }
      return { ok: true };
    },

    async reportDegraded(input) {
      const session = await deps.findSession(input.sessionId);
      if (!session) {
        return leaseError(404, "session_not_found", "Session not found");
      }
      if (!DEGRADABLE_STATUSES.includes(session.status)) {
        return leaseError(409, "session_not_active", "Session is not live");
      }
      if (session.attempt !== input.attempt) {
        return leaseError(409, "attempt_mismatch", "Job attempt does not match session");
      }

      // A stale worker can report only while it still holds the exact lease
      // owner/attempt/fence; do not extend the TTL just to verify.
      const held = await deps.leaseStore.verify({
        sessionId: input.sessionId,
        attempt: input.attempt,
        workerId: input.workerId,
        fence: input.fence,
      });
      if (!held.ok) {
        return leaseError(409, "lease_lost", "Worker lease is no longer held");
      }

      await deps.markSessionDegraded({
        sessionId: input.sessionId,
        attempt: input.attempt,
        reason: input.reason,
      });
      return { ok: true };
    },
  };
}

export function createWorkerLeaseDeps({
  db,
  config,
  leaseStore,
}: {
  db: Db;
  config: Pick<Config, "workerLeaseTtlMs">;
  leaseStore: WorkerLeaseStore;
}): WorkerLeaseDeps {
  return {
    async findSession(sessionId) {
      const [session] = await db
        .select({
          id: streamSessions.id,
          status: streamSessions.status,
          attempt: streamSessions.attempt,
        })
        .from(streamSessions)
        .where(eq(streamSessions.id, sessionId))
        .limit(1);
      return session ?? null;
    },
    leaseStore,
    leaseTtlMs: config.workerLeaseTtlMs,
    markSessionDegraded: (input) =>
      markSessionDegradedInDb(db, input.sessionId, input.reason, {
        attempt: input.attempt,
      }),
  };
}
