import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  channels,
  streams,
  streamSessions,
  type StreamSessionStatus,
} from "../db/schema";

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
    }
  | { ok: false; reason: "duplicate" | "channel_missing" };

// Locks the channel row so concurrent publish attempts for the same channel
// cannot both pass the active-session check and race the partial unique index.
export async function startSessionForChannel(
  db: Db,
  channelId: string,
  ingestNode: string,
): Promise<StartSessionResult> {
  return db.transaction(async (tx) => {
    const [channel] = await tx
      .select({ id: channels.id })
      .from(channels)
      .where(eq(channels.id, channelId))
      .for("update");

    if (!channel) {
      return { ok: false, reason: "channel_missing" };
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
      .select({ id: streamSessions.id })
      .from(streamSessions)
      .where(
        and(
          eq(streamSessions.channelId, channelId),
          inArray(streamSessions.status, ACTIVE_SESSION_STATUSES),
        ),
      )
      .limit(1);

    if (existing) {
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

    return { ok: true, session, stream };
  });
}

export type ActiveSessionSummary = {
  id: string;
  channelId: string;
  status: StreamSessionStatus;
  startedAt: Date;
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
      startedAt: streamSessions.startedAt,
    })
    .from(streamSessions)
    .where(ingestNode ? and(active, eq(streamSessions.ingestNode, ingestNode)) : active);
}

export async function markSessionLive(db: Db, sessionId: string): Promise<boolean> {
  const [updated] = await db
    .update(streamSessions)
    .set({ status: "live" })
    .where(and(eq(streamSessions.id, sessionId), eq(streamSessions.status, "ingesting")))
    .returning({ id: streamSessions.id });
  return Boolean(updated);
}

export async function finalizeSession(
  db: Db,
  sessionId: string,
  status: Extract<StreamSessionStatus, "offline" | "errored">,
  error: string | null,
): Promise<boolean> {
  const [updated] = await db
    .update(streamSessions)
    .set({ status, endedAt: new Date(), error })
    .where(
      and(
        eq(streamSessions.id, sessionId),
        inArray(streamSessions.status, ACTIVE_SESSION_STATUSES),
      ),
    )
    .returning({ id: streamSessions.id });
  return Boolean(updated);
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
