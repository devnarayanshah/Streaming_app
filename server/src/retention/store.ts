import { and, asc, inArray, isNotNull, lt, or } from "drizzle-orm";
import type { Db } from "../db/client";
import { outbox, webhookEvents } from "../db/schema";
import type { RetentionStore } from "./cleanup";

export class DrizzleRetentionStore implements RetentionStore {
  constructor(private readonly db: Db) {}

  async deleteProcessedWebhookEvents(cutoff: Date, limit: number): Promise<number> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select({ eventId: webhookEvents.eventId })
        .from(webhookEvents)
        .where(
          and(
            isNotNull(webhookEvents.processedAt),
            lt(webhookEvents.processedAt, cutoff),
          ),
        )
        .orderBy(asc(webhookEvents.processedAt), asc(webhookEvents.eventId))
        .limit(limit)
        .for("update", { skipLocked: true });
      if (rows.length === 0) return 0;

      const deleted = await tx
        .delete(webhookEvents)
        .where(inArray(webhookEvents.eventId, rows.map((row) => row.eventId)))
        .returning({ eventId: webhookEvents.eventId });
      return deleted.length;
    });
  }

  async deleteTerminalOutboxRows(cutoff: Date, limit: number): Promise<number> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: outbox.id })
        .from(outbox)
        .where(
          or(
            and(isNotNull(outbox.publishedAt), lt(outbox.publishedAt, cutoff)),
            and(isNotNull(outbox.failedAt), lt(outbox.failedAt, cutoff)),
          ),
        )
        .orderBy(asc(outbox.id))
        .limit(limit)
        .for("update", { skipLocked: true });
      if (rows.length === 0) return 0;

      const deleted = await tx
        .delete(outbox)
        .where(inArray(outbox.id, rows.map((row) => row.id)))
        .returning({ id: outbox.id });
      return deleted.length;
    });
  }
}
