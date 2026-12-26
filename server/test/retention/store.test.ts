import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Db } from "../../src/db/client";
import { outbox, webhookEvents } from "../../src/db/schema";
import { DrizzleRetentionStore } from "../../src/retention/store";

const dialect = new PgDialect();

type CapturedSelect = {
  table: unknown;
  selection: Record<string, unknown>;
  whereSql: string;
  whereParams: unknown[];
  orderByArgs: unknown[];
  limit: number;
  lockMode: string;
  lockOptions?: Record<string, unknown>;
};

type CapturedDelete = {
  table: unknown;
  whereSql: string;
  whereParams: unknown[];
  returningSelection: unknown;
};

function makeFakeDb(options: {
  selectRows?: Array<Record<string, unknown>>;
  deleteRows?: Array<Record<string, unknown>>;
} = {}) {
  const selects: CapturedSelect[] = [];
  const deletes: CapturedDelete[] = [];
  const selectRows = options.selectRows ?? [];
  const deleteRows = options.deleteRows ?? [];

  const tx = {
    select(selection: Record<string, unknown>) {
      return {
        from(table: unknown) {
          return {
            where(condition: SQL) {
              const query = dialect.sqlToQuery(condition);
              return {
                orderBy(...orderByArgs: unknown[]) {
                  return {
                    limit(limit: number) {
                      return {
                        for(mode: string, lockOptions?: Record<string, unknown>) {
                          selects.push({
                            table,
                            selection,
                            whereSql: query.sql,
                            whereParams: query.params,
                            orderByArgs,
                            limit,
                            lockMode: mode,
                            lockOptions,
                          });
                          return Promise.resolve(selectRows);
                        },
                      };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
    delete(table: unknown) {
      return {
        where(condition: SQL) {
          const query = dialect.sqlToQuery(condition);
          return {
            returning(returningSelection: unknown) {
              deletes.push({
                table,
                whereSql: query.sql,
                whereParams: query.params,
                returningSelection,
              });
              return Promise.resolve(deleteRows);
            },
          };
        },
      };
    },
  };

  const db = {
    transaction: <T>(fn: (txArg: typeof tx) => Promise<T>) => fn(tx),
  };
  return {
    db: db as unknown as Db,
    selects,
    deletes,
  };
}

describe("DrizzleRetentionStore", () => {
  test("deletes only old processed webhook events with skip-locked row locks", async () => {
    const cutoff = new Date("2026-01-01T00:00:00.000Z");
    const fake = makeFakeDb({
      selectRows: [{ eventId: "evt-a" }, { eventId: "evt-b" }],
      deleteRows: [{ eventId: "evt-a" }, { eventId: "evt-b" }],
    });
    const store = new DrizzleRetentionStore(fake.db);

    const deleted = await store.deleteProcessedWebhookEvents(cutoff, 50);

    expect(deleted).toBe(2);
    expect(fake.selects).toHaveLength(1);
    const select = fake.selects[0]!;
    expect(select.table).toBe(webhookEvents);
    expect(Object.keys(select.selection)).toEqual(["eventId"]);
    expect(select.whereSql).toContain('"webhook_events"."processed_at" is not null');
    expect(select.whereSql).toContain('"webhook_events"."processed_at" < $1');
    expect(select.whereSql).not.toContain(" or ");
    expect(select.whereParams).toEqual([cutoff.toISOString()]);
    expect(select.orderByArgs).toHaveLength(2);
    expect(select.limit).toBe(50);
    expect(select.lockMode).toBe("update");
    expect(select.lockOptions).toEqual({ skipLocked: true });

    expect(fake.deletes).toHaveLength(1);
    const remove = fake.deletes[0]!;
    expect(remove.table).toBe(webhookEvents);
    expect(remove.whereSql).toContain('"webhook_events"."event_id" in ($1, $2)');
    expect(remove.whereParams).toEqual(["evt-a", "evt-b"]);
    expect(Object.keys(remove.returningSelection as Record<string, unknown>)).toEqual([
      "eventId",
    ]);
  });

  test("deletes only old published or failed outbox rows with skip-locked row locks", async () => {
    const cutoff = new Date("2026-01-01T00:00:00.000Z");
    const fake = makeFakeDb({
      selectRows: [{ id: 11 }, { id: 12 }],
      deleteRows: [{ id: 11 }, { id: 12 }],
    });
    const store = new DrizzleRetentionStore(fake.db);

    const deleted = await store.deleteTerminalOutboxRows(cutoff, 25);

    expect(deleted).toBe(2);
    expect(fake.selects).toHaveLength(1);
    const select = fake.selects[0]!;
    expect(select.table).toBe(outbox);
    expect(Object.keys(select.selection)).toEqual(["id"]);
    expect(select.whereSql).toContain(
      '("outbox"."published_at" is not null and "outbox"."published_at" < $1)',
    );
    expect(select.whereSql).toContain(
      '("outbox"."failed_at" is not null and "outbox"."failed_at" < $2)',
    );
    expect(select.whereSql).toContain(" or ");
    expect(select.whereParams).toEqual([cutoff.toISOString(), cutoff.toISOString()]);
    expect(select.orderByArgs).toHaveLength(1);
    expect(select.limit).toBe(25);
    expect(select.lockMode).toBe("update");
    expect(select.lockOptions).toEqual({ skipLocked: true });

    expect(fake.deletes).toHaveLength(1);
    const remove = fake.deletes[0]!;
    expect(remove.table).toBe(outbox);
    expect(remove.whereSql).toContain('"outbox"."id" in ($1, $2)');
    expect(remove.whereParams).toEqual([11, 12]);
    expect(Object.keys(remove.returningSelection as Record<string, unknown>)).toEqual(["id"]);
  });

  test("skips the delete when no eligible rows are locked", async () => {
    const fake = makeFakeDb({ selectRows: [], deleteRows: [{ id: 1 }] });
    const store = new DrizzleRetentionStore(fake.db);

    expect(await store.deleteProcessedWebhookEvents(new Date(), 10)).toBe(0);
    expect(await store.deleteTerminalOutboxRows(new Date(), 10)).toBe(0);
    expect(fake.selects).toHaveLength(2);
    expect(fake.deletes).toHaveLength(0);
  });

  test("returns the actual deleted count from returning", async () => {
    const fake = makeFakeDb({
      selectRows: [{ id: 1 }, { id: 2 }],
      deleteRows: [{ id: 1 }],
    });
    const store = new DrizzleRetentionStore(fake.db);

    expect(await store.deleteTerminalOutboxRows(new Date(), 10)).toBe(1);
  });
});
