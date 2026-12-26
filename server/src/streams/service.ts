import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  channels,
  outbox,
  streams,
  streamKeys,
  streamSessions,
  type StreamSessionStatus,
} from "../db/schema";
import {
  buildTranscodeStartPayload,
  TRANSCODE_START_TOPIC,
} from "../outbox/schemas";

export const ACTIVE_SESSION_STATUSES: StreamSessionStatus[] = [
  "ingesting",
  "transcoding",
  "live",
  "degraded",
  "ending",
];

export async function upsertStreamForChannel(
  db: Db,
  channelId: string,
  title: string | undefined,
) {
  const normalizedTitle = title?.trim();
  const [stream] = await db
    .insert(streams)
    .values({ channelId, title: normalizedTitle ?? "" })
    .onConflictDoUpdate({
      target: streams.channelId,
      set: {
        title: normalizedTitle === undefined ? sql`${streams.title}` : normalizedTitle,
      },
    })
    .returning();
  return stream;
}

export type StartSessionResult =
  | {
      ok: true;
      session: typeof streamSessions.$inferSelect;
      stream: typeof streams.$inferSelect;
      resumed: boolean;
    }
  | { ok: false; reason: "duplicate" | "channel_missing" | "key_revoked" };

export function isReconnectAllowed(
  endingAt: Date | null,
  now: Date,
  reconnectGraceMs: number,
): boolean {
  if (!endingAt) return false;
  return now.getTime() - endingAt.getTime() <= reconnectGraceMs;
}

// Locks the channel row so concurrent publish attempts for the same channel
// cannot both pass the active-session check and race the partial unique index.
// A publisher reconnecting while the old session is in its disconnect grace
// window resumes that same session instead of being rejected as a duplicate.
export async function startSessionForChannel(
  db: Db,
  channelId: string,
  ingestNode: string,
  options: { keyId: string; now?: Date; reconnectGraceMs?: number },
): Promise<StartSessionResult> {
  const now = options.now ?? new Date();
  const reconnectGraceMs = options.reconnectGraceMs ?? 15_000;
  return db.transaction(async (tx) => {
    const [channel] = await tx
      .select({ id: channels.id })
      .from(channels)
      .where(eq(channels.id, channelId))
      .for("update");

    if (!channel) {
      return { ok: false, reason: "channel_missing" };
    }

    // Re-check the exact key under the channel lock. A concurrent rotation or
    // revocation cannot commit between this check and session creation.
    const [activeKey] = await tx
      .select({ id: streamKeys.id })
      .from(streamKeys)
      .where(
        and(
          eq(streamKeys.id, options.keyId),
          eq(streamKeys.channelId, channelId),
          isNull(streamKeys.revokedAt),
        ),
      )
      .limit(1);
    if (!activeKey) {
      return { ok: false, reason: "key_revoked" };
    }

    const [stream] = await tx
      .insert(streams)
      .values({ channelId, title: "" })
      .onConflictDoUpdate({
        target: streams.channelId,
        set: { title: sql`${streams.title}` },
      })
      .returning();

    if (!stream) {
      throw new Error("failed to create stream for channel");
    }

    const [existing] = await tx
      .select()
      .from(streamSessions)
      .where(
        and(
          eq(streamSessions.channelId, channelId),
          inArray(streamSessions.status, ACTIVE_SESSION_STATUSES),
        ),
      )
      .limit(1)
      .for("update");

    if (existing) {
      if (
        existing.status === "ending" &&
        existing.endingAt &&
        isReconnectAllowed(existing.endingAt, now, reconnectGraceMs)
      ) {
        // The row lock serializes this grace-window refresh with signed
        // lifecycle events and reconciler finalization. The expected-state
        // predicate ensures a resumed publisher never appends an endingAt to
        // a session another transaction already resumed or finalized.
        const [resumed] = await tx
          .update(streamSessions)
          .set({ endingAt: now })
          .where(
            and(
              eq(streamSessions.id, existing.id),
              eq(streamSessions.status, "ending"),
              eq(streamSessions.endingAt, existing.endingAt),
            ),
          )
          .returning();
        if (!resumed) {
          return { ok: false, reason: "duplicate" };
        }
        return { ok: true, session: resumed, stream, resumed: true };
      }
      return { ok: false, reason: "duplicate" };
    }

    const [session] = await tx
      .insert(streamSessions)
      .values({
        streamId: stream.id,
        channelId,
        status: "ingesting",
        ingestNode,
        attempt: 1,
      })
      .returning();

    if (!session) {
      throw new Error("failed to create stream session");
    }

    return { ok: true, session, stream, resumed: false };
  });
}

export type ActiveSessionSummary = {
  id: string;
  channelId: string;
  status: StreamSessionStatus;
  attempt: number;
  startedAt: Date;
  endingAt: Date | null;
  lastEventAt: Date | null;
};

export async function listActiveSessions(
  db: Db,
  ingestNode?: string,
): Promise<ActiveSessionSummary[]> {
  const active = inArray(streamSessions.status, ACTIVE_SESSION_STATUSES);
  return db
    .select({
      id: streamSessions.id,
      channelId: streamSessions.channelId,
      status: streamSessions.status,
      attempt: streamSessions.attempt,
      startedAt: streamSessions.startedAt,
      endingAt: streamSessions.endingAt,
      lastEventAt: streamSessions.lastEventAt,
    })
    .from(streamSessions)
    .where(ingestNode ? and(active, eq(streamSessions.ingestNode, ingestNode)) : active);
}

export type MarkSessionLiveResult = {
  updated: boolean;
  enqueued: boolean;
};

export type SessionLiveTransition = "enqueue" | "resume" | "ignore";

// Resuming an `ending` session must not enqueue a second transcode job: the
// worker already holds (or held) the lease for this session/attempt. Only the
// first ingesting -> live transition writes an outbox row.
export function planSessionLiveTransition(
  status: StreamSessionStatus,
): SessionLiveTransition {
  if (status === "ingesting") return "enqueue";
  if (status === "ending") return "resume";
  return "ignore";
}

export async function markSessionLive(
  db: Db,
  sessionId: string,
): Promise<MarkSessionLiveResult> {
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select()
      .from(streamSessions)
      .where(eq(streamSessions.id, sessionId))
      .limit(1)
      .for("update");

    if (!session) {
      return { updated: false, enqueued: false };
    }

    const transition = planSessionLiveTransition(session.status);

    if (transition === "resume") {
      const [resumed] = await tx
        .update(streamSessions)
        .set({ status: "live", endingAt: null })
        .where(and(eq(streamSessions.id, sessionId), eq(streamSessions.status, "ending")))
        .returning({ id: streamSessions.id });
      return { updated: Boolean(resumed), enqueued: false };
    }

    if (transition === "ignore") {
      return { updated: false, enqueued: false };
    }

    const [updated] = await tx
      .update(streamSessions)
      .set({ status: "live", endingAt: null })
      .where(and(eq(streamSessions.id, sessionId), eq(streamSessions.status, "ingesting")))
      .returning({ id: streamSessions.id });
    if (!updated) {
      return { updated: false, enqueued: false };
    }

    // Same transaction as the status change: no live session can be committed
    // without its durable transcode.start row.
    await tx.insert(outbox).values({
      topic: TRANSCODE_START_TOPIC,
      payload: buildTranscodeStartPayload(session),
    });

    return { updated: true, enqueued: true };
  });
}

// A live session keeps its Redis binding and moves to `ending` so the
// publisher can reconnect within the grace window without a duplicate-session
// rejection. The reconciler finalizes it if the path stays gone.
export async function markSessionEnding(
  db: Db,
  sessionId: string,
  now: Date,
): Promise<boolean> {
  const [updated] = await db
    .update(streamSessions)
    .set({ status: "ending", endingAt: now })
    .where(
      and(
        eq(streamSessions.id, sessionId),
        inArray(streamSessions.status, ["live", "degraded"]),
      ),
    )
    .returning({ id: streamSessions.id });
  return Boolean(updated);
}

// A worker that permanently gives up on an active session (terminal preflight,
// probe, or encoder failure) moves the still-published session to `degraded`
// and records a bounded error code. The conditional update keeps a stale report
// from overwriting a newer lifecycle transition.
export async function markSessionDegraded(
  db: Db,
  sessionId: string,
  error: string,
  expected: { attempt?: number } = {},
): Promise<boolean> {
  const conditions = [
    eq(streamSessions.id, sessionId),
    inArray(streamSessions.status, ["live", "degraded"]),
  ];
  if (expected.attempt !== undefined) {
    conditions.push(eq(streamSessions.attempt, expected.attempt));
  }
  const [updated] = await db
    .update(streamSessions)
    .set({ status: "degraded", error })
    .where(and(...conditions))
    .returning({ id: streamSessions.id });
  return Boolean(updated);
}

export type FinalizeSessionExpectation = {
  status?: StreamSessionStatus;
  endingAt?: Date | null;
};

export async function finalizeSession(
  db: Db,
  sessionId: string,
  status: Extract<StreamSessionStatus, "offline" | "errored">,
  error: string | null,
  expected: FinalizeSessionExpectation = {},
): Promise<boolean> {
  const conditions = [
    eq(streamSessions.id, sessionId),
    inArray(streamSessions.status, ACTIVE_SESSION_STATUSES),
  ];
  if (expected.status) {
    conditions.push(eq(streamSessions.status, expected.status));
  }
  if (expected.endingAt !== undefined) {
    conditions.push(
      expected.endingAt === null
        ? isNull(streamSessions.endingAt)
        : eq(streamSessions.endingAt, expected.endingAt),
    );
  }

  const [updated] = await db
    .update(streamSessions)
    .set({ status, endedAt: new Date(), error })
    .where(and(...conditions))
    .returning({ id: streamSessions.id });
  return Boolean(updated);
}

export async function listSessionsPendingBindingCleanup(
  db: Db,
  nodeId: string,
  limit = 50,
): Promise<Array<{ id: string }>> {
  return db
    .select({ id: streamSessions.id })
    .from(streamSessions)
    .where(
      and(
        eq(streamSessions.ingestNode, nodeId),
        inArray(streamSessions.status, ["offline", "errored"]),
        isNull(streamSessions.bindingsDeletedAt),
      ),
    )
    .orderBy(asc(streamSessions.endedAt))
    .limit(limit);
}

export async function markSessionBindingsCleaned(
  db: Db,
  sessionId: string,
  now: Date = new Date(),
): Promise<void> {
  await db
    .update(streamSessions)
    .set({ bindingsDeletedAt: now })
    .where(
      and(
        eq(streamSessions.id, sessionId),
        isNull(streamSessions.bindingsDeletedAt),
      ),
    );
}

// A late publish-auth binding can be written after a session was finalized.
// Clearing the marker forces the reconciler to retry binding deletion if the
// immediate cleanup fails.
export async function clearSessionBindingsCleaned(
  db: Db,
  sessionId: string,
): Promise<void> {
  await db
    .update(streamSessions)
    .set({ bindingsDeletedAt: null })
    .where(eq(streamSessions.id, sessionId));
}

export async function findActiveSessionByChannelId(db: Db, channelId: string) {
  const [session] = await db
    .select()
    .from(streamSessions)
    .where(
      and(
        eq(streamSessions.channelId, channelId),
        inArray(streamSessions.status, ACTIVE_SESSION_STATUSES),
      ),
    )
    .orderBy(desc(streamSessions.startedAt))
    .limit(1);
  return session ?? null;
}

export async function isActiveSession(db: Db, sessionId: string): Promise<boolean> {
  const [session] = await db
    .select({ id: streamSessions.id })
    .from(streamSessions)
    .where(
      and(
        eq(streamSessions.id, sessionId),
        inArray(streamSessions.status, ACTIVE_SESSION_STATUSES),
      ),
    )
    .limit(1);
  return Boolean(session);
}

export async function findStreamWithSession(db: Db, streamId: string) {
  const [stream] = await db.select().from(streams).where(eq(streams.id, streamId)).limit(1);
  if (!stream) return null;

  const [session] = await db
    .select()
    .from(streamSessions)
    .where(
      and(
        eq(streamSessions.streamId, streamId),
        inArray(streamSessions.status, ACTIVE_SESSION_STATUSES),
      ),
    )
    .orderBy(desc(streamSessions.startedAt))
    .limit(1);

  return { stream, session: session ?? null };
}
