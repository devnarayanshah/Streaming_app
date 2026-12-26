import { describe, expect, test } from "bun:test";
import type { Db } from "../../src/db/client";
import { channels, outbox, streamKeys, streams } from "../../src/db/schema";
import { markSessionLive, startSessionForChannel } from "../../src/streams/service";

const channelId = "11111111-1111-4111-8111-111111111111";
const keyId = "22222222-2222-4222-8222-222222222222";
const sessionId = "33333333-3333-4333-8333-333333333333";
const streamId = "44444444-4444-4444-8444-444444444444";
const endingAt = new Date("2026-01-01T00:00:10.000Z");
const now = new Date("2026-01-01T00:00:15.000Z");

type SessionRow = Record<string, unknown> & {
  id: string;
  channelId: string;
  status: string;
  endingAt: Date | null;
};

class AsyncMutex {
  private held = false;
  private waiters: Array<() => void> = [];

  async acquire(): Promise<() => void> {
    if (!this.held) {
      this.held = true;
      return () => this.release();
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    return () => this.release();
  }

  private release() {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.held = false;
    }
  }
}

function makeFakeDb(options: {
  onStartSessionSelect?: (locked: boolean) => Promise<unknown> | void;
}) {
  let txCounter = 0;
  let hookFired = false;
  const channelLock = new AsyncMutex();
  const sessionLock = new AsyncMutex();
  const session: SessionRow = {
    id: sessionId,
    streamId,
    channelId,
    status: "ending",
    ingestNode: "media-1",
    mediaNode: null,
    attempt: 1,
    source: null,
    renditions: null,
    error: null,
    viewerPeak: null,
    startedAt: new Date("2026-01-01T00:00:00.000Z"),
    endingAt,
    lastEventAt: endingAt,
    endedAt: null,
    bindingsDeletedAt: null,
  };

  const db = {
    transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const txId = ++txCounter;
      const releases: Array<() => void> = [];

      const tx = {
        select() {
          let lockRequested = false;
          return {
            from(table: unknown) {
              const query = {
                where() {
                  return query;
                },
                limit() {
                  return query;
                },
                orderBy() {
                  return query;
                },
                for(mode: string) {
                  if (mode === "update") lockRequested = true;
                  return query;
                },
                async then(
                  resolve: (value: unknown) => void,
                  reject: (error: unknown) => void,
                ) {
                  try {
                    let rows: unknown[];
                    if (table === channels) {
                      if (lockRequested) {
                        const release = await channelLock.acquire();
                        releases.push(release);
                      }
                      rows = [{ id: channelId }];
                    } else if (table === streamKeys) {
                      rows = [{ id: keyId }];
                    } else if (table === outbox || table === streams) {
                      rows = [];
                    } else {
                      if (lockRequested) {
                        const release = await sessionLock.acquire();
                        releases.push(release);
                      }
                      // Snapshot before running the concurrent hook, matching a
                      // SELECT that read the ending row without a row lock.
                      rows = [{ ...session }];
                      if (txId === 1 && !hookFired) {
                        hookFired = true;
                        if (!lockRequested) {
                          await options.onStartSessionSelect?.(false);
                        } else {
                          void options.onStartSessionSelect?.(true);
                        }
                      }
                    }
                    resolve(rows);
                  } catch (error) {
                    reject(error);
                  }
                },
              };
              return query;
            },
          };
        },
        insert(table: unknown) {
          const builder = {
            onConflictDoUpdate() {
              return builder;
            },
            async returning() {
              return table === streams ? [stream] : [];
            },
            async then(
              resolve: (value: unknown) => void,
              reject: (error: unknown) => void,
            ) {
              try {
                resolve(table === streams ? [stream] : []);
              } catch (error) {
                reject(error);
              }
            },
          };
          return {
            values() {
              return builder;
            },
          };
        },
        update() {
          return {
            set(patch: Record<string, unknown>) {
              return {
                where() {
                  return {
                    async returning() {
                      Object.assign(session, patch);
                      return [{ ...session }];
                    },
                    async then(
                      resolve: (value: unknown) => void,
                      reject: (error: unknown) => void,
                    ) {
                      try {
                        Object.assign(session, patch);
                        resolve([{ ...session }]);
                      } catch (error) {
                        reject(error);
                      }
                    },
                  };
                },
              };
            },
          };
        },
      };

      return Promise.resolve()
        .then(() => fn(tx))
        .finally(() => {
          for (const release of releases.reverse()) release();
        });
    },
  };

  const stream = {
    id: streamId,
    channelId,
    title: "",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  };

  return { db: db as unknown as Db, session };
}

describe("startSessionForChannel reconnect race", () => {
  test("keeps a resumed session consistent with a concurrent ready event", async () => {
    let readyEvent: Promise<{ updated: boolean; enqueued: boolean }> | null = null;
    const fake = makeFakeDb({
      onStartSessionSelect(locked) {
        if (locked) {
          // A signed ready event arrives while the reconnect holds the session
          // row lock. It must wait for the resume update to commit, then see
          // the refreshed endingAt and resume the session normally.
          readyEvent = markSessionLive(fake.db, sessionId);
          return;
        }
        // Without a row lock, this event can commit between the select and
        // update, so the reconnecting publisher would append endingAt to a
        // live (or finalized) session.
        readyEvent = markSessionLive(fake.db, sessionId);
        return readyEvent;
      },
    });

    const started = await startSessionForChannel(fake.db, channelId, "media-1", {
      keyId,
      now,
      reconnectGraceMs: 15_000,
    });
    const eventResult = await readyEvent!;

    expect(started).toMatchObject({
      ok: true,
      resumed: true,
      session: { id: sessionId, status: "ending", endingAt: now },
    });
    expect(eventResult).toEqual({ updated: true, enqueued: false });
    expect(fake.session.status).toBe("live");
    expect(fake.session.endingAt).toBeNull();
  });
});
