import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  streams,
  streamSessions,
  type StreamSessionStatus,
} from "../db/schema";

const ACTIVE_SESSION_STATUSES: StreamSessionStatus[] = [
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
