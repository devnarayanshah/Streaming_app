import { describe, expect, test } from "bun:test";
import { changeChannelStreamKey } from "../../src/channels/revocation";
import type {
  IssuedStreamKey,
  StreamKeyAction,
  StreamKeyChange,
} from "../../src/channels/service";
import type { Db } from "../../src/db/client";
import type {
  MediaPublisherKicker,
  PublisherKickResult,
} from "../../src/media/client";

const channelId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22222222-2222-4222-8222-222222222222";
const streamKey = `sk_live_${"a".repeat(32)}`;
const newStreamKey = `sk_live_${"b".repeat(32)}`;
const mediaPath = `live/${streamKey}`;
const now = new Date("2026-01-01T00:00:00.000Z");

type SetupOptions = {
  activeSession?: { id: string } | null;
  paths?: Record<string, string | null>;
  pathReadFailures?: string[];
  changed?: StreamKeyChange | null;
  kicker?: MediaPublisherKicker;
  findActiveFailure?: boolean;
  deleteMediaFailure?: boolean;
  deleteOutputFailure?: boolean;
  progressClearFailure?: boolean;
  deleteLeaseFailure?: boolean;
  markCleanedFailure?: boolean;
  action?: StreamKeyAction;
};

function setup(options: SetupOptions = {}) {
  const events: string[] = [];
  const kickedPaths: string[] = [];
  const deletedMedia: string[] = [];
  const deletedOutput: string[] = [];
  const clearedProgress: string[] = [];
  const deletedLeases: string[] = [];
  const markedCleaned: string[] = [];
  const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const changed =
    options.changed !== undefined
      ? options.changed
      : {
          channelId,
          action: options.action ?? "revoke",
          issued: null,
          revokedKeyCount: 1,
          endedSessionIds: [sessionId],
        };

  const kicker: MediaPublisherKicker =
    options.kicker ??
    {
      async kickPublishers(path: string): Promise<PublisherKickResult> {
        events.push("kick");
        kickedPaths.push(path);
        return { matched: 1, kicked: 1, failed: 0 };
      },
    };

  const outcome = changeChannelStreamKey({
    db: {} as Db,
    channelId,
    action: options.action ?? "revoke",
    mediaStore: {
      async getSessionMediaPath(id) {
        events.push(`get:${id}`);
        if (options.pathReadFailures?.includes(id)) {
          throw new Error(`redis read failed for ${mediaPath}`);
        }
        return options.paths?.[id] ?? null;
      },
      async deleteSessionMediaPath(id) {
        events.push("delete-media");
        if (options.deleteMediaFailure) {
          throw new Error(`redis delete failed for ${mediaPath}`);
        }
        deletedMedia.push(id);
      },
    },
    mediaOutputStore: {
      async deleteSessionOutputPath(id) {
        events.push("delete-output");
        if (options.deleteOutputFailure) {
          throw new Error("redis output delete failed");
        }
        deletedOutput.push(id);
      },
    },
    mediaProgressStore: {
      async clearSessionProgress(id) {
        events.push("clear-progress");
        if (options.progressClearFailure) {
          throw new Error(`redis progress clear failed for ${mediaPath}`);
        }
        clearedProgress.push(id);
      },
    },
    workerLeaseStore: {
      async deleteLease(id) {
        events.push("delete-lease");
        if (options.deleteLeaseFailure) {
          throw new Error(`redis lease delete failed for ${mediaPath}`);
        }
        deletedLeases.push(id);
      },
    },
    publisherKicker: kicker,
    now: () => now,
    log: (message, meta) => logs.push({ message, meta }),
    services: {
      async findActiveSessionByChannelId() {
        events.push("find-active");
        if (options.findActiveFailure) {
          throw new Error(`db failed for ${mediaPath}`);
        }
        return options.activeSession === undefined
          ? { id: sessionId }
          : options.activeSession;
      },
      async changeStreamKey() {
        events.push("change-key");
        return changed;
      },
      async markSessionBindingsCleaned(_db, id) {
        events.push("mark-cleaned");
        if (options.markCleanedFailure) {
          throw new Error("db mark failed");
        }
        markedCleaned.push(id);
      },
    },
  });

  return {
    outcome,
    events,
    kickedPaths,
    deletedMedia,
    deletedOutput,
    clearedProgress,
    deletedLeases,
    markedCleaned,
    logs,
  };
}

function issuedKey(): IssuedStreamKey {
  return { keyId: "33333333-3333-4333-8333-333333333333", streamKey: newStreamKey, channelId };
}

describe("changeChannelStreamKey", () => {
  test("revokes the key, kicks the publisher, and cleans session bindings", async () => {
    const h = setup({ paths: { [sessionId]: mediaPath } });
    const outcome = await h.outcome;

    expect(outcome).toEqual({
      action: "revoke",
      channelId,
      issued: null,
      revokedKeyCount: 1,
      endedSessionIds: [sessionId],
      publisherKicked: true,
      kickFailed: false,
      bindingCleanupPending: false,
    });
    expect(h.kickedPaths).toEqual([mediaPath]);
    expect(h.deletedLeases).toEqual([sessionId]);
    expect(h.deletedMedia).toEqual([sessionId]);
    expect(h.deletedOutput).toEqual([sessionId]);
    expect(h.clearedProgress).toEqual([sessionId]);
    expect(h.markedCleaned).toEqual([sessionId]);
    expect(h.events.indexOf("change-key")).toBeLessThan(h.events.indexOf("kick"));
    expect(h.events.indexOf("kick")).toBeLessThan(h.events.indexOf("delete-lease"));
    expect(h.events.indexOf("delete-lease")).toBeLessThan(
      h.events.indexOf("delete-media"),
    );
    expect(h.events.indexOf("delete-lease")).toBeLessThan(
      h.events.indexOf("delete-output"),
    );
  });

  test("returns null when the channel does not exist", async () => {
    const h = setup({ changed: null });
    expect(await h.outcome).toBeNull();
    expect(h.kickedPaths).toEqual([]);
    expect(h.deletedMedia).toEqual([]);
    expect(h.markedCleaned).toEqual([]);
  });

  test("kicks and cleans a session that started after preflight and ended in the transaction", async () => {
    const h = setup({
      activeSession: null,
      paths: { [sessionId]: mediaPath },
    });
    const outcome = await h.outcome;

    expect(outcome?.publisherKicked).toBe(true);
    expect(h.kickedPaths).toEqual([mediaPath]);
    expect(h.deletedMedia).toEqual([sessionId]);
    expect(h.events).toContain(`get:${sessionId}`);
  });

  test("returns the newly issued key on rotation without logging key or media path", async () => {
    const h = setup({
      action: "rotate",
      changed: {
        channelId,
        action: "rotate",
        issued: issuedKey(),
        revokedKeyCount: 1,
        endedSessionIds: [sessionId],
      },
      paths: { [sessionId]: mediaPath },
      kicker: {
        async kickPublishers() {
          throw new Error(`kick failed for ${mediaPath} ${streamKey}`);
        },
      },
      deleteMediaFailure: true,
    });
    const outcome = await h.outcome;

    expect(outcome?.issued).toEqual(issuedKey());
    expect(outcome?.kickFailed).toBe(true);
    expect(outcome?.bindingCleanupPending).toBe(true);
    const logged = JSON.stringify(h.logs);
    expect(logged).not.toContain(streamKey);
    expect(logged).not.toContain(newStreamKey);
    expect(logged).not.toContain(mediaPath);
  });

  test("reports kick failure when a binding cannot be read but still cleans up", async () => {
    const h = setup({ pathReadFailures: [sessionId] });
    const outcome = await h.outcome;

    expect(outcome?.publisherKicked).toBe(false);
    expect(outcome?.kickFailed).toBe(true);
    expect(outcome?.bindingCleanupPending).toBe(false);
    expect(h.kickedPaths).toEqual([]);
    expect(h.deletedMedia).toEqual([sessionId]);
    expect(h.markedCleaned).toEqual([sessionId]);
  });

  test("reports kick failures from the kicker and treats already-gone publishers as success", async () => {
    const failed = setup({
      paths: { [sessionId]: mediaPath },
      kicker: {
        async kickPublishers() {
          return { matched: 1, kicked: 0, failed: 1 };
        },
      },
    });
    expect(await failed.outcome).toMatchObject({
      publisherKicked: false,
      kickFailed: true,
      bindingCleanupPending: false,
    });
    expect(failed.deletedMedia).toEqual([sessionId]);

    const gone = setup({
      paths: { [sessionId]: mediaPath },
      kicker: {
        async kickPublishers() {
          return { matched: 1, kicked: 0, failed: 0 };
        },
      },
    });
    expect(await gone.outcome).toMatchObject({
      publisherKicked: false,
      kickFailed: false,
      bindingCleanupPending: false,
    });
  });

  test("marks binding cleanup pending when media or output deletion fails", async () => {
    const h = setup({
      paths: { [sessionId]: mediaPath },
      deleteMediaFailure: true,
      deleteOutputFailure: true,
    });
    const outcome = await h.outcome;

    expect(outcome?.publisherKicked).toBe(true);
    expect(outcome?.bindingCleanupPending).toBe(true);
    expect(h.deletedMedia).toEqual([]);
    expect(h.deletedOutput).toEqual([]);
    expect(h.markedCleaned).toEqual([]);
    expect(h.events).toContain("delete-output");
  });

  test("marks binding cleanup pending when worker lease deletion fails", async () => {
    const h = setup({
      paths: { [sessionId]: mediaPath },
      deleteLeaseFailure: true,
    });
    const outcome = await h.outcome;

    expect(outcome?.bindingCleanupPending).toBe(true);
    expect(h.deletedLeases).toEqual([]);
    expect(h.markedCleaned).toEqual([]);
    expect(h.logs.map((entry) => entry.message)).toContain(
      "failed to delete worker lease for changed stream key",
    );
    const logged = JSON.stringify(h.logs);
    expect(logged).not.toContain(streamKey);
    expect(logged).not.toContain(mediaPath);
  });

  test("logs progress clear failures but still completes binding cleanup", async () => {
    const h = setup({
      paths: { [sessionId]: mediaPath },
      progressClearFailure: true,
    });
    const outcome = await h.outcome;

    expect(outcome?.bindingCleanupPending).toBe(false);
    expect(h.clearedProgress).toEqual([]);
    expect(h.markedCleaned).toEqual([sessionId]);
    expect(h.logs.map((entry) => entry.message)).toContain(
      "failed to clear media progress for changed stream key",
    );
    const logged = JSON.stringify(h.logs);
    expect(logged).not.toContain(streamKey);
    expect(logged).not.toContain(mediaPath);
  });

  test("marks binding cleanup pending when marking the session cleaned fails", async () => {
    const h = setup({
      paths: { [sessionId]: mediaPath },
      markCleanedFailure: true,
    });
    const outcome = await h.outcome;

    expect(outcome?.bindingCleanupPending).toBe(true);
    expect(h.deletedMedia).toEqual([sessionId]);
    expect(h.deletedOutput).toEqual([sessionId]);
    expect(h.markedCleaned).toEqual([]);
  });

  test("continues revocation when the preflight session lookup fails", async () => {
    const h = setup({
      findActiveFailure: true,
      paths: { [sessionId]: mediaPath },
    });
    const outcome = await h.outcome;

    expect(outcome?.publisherKicked).toBe(true);
    expect(h.kickedPaths).toEqual([mediaPath]);
    expect(h.deletedMedia).toEqual([sessionId]);
    expect(h.logs.map((entry) => entry.message)).toContain(
      "failed to find active session before stream key change",
    );
    const logged = JSON.stringify(h.logs);
    expect(logged).not.toContain(streamKey);
    expect(logged).not.toContain(mediaPath);
  });
});
