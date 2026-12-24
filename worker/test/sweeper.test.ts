import { describe, expect, test } from "bun:test";
import { readdir, stat, utimes, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { OutputSweeper, type SweeperRedis } from "../src/sweeper";
import {
  ensureSessionRunDirs,
  pathExists,
  readTextIfExists,
  runDir,
  sessionDir,
  variantDir,
} from "../src/media/files";
import { buildMasterPlaylist } from "../src/media/playlist";
import { baseConfig, cleanupTempDir, makeTempDir, recordingLogger } from "./helpers";

function variantPlaylist(mediaSequence: number, segments: number[]): string {
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    `#EXT-X-MEDIA-SEQUENCE:${mediaSequence}`,
    "#EXT-X-INDEPENDENT-SEGMENTS",
    '#EXT-X-MAP:URI="init.mp4"',
  ];
  for (const index of segments) {
    lines.push("#EXTINF:2.000000,");
    lines.push(`seg_${String(index).padStart(6, "0")}.m4s`);
  }
  return `${lines.join("\n")}\n`;
}

const activeSession = "11111111-1111-4111-8111-111111111111";
const expiredSession = "22222222-2222-4222-8222-222222222222";
const recentSession = "33333333-3333-4333-8333-333333333333";

function fakeRedis(keys: string[]): SweeperRedis {
  return {
    scan: async (_cursor: string, ...args: unknown[]) => {
      const pattern = String(args[1] ?? "*");
      const prefix = pattern.replace(/\*$/, "");
      return [
        "0",
        keys.filter((key) => key.startsWith(prefix)),
      ];
    },
  } as unknown as SweeperRedis;
}

async function setTreeMtime(path: string, mtimeMs: number): Promise<void> {
  const date = new Date(mtimeMs);
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await setTreeMtime(child, mtimeMs);
    await utimes(child, date, date);
  }
  await utimes(path, date, date);
}

async function writeVariant(
  hlsRoot: string,
  sessionId: string,
  run: number,
  variant: number,
  mediaSequence: number,
  segments: number[],
  extraFiles: string[] = [],
): Promise<string> {
  const dir = variantDir(hlsRoot, sessionId, run, variant);
  await ensureSessionRunDirs({
    hlsRoot,
    sessionId,
    run,
    variantCount: variant + 1,
  });
  for (const index of segments) {
    await writeFile(
      join(dir, `seg_${String(index).padStart(6, "0")}.m4s`),
      `seg-${index}`,
    );
  }
  await writeFile(join(dir, "init.mp4"), "init");
  for (const extra of extraFiles) {
    await writeFile(join(dir, extra), extra);
  }
  await writeFile(
    join(dir, "index.m3u8"),
    variantPlaylist(mediaSequence, segments),
  );
  return dir;
}

function masterFor(run: number): string {
  return buildMasterPlaylist({
    run,
    renditions: [
      {
        index: 0,
        width: 640,
        height: 360,
        fps: 30,
        codecs: "avc1.64001e,mp4a.40.2",
        bandwidth: 928_000,
        averageBandwidth: 928_000,
      },
    ],
    readyVariants: [0],
  });
}

describe("OutputSweeper", () => {
  test("lists active sessions from media, output, and lease keys", async () => {
    const sweeper = new OutputSweeper({
      redis: fakeRedis([
        `hls:session:${activeSession}`,
        `hls:output:${expiredSession}`,
        `worker:lease:${recentSession}`,
        "hls:session:not-a-uuid",
        "unrelated:key",
      ]),
      config: baseConfig({ hlsRoot: "/tmp/unused" }),
    });
    const active = await sweeper.listActiveSessions();
    expect([...active].sort()).toEqual(
      [activeSession, expiredSession, recentSession].sort(),
    );
  });

  test("retains active session data, drops stale runs/segments/temp, and expires inactive sessions", async () => {
    const root = await makeTempDir();
    try {
      const now = 2_000_000;
      const config = baseConfig({
        hlsRoot: root,
        hlsRetentionSegments: 2,
        attemptRetentionMs: 1_000,
        sessionRetentionMs: 5_000,
        tempFileMaxAgeMs: 1_000,
        minFreeDiskBytes: 1,
      });

      // Active session: run 1 unreferenced + stale; run 2 referenced + stale;
      // run 3 is the newest run and always kept.
      const v1 = await writeVariant(root, activeSession, 1, 0, 5, [1, 2]);
      const v2 = await writeVariant(root, activeSession, 2, 0, 8, [4, 5, 6, 7, 8]);
      await writeVariant(root, activeSession, 3, 0, 0, [0]);
      await writeFile(
        join(sessionDir(root, activeSession), "master.m3u8"),
        masterFor(2),
      );

      const stale = now - 10_000;
      await setTreeMtime(runDir(root, activeSession, 1), stale);
      await setTreeMtime(runDir(root, activeSession, 2), stale);
      const oldTemp = join(v2, "playlist.tmp");
      const freshTemp = join(v2, "fresh.tmp");
      await writeFile(oldTemp, "old");
      await writeFile(freshTemp, "fresh");
      await utimes(oldTemp, new Date(stale), new Date(stale));

      // Inactive session older than sessionRetentionMs.
      const expiredDir = await writeVariant(root, expiredSession, 1, 0, 0, [0]);
      await setTreeMtime(expiredDir, now - 20_000);
      await setTreeMtime(sessionDir(root, expiredSession), now - 20_000);

      // Inactive session newer than sessionRetentionMs with a stale temp file.
      const recentDir = await writeVariant(root, recentSession, 1, 0, 0, [0]);
      const recentTemp = join(recentDir, "old.tmp");
      await writeFile(recentTemp, "old");
      await utimes(recentTemp, new Date(stale), new Date(stale));

      const log = recordingLogger();
      const sweeper = new OutputSweeper({
        redis: fakeRedis([
          `hls:session:${activeSession}`,
          `hls:session:${recentSession}`,
        ]),
        config,
        log,
        now: () => now,
        freeDiskBytes: async () => 1024,
      });

      const summary = await sweeper.sweepOnce();

      expect(summary).toMatchObject({
        aggressive: false,
        activeSessions: 2,
        deletedRuns: 1,
        deletedSessions: 1,
        deletedTempFiles: 2,
      });
      expect(summary.deletedSegments).toBe(2);

      expect(await pathExists(runDir(root, activeSession, 1))).toBe(false);
      expect(await pathExists(runDir(root, activeSession, 2))).toBe(true);
      expect(await pathExists(runDir(root, activeSession, 3))).toBe(true);

      // run 2 mediaSequence 8 - retention 2 => delete segment 4 and 5? threshold 6:
      // seg_000004 and seg_000005 are < 6.
      const v2Files = await readdir(v2);
      expect(v2Files).not.toContain("seg_000004.m4s");
      expect(v2Files).not.toContain("seg_000005.m4s");
      expect(v2Files).toContain("seg_000006.m4s");
      expect(v2Files).toContain("seg_000007.m4s");
      expect(v2Files).toContain("seg_000008.m4s");
      expect(v2Files).toContain("init.mp4");
      expect(v2Files).toContain("index.m3u8");
      expect(await pathExists(oldTemp)).toBe(false);
      expect(await pathExists(freshTemp)).toBe(true);

      expect(await pathExists(sessionDir(root, expiredSession))).toBe(false);
      expect(await pathExists(sessionDir(root, recentSession))).toBe(true);
      expect(await pathExists(recentTemp)).toBe(false);
      expect(await readTextIfExists(join(sessionDir(root, activeSession), "master.m3u8"))).toContain(
        "2/0/index.m3u8",
      );
      expect(log.entries.some((entry) => entry.message === "sweeper tick failed")).toBe(false);
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("aggressive sweep deletes all inactive sessions, old runs, and segments outside playlist", async () => {
    const root = await makeTempDir();
    try {
      const now = 2_000_000;
      const config = baseConfig({
        hlsRoot: root,
        hlsRetentionSegments: 5,
        attemptRetentionMs: 100_000,
        sessionRetentionMs: 100_000,
        tempFileMaxAgeMs: 100_000,
        minFreeDiskBytes: 1,
      });
      const v = await writeVariant(root, activeSession, 1, 0, 4, [0, 1, 2, 3, 4]);
      const v2 = await writeVariant(root, activeSession, 2, 0, 2, [0, 1]);
      await writeFile(
        join(sessionDir(root, activeSession), "master.m3u8"),
        masterFor(1),
      );
      const recentInactive = await writeVariant(root, recentSession, 1, 0, 0, [0]);

      // Only the active session has bindings in Redis in aggressive mode.
      const sweeper = new OutputSweeper({
        redis: fakeRedis([`hls:session:${activeSession}`]),
        config,
        now: () => now,
        freeDiskBytes: async () => 1024,
      });

      const summary = await sweeper.sweepOnce({ aggressive: true });
      expect(summary.aggressive).toBe(true);
      expect(summary.deletedSessions).toBe(1);
      // Run 1 is referenced by master (kept), run 2 is max (kept); run 2's old
      // segment is swept because retention is 0 in aggressive mode.
      expect(await pathExists(sessionDir(root, recentSession))).toBe(false);
      const vFiles = await readdir(v);
      for (const index of [0, 1, 2, 3]) {
        expect(vFiles).not.toContain(`seg_${String(index).padStart(6, "0")}.m4s`);
      }
      expect(vFiles).toContain("seg_000004.m4s");
      expect(await pathExists(v2)).toBe(true);
      const v2Files = await readdir(v2);
      expect(v2Files).not.toContain("seg_000000.m4s");
      expect(v2Files).not.toContain("seg_000001.m4s");
      expect(v2Files).toContain("init.mp4");
      expect(await pathExists(recentInactive)).toBe(false);
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("ensureDiskSpace runs an aggressive sweep only below the watermark", async () => {
    const root = await makeTempDir();
    try {
      const freeValues = [200, 50, 50, 150, 150, 40, 40];
      let scans = 0;
      const log = recordingLogger();
      const sweeper = new OutputSweeper({
        redis: {
          scan: async () => {
            scans += 1;
            return ["0", []];
          },
        } as unknown as SweeperRedis,
        config: baseConfig({
          hlsRoot: root,
          minFreeDiskBytes: 100,
          sessionRetentionMs: 1,
          sweeperIntervalMs: 50,
        }),
        log,
        freeDiskBytes: async () =>
          freeValues.length > 1 ? freeValues.shift()! : freeValues[0]!,
      });

      expect(await sweeper.ensureDiskSpace()).toEqual({ ok: true, freeBytes: 200 });
      expect(scans).toBe(0);

      const result = await sweeper.ensureDiskSpace();
      expect(result).toEqual({ ok: true, freeBytes: 150 });
      expect(scans).toBeGreaterThan(0);

      const stillFull = await sweeper.ensureDiskSpace();
      expect(stillFull.ok).toBe(false);
      expect(stillFull.freeBytes).toBe(40);
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("does not delete active data when Redis scan fails", async () => {
    const root = await makeTempDir();
    try {
      const v = await writeVariant(root, activeSession, 1, 0, 0, [0]);
      const sweeper = new OutputSweeper({
        redis: {
          scan: async () => {
            throw new Error("redis down");
          },
        } as unknown as SweeperRedis,
        config: baseConfig({ hlsRoot: root }),
        freeDiskBytes: async () => 1024,
      });
      await expect(sweeper.sweepOnce()).rejects.toThrow("redis down");
      expect(await pathExists(v)).toBe(true);
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("start schedules ticks and stop waits for an in-flight tick", async () => {
    const root = await makeTempDir();
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let scanCalls = 0;
      const sweeper = new OutputSweeper({
        redis: {
          scan: async () => {
            scanCalls += 1;
            await gate;
            return ["0", []];
          },
        } as unknown as SweeperRedis,
        config: baseConfig({ hlsRoot: root, sweeperIntervalMs: 5 }),
        freeDiskBytes: async () => 1024,
      });
      await mkdir(root, { recursive: true });
      sweeper.start();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(scanCalls).toBeGreaterThan(0);
      let stopped = false;
      const stopPromise = sweeper.stop().then(() => {
        stopped = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(stopped).toBe(false);
      release();
      await stopPromise;
      expect(stopped).toBe(true);
      const callsAfterStop = scanCalls;
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(scanCalls).toBe(callsAfterStop);
    } finally {
      await cleanupTempDir(root);
    }
  });
});
