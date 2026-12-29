import { describe, expect, test } from "bun:test";
import type { Config } from "../../src/config/env";
import type { Db } from "../../src/db/client";
import { createAuthDeps } from "../../src/ingest/service";
import type { MediaStore } from "../../src/media/store";

const sessionId = "22222222-2222-4222-8222-222222222222";
const mediaPath = `live/sk_live_${"a".repeat(32)}`;

function fakeDb(
  activeRows: Array<{ id: string }>,
  updates: Array<Record<string, unknown>> = [],
): Db {
  return {
    select() {
      return {
        from() {
          return {
            where() {
              return {
                limit: async () => activeRows,
              };
            },
          };
        },
      };
    },
    update() {
      return {
        set(values: Record<string, unknown>) {
          return {
            async where() {
              updates.push(values);
            },
          };
        },
      };
    },
  } as unknown as Db;
}

function fakeMediaStore(overrides: Partial<MediaStore> = {}) {
  const setCalls: Array<{ sessionId: string; mediaPath: string; ttlSeconds: number }> = [];
  const deleteCalls: string[] = [];
  const store: MediaStore = {
    async setSessionMediaPath(id, path, ttlSeconds) {
      setCalls.push({ sessionId: id, mediaPath: path, ttlSeconds });
    },
    async getSessionMediaPath() {
      return null;
    },
    async refreshSessionMediaPath() {
      return false;
    },
    async deleteSessionMediaPath(id) {
      deleteCalls.push(id);
    },
    ...overrides,
  };
  return { store, setCalls, deleteCalls };
}

describe("createAuthDeps.bindMediaPath", () => {
  const config = {} as Config;

  test("returns bound when the session is still active after writing the binding", async () => {
    const media = fakeMediaStore();
    const deps = createAuthDeps({
      db: fakeDb([{ id: sessionId }]),
      mediaStore: media.store,
      config,
    });

    expect(await deps.bindMediaPath(sessionId, mediaPath)).toBe("bound");
    expect(media.setCalls).toHaveLength(1);
    expect(media.deleteCalls).toEqual([]);
  });

  test("removes the binding and reports inactive when revocation ended the session during bind", async () => {
    const media = fakeMediaStore();
    const deps = createAuthDeps({
      db: fakeDb([]),
      mediaStore: media.store,
      config,
    });

    expect(await deps.bindMediaPath(sessionId, mediaPath)).toBe("inactive");
    expect(media.setCalls).toEqual([
      {
        sessionId,
        mediaPath,
        ttlSeconds: 7 * 24 * 60 * 60,
      },
    ]);
    expect(media.deleteCalls).toEqual([sessionId]);
  });

  test("resets the cleanup marker when immediate inactive-binding cleanup fails", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const media = fakeMediaStore({
      async deleteSessionMediaPath() {
        throw new Error("redis down");
      },
    });
    const deps = createAuthDeps({
      db: fakeDb([], updates),
      mediaStore: media.store,
      config,
    });

    const originalError = console.error;
    console.error = () => {};
    try {
      expect(await deps.bindMediaPath(sessionId, mediaPath)).toBe("inactive");
    } finally {
      console.error = originalError;
    }
    expect(updates).toEqual([{ bindingsDeletedAt: null }]);
  });
});
