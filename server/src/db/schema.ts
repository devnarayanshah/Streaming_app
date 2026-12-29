import { sql } from "drizzle-orm";
import {
  bigserial,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
};

export const channels = pgTable("channels", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  title: text("title").notNull(),
  ...timestamps,
});

export const streamKeys = pgTable(
  "stream_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channels.id, { onDelete: "cascade" }),
    keyHash: text("key_hash").notNull().unique(),
    ...timestamps,
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    index("stream_keys_channel_idx").on(table.channelId),
    uniqueIndex("stream_keys_one_active_idx")
      .on(table.channelId)
      .where(sql`revoked_at is null`),
  ],
);

export const streams = pgTable(
  "streams",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channels.id, { onDelete: "cascade" }),
    title: text("title").notNull().default(""),
    ...timestamps,
  },
  (table) => [uniqueIndex("streams_channel_unique_idx").on(table.channelId)],
);

export type StreamSessionStatus =
  | "ingesting"
  | "transcoding"
  | "live"
  | "degraded"
  | "ending"
  | "offline"
  | "errored";

export type SourceInfo = {
  codec?: string;
  width?: number;
  height?: number;
  fps?: number;
  bitrate?: number;
};

export type RenditionInfo = {
  name: string;
  bitrate: number;
  path?: string;
};

export const streamSessions = pgTable(
  "stream_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    streamId: uuid("stream_id")
      .notNull()
      .references(() => streams.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channels.id, { onDelete: "cascade" }),
    status: text("status").$type<StreamSessionStatus>().notNull(),
    ingestNode: text("ingest_node"),
    mediaNode: text("media_node"),
    attempt: integer("attempt").notNull().default(1),
    source: jsonb("source").$type<SourceInfo>(),
    renditions: jsonb("renditions").$type<RenditionInfo[]>(),
    error: text("error"),
    viewerPeak: integer("viewer_peak"),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
    // Set when a live session loses its publisher; the reconciler keeps the
    // session open until endingAt + reconnect grace expires. Cleared on resume.
    endingAt: timestamp("ending_at", { withTimezone: true, mode: "date" }),
    // Event occurrence time of the last applied signed ingest hook. Used to
    // reject delayed/out-of-order events after a newer transition.
    lastEventAt: timestamp("last_event_at", { withTimezone: true, mode: "date" }),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    // Set by the reconciler after the Redis session/media/output bindings for
    // a finalized session have been deleted. Left null so a transient Redis
    // failure is retried on a later reconcile pass.
    bindingsDeletedAt: timestamp("bindings_deleted_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    index("stream_sessions_channel_started_idx").on(table.channelId, table.startedAt),
    uniqueIndex("stream_sessions_one_active_idx")
      .on(table.channelId)
      .where(sql`status in ('ingesting','transcoding','live','degraded','ending')`),
    index("stream_sessions_pending_cleanup_idx")
      .on(table.ingestNode, table.endedAt)
      .where(
        sql`status in ('offline','errored') and bindings_deleted_at is null`,
      ),
    check(
      "stream_sessions_status_check",
      sql`status in ('ingesting','transcoding','live','degraded','ending','offline','errored')`,
    ),
    check("stream_sessions_attempt_check", sql`attempt >= 1`),
  ],
);

export const webhookEvents = pgTable(
  "webhook_events",
  {
    eventId: text("event_id").primaryKey(),
    type: text("type").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    index("webhook_events_received_idx").on(table.receivedAt),
    index("webhook_events_processed_idx").on(table.processedAt),
  ],
);

export const outbox = pgTable(
  "outbox",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    topic: text("topic").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
    failedAt: timestamp("failed_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    index("outbox_pending_idx")
      .on(table.nextAttemptAt, table.createdAt)
      .where(sql`published_at is null and failed_at is null`),
  ],
);

export const recordings = pgTable(
  "recordings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id")
      .notNull()
      .unique()
      .references(() => streamSessions.id),
    objectKey: text("object_key").notNull(),
    durationS: integer("duration_s"),
    status: text("status").$type<"recording" | "ready" | "failed">().notNull(),
    ...timestamps,
  },
  (table) => [
    check("recordings_duration_check", sql`duration_s is null or duration_s >= 0`),
    check("recordings_status_check", sql`status in ('recording','ready','failed')`),
  ],
);
