import { describe, expect, test } from "bun:test";
import type { Db } from "../../src/db/client";
import { startReconciler } from "../../src/ingest/reconciler";
import type { MediaApi, MediaPublisherKicker } from "../../src/media/client";
import type { ReconcilerLock } from "../../src/media/lock";
import type { MediaOutputStore } from "../../src/media/output-store";
import type { MediaProgressStore } from "../../src/media/progress-store";
import type { MediaStore } from "../../src/media/store";
import type { WorkerLeaseInspector } from "../../src/workers/lease";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type FakeLockOptions = {
  onRefresh?: (call: number) => boolean | void | Promise<boolean | void>;
  refreshDelayMs?: number;
};

function createFakeLock(options: FakeLockOptions = {}) {
  let owner: string | null = null;
  let expiresAt = 0;
  let acquireCalls = 0;
  let refreshCalls = 0;
  let releaseCalls = 0;
  let activeRefreshes = 0;
  let maxActiveRefreshes = 0;

  const prune = () => {
    if (owner !== null && Date.now() >= expiresAt) owner = null;
  };

  const lock: ReconcilerLock = {
    async acquire(candidate, ttlMs) {
      acquireCalls += 1;
      prune();
      if (owner !== null) return false;
      owner = candidate;
      expiresAt = Date.now() + ttlMs;
      return true;
    },
    async refresh(candidate, ttlMs) {
      refreshCalls += 1;
      activeRefreshes += 1;
      maxActiveRefreshes = Math.max(maxActiveRefreshes, activeRefreshes);
      try {
        if (options.refreshDelayMs) await sleep(options.refreshDelayMs);
        prune();
        if (owner !== candidate) return false;
        const outcome = await options.onRefresh?.(refreshCalls);
        if (outcome === false) return false;
        prune();
        if (owner !== candidate) return false;
        expiresAt = Date.now() + ttlMs;
        return true;
      } finally {
        activeRefreshes -= 1;
      }
    },
    async release(candidate) {
      releaseCalls += 1;
      prune();
      if (owner === candidate) owner = null;
    },
  };

  return {
    lock,
    get acquireCalls() {
      return acquireCalls;
    },
    get refreshCalls() {
      return refreshCalls;
    },
    get releaseCalls() {
      return releaseCalls;
    },
    get maxActiveRefreshes() {
      return maxActiveRefreshes;
    },
    get activeRefreshes() {
      return activeRefreshes;
    },
    isHeld() {
      prune();
      return owner !== null;
    },
  };
}

function reconcilerDeps(lock: ReconcilerLock) {
  return {
    db: {} as Db,
    nodeId: "media-1",
    mediaStore: {
      async setSessionMediaPath() {},
      async getSessionMediaPath() {
        return null;
      },
      async refreshSessionMediaPath() {
        return false;
      },
      async deleteSessionMediaPath() {},
    } satisfies MediaStore,
    mediaOutputStore: {
      async setSessionOutputPath() {},
      async getSessionOutputPath() {
        return null;
      },
      async deleteSessionOutputPath() {},
    } satisfies MediaOutputStore,
    mediaApi: {
      async listPaths() {
        return [];
      },
    } satisfies MediaApi,
    mediaProgressStore: {
      async observe() {
        return {
          inboundBytes: 0,
          lastAdvancedAt: new Date(),
          advanced: false,
        };
      },
      async clearSessionProgress() {},
    } satisfies MediaProgressStore,
    publisherKicker: {
      async kickPublishers() {
        return { matched: 0, kicked: 0, failed: 0 };
      },
    } satisfies MediaPublisherKicker,
    workerLeaseStore: {
      async inspect() {
        return { state: "absent", lastSeenAt: null };
      },
      async deleteLease() {},
    } satisfies WorkerLeaseInspector,
    lock,
    intervalMs: 10,
    ingestIdleTimeoutMs: 30_000,
  };
}

describe("startReconciler lock heartbeat", () => {
  test("refreshes the Redis lease during a long tick and releases on stop", async () => {
    const fakeLock = createFakeLock();
    let finished!: () => void;
    const reconcileDone = new Promise<void>((resolve) => {
      finished = resolve;
    });

    const handle = startReconciler({
      ...reconcilerDeps(fakeLock.lock),
      lockTtlMs: 120,
      services: {
        async listActiveSessions() {
          await sleep(220);
          finished();
          return [];
        },
        async listSessionsPendingBindingCleanup() {
          return [];
        },
      },
    });

    await reconcileDone;

    // The 120ms lease would have expired during a 220ms tick without the
    // heartbeat; each refresh must have renewed it before the deadline.
    expect(fakeLock.isHeld()).toBe(true);
    expect(fakeLock.acquireCalls).toBe(1);
    expect(fakeLock.refreshCalls).toBeGreaterThanOrEqual(3);
    expect(fakeLock.maxActiveRefreshes).toBe(1);

    await handle.stop();
    expect(fakeLock.releaseCalls).toBe(1);
    expect(fakeLock.isHeld()).toBe(false);
  });

  test("does not overlap refreshes when the lock call is slow", async () => {
    const fakeLock = createFakeLock({ refreshDelayMs: 25 });
    let finished!: () => void;
    const reconcileDone = new Promise<void>((resolve) => {
      finished = resolve;
    });

    const handle = startReconciler({
      ...reconcilerDeps(fakeLock.lock),
      lockTtlMs: 120,
      services: {
        async listActiveSessions() {
          await sleep(220);
          finished();
          return [];
        },
        async listSessionsPendingBindingCleanup() {
          return [];
        },
      },
    });

    await reconcileDone;

    expect(fakeLock.isHeld()).toBe(true);
    expect(fakeLock.maxActiveRefreshes).toBe(1);
    expect(fakeLock.refreshCalls).toBeGreaterThanOrEqual(2);

    await handle.stop();
    expect(fakeLock.activeRefreshes).toBe(0);
    expect(fakeLock.isHeld()).toBe(false);
  });

  test("retries after a refresh error and keeps the lease held", async () => {
    const logs: string[] = [];
    const fakeLock = createFakeLock({
      onRefresh(call) {
        if (call === 1) throw new Error("redis unavailable");
      },
    });
    let finished!: () => void;
    const reconcileDone = new Promise<void>((resolve) => {
      finished = resolve;
    });

    const handle = startReconciler({
      ...reconcilerDeps(fakeLock.lock),
      lockTtlMs: 180,
      log(message) {
        logs.push(message);
      },
      services: {
        async listActiveSessions() {
          await sleep(300);
          finished();
          return [];
        },
        async listSessionsPendingBindingCleanup() {
          return [];
        },
      },
    });

    await reconcileDone;

    expect(fakeLock.isHeld()).toBe(true);
    expect(fakeLock.refreshCalls).toBeGreaterThanOrEqual(2);
    expect(logs).toContain("reconciler lock refresh failed");

    await handle.stop();
    expect(fakeLock.isHeld()).toBe(false);
  });

  test("stops refreshing and skips release after losing the lease", async () => {
    const logs: string[] = [];
    const fakeLock = createFakeLock({
      onRefresh() {
        return false;
      },
    });
    let finished!: () => void;
    const reconcileDone = new Promise<void>((resolve) => {
      finished = resolve;
    });

    const handle = startReconciler({
      ...reconcilerDeps(fakeLock.lock),
      lockTtlMs: 90,
      log(message) {
        logs.push(message);
      },
      services: {
        async listActiveSessions() {
          await sleep(160);
          finished();
          return [];
        },
        async listSessionsPendingBindingCleanup() {
          return [];
        },
      },
    });

    await reconcileDone;

    expect(fakeLock.refreshCalls).toBe(1);
    expect(logs).toContain("reconciler lock lost");

    await handle.stop();
    expect(fakeLock.releaseCalls).toBe(0);
  });
});
