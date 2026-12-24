import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { outbox } from "../db/schema";
import type { OutboxRow, OutboxStore, OutboxTransaction } from "./dispatcher";

export class DrizzleOutboxStore implements OutboxStore {
  constructor(private readonly db: Db) {}

  async withTransaction<T>(fn: (tx: OutboxTransaction) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      const transaction: OutboxTransaction = {
        async lockPending(limit: number, now: Date): Promise<OutboxRow[]> {
          const rows = await tx
            .select({
              id: outbox.id,
              topic: outbox.topic,
              payload: outbox.payload,
              attempts: outbox.attempts,
              createdAt: outbox.createdAt,
            })
            .from(outbox)
            .where(
              and(
                isNull(outbox.publishedAt),
                isNull(outbox.failedAt),
                lte(outbox.nextAttemptAt, now),
              ),
            )
            .orderBy(asc(outbox.nextAttemptAt), asc(outbox.createdAt), asc(outbox.id))
            .limit(limit)
            .for("update", { skipLocked: true });
          return rows;
        },
        async markPublished(id: number, now: Date): Promise<void> {
          await tx
            .update(outbox)
            .set({
              publishedAt: now,
              attempts: sql`${outbox.attempts} + 1`,
              lastError: null,
            })
            .where(eq(outbox.id, id));
        },
        async markFailed(id: number, failure): Promise<void> {
          await tx
            .update(outbox)
            .set({
              attempts: sql`${outbox.attempts} + 1`,
              lastError: failure.error,
              nextAttemptAt: failure.retryAt ?? failure.now,
              failedAt: failure.deadLetter ? failure.now : null,
            })
            .where(eq(outbox.id, id));
        },
      };
      return fn(transaction);
    });
  }
}
