import { and, eq, inArray } from "drizzle-orm";
import { findChannelIdByKeyHash } from "../channels/service";
import type { Db } from "../db/client";
import { outbox, streamSessions, webhookEvents } from "../db/schema";
import {
  buildTranscodeStartPayload,
  TRANSCODE_START_TOPIC,
} from "../outbox/schemas";
import { ACTIVE_SESSION_STATUSES } from "../streams/service";
import {
  planIngestEventTransition,
  type EventStoreApplyInput,
  type EventStoreApplyResult,
  type EventStoreSession,
  type IngestEventStore,
} from "./events";

// This store keeps the webhook dedupe row and the lifecycle mutation in one
// transaction. A crash or DB error rolls both back so a shipper retry can
// safely replay the same eventId.
export class DrizzleIngestEventStore implements IngestEventStore {
  constructor(private readonly db: Db) {}

  async findChannelIdByKeyHash(keyHash: string): Promise<string | null> {
    return findChannelIdByKeyHash(this.db, keyHash);
  }

  async findActiveSessionByChannelId(
    channelId: string,
  ): Promise<EventStoreSession | null> {
    const [session] = await this.db
      .select({
        id: streamSessions.id,
        channelId: streamSessions.channelId,
        streamId: streamSessions.streamId,
        attempt: streamSessions.attempt,
        ingestNode: streamSessions.ingestNode,
        status: streamSessions.status,
        startedAt: streamSessions.startedAt,
        endingAt: streamSessions.endingAt,
        lastEventAt: streamSessions.lastEventAt,
      })
      .from(streamSessions)
      .where(
        and(
          eq(streamSessions.channelId, channelId),
          inArray(streamSessions.status, ACTIVE_SESSION_STATUSES),
        ),
      )
      .limit(1);
    return session ?? null;
  }

  async applyEvent({
    event,
    channelId,
    sessionId,
    now,
    reconnectGraceMs,
  }: EventStoreApplyInput): Promise<EventStoreApplyResult> {
    return this.db.transaction(async (tx) => {
      const basePayload: Record<string, unknown> = {
        type: event.type,
        at: event.at.toISOString(),
        pathHash: event.pathHash,
      };

      const inserted = await tx
        .insert(webhookEvents)
        .values({
          eventId: event.eventId,
          type: event.type,
          payload: basePayload,
          receivedAt: now,
        })
        .onConflictDoNothing({ target: webhookEvents.eventId })
        .returning({ eventId: webhookEvents.eventId });

      if (inserted.length === 0) {
        return { status: "duplicate" };
      }

      let outcome = channelId ? "ignored_no_session" : "ignored_unknown_key";
      let updatedSession = false;
      let enqueued = false;

      if (channelId && sessionId) {
        const [session] = await tx
          .select()
          .from(streamSessions)
          .where(eq(streamSessions.id, sessionId))
          .limit(1)
          .for("update");

        if (
          !session ||
          session.channelId !== channelId ||
          !ACTIVE_SESSION_STATUSES.includes(session.status)
        ) {
          outcome = "ignored_session_inactive";
        } else {
          const plan = planIngestEventTransition(session, event, {
            reconnectGraceMs,
          });
          outcome = plan.outcome;

          if (plan.transition === "mark_live") {
            const [updated] = await tx
              .update(streamSessions)
              .set({
                status: "live",
                endingAt: null,
                lastEventAt: event.at,
              })
              .where(
                and(
                  eq(streamSessions.id, session.id),
                  eq(streamSessions.status, session.status),
                ),
              )
              .returning({ id: streamSessions.id });

            if (updated) {
              updatedSession = true;
              if (plan.enqueue) {
                // Same transaction as the first ingesting -> live transition:
                // no live session can commit without its transcode.start row.
                await tx.insert(outbox).values({
                  topic: TRANSCODE_START_TOPIC,
                  payload: buildTranscodeStartPayload(session),
                });
                enqueued = true;
              }
            }
          } else if (plan.transition === "mark_ending") {
            const [updated] = await tx
              .update(streamSessions)
              .set({
                status: "ending",
                endingAt: event.at,
                lastEventAt: event.at,
              })
              .where(
                and(
                  eq(streamSessions.id, session.id),
                  inArray(streamSessions.status, ["live", "degraded"]),
                ),
              )
              .returning({ id: streamSessions.id });
            updatedSession = Boolean(updated);
          } else if (plan.updateLastEventAt) {
            await tx
              .update(streamSessions)
              .set({ lastEventAt: event.at })
              .where(eq(streamSessions.id, session.id));
          }
        }
      }

      await tx
        .update(webhookEvents)
        .set({
          payload: {
            ...basePayload,
            channelId,
            sessionId,
            outcome,
          },
          processedAt: now,
        })
        .where(eq(webhookEvents.eventId, event.eventId));

      return { status: "processed", outcome, updatedSession, enqueued };
    });
  }
}
